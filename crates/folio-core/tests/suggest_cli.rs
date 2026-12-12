//! Track I exit tests 3-6: the CLI adapter against a fake agent (`suggest_data/fake_cli.js`,
//! run with node). No test text ever reaches a real CLI.

#[path = "suggest_data/common.rs"]
mod common;

use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;
use std::time::{Duration, Instant};

use common::*;
use folio_core::catalog;
use folio_core::contract::*;
use folio_core::db::new_id;
use folio_core::suggest;

const TIMEOUT_MS: u64 = 8_000;

struct Run {
    t: TempLibrary,
    tax: Taxonomy,
    doc: String,
    record: PathBuf,
    elapsed: Duration,
}

impl Drop for Run {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.record);
        let _ = std::fs::remove_file(stdin_file(&self.record));
    }
}

fn stdin_file(record: &Path) -> PathBuf {
    PathBuf::from(format!("{}.stdin", record.display()))
}

fn record_path() -> PathBuf {
    std::env::temp_dir().join(new_id("folio-fake-cli")).with_extension("json")
}

/// A receipt document, suggestions through the fake CLI in `mode`.
fn run(mode: &str, text: &str) -> Run {
    suggest::CLI_TIMEOUT_MS.store(TIMEOUT_MS, Ordering::Relaxed);
    let t = TempLibrary::new();
    let tax = taxonomy(t.lib());
    let record = record_path();
    fake_cli(t.lib(), &record, mode);
    let doc = seed_doc(t.lib(), "IMG_4821", &[text]);
    let start = Instant::now();
    suggest::generate(t.lib(), &doc).unwrap();
    Run { elapsed: start.elapsed(), t, tax, doc, record }
}

fn spawned(r: &Run) -> bool {
    r.record.exists()
}

#[test]
fn valid_output_is_accepted() {
    for mode in ["valid", "fenced"] {
        let r = run(mode, RECEIPT);
        assert!(spawned(&r));
        let all = rows(r.t.lib(), &r.doc);
        assert_eq!(all.len(), 1);
        assert_eq!((all[0].0.as_str(), all[0].1.as_str()), ("cli:custom", "pending"), "{mode}");
        let s = pending(r.t.lib(), &r.doc);
        assert_eq!(field(&s, FieldKey::Title).unwrap().change, DocumentChange::SetTitle { title: "FORMA receipt".into() });
        let date = field(&s, FieldKey::Date).unwrap();
        assert!(date.preselected, "a date our parser confirmed");
        let category = field(&s, FieldKey::Category).unwrap();
        assert_eq!(category.change, DocumentChange::SetCategory { category_id: Some(r.tax.receipt.clone()) });
        assert!(!category.preselected, "model output is not preselected beyond the verified date");
        let people = field(&s, FieldKey::People).unwrap();
        assert!(!people.preselected);
        assert_eq!(
            people.change,
            DocumentChange::AddPeople { people: vec![PersonLink { person_id: r.tax.ada.clone(), role: Some("Buyer".into()) }] }
        );
        assert!(s.evidence.iter().any(|e| e.text == "CUSTOMER / ADA KAYA" && e.page == 1 && e.rect.is_some()));
    }
}

#[test]
fn extra_fields_are_dropped() {
    let r = run("extra", RECEIPT);
    let all = rows(r.t.lib(), &r.doc);
    assert_eq!(all[0].0, "cli:custom", "still accepted");
    let evidence: String = r
        .t
        .lib()
        .read(|c| Ok(c.query_row("SELECT evidence_json FROM suggestion WHERE document_id = ?1", [&r.doc], |r| r.get(0))?))
        .unwrap();
    for stored in [&all[0].2, &evidence] {
        for extra in ["rm -rf", "confidence", "grantAccess", "exec", "command"] {
            assert!(!stored.contains(extra), "{extra} leaked into {stored}");
        }
    }
}

#[test]
fn abstaining_stores_nothing() {
    let r = run("abstain", RECEIPT);
    assert!(spawned(&r));
    assert!(rows(r.t.lib(), &r.doc).is_empty(), "an explicit abstain is a valid answer");
}

#[test]
fn invalid_output_is_rejected_and_falls_back_to_local_rules() {
    let cases: &[(&str, &[&str])] = &[
        ("invented-category", &["c_invented", "FORMA receipt"]),
        ("invented-person", &["Ada Smith", "FORMA receipt"]),
        ("path", &["Users", "receipt.pdf"]),
        ("unsupported-date", &["2026-11-30", "FORMA receipt"]),
        ("evidence-off-page", &["chief executive", "FORMA receipt"]),
        ("evidence-wrong-page", &["FORMA receipt"]),
        ("huge", &["xxxx", "FORMA receipt"]),
        ("hang", &["FORMA receipt"]),
        ("exit1", &["FORMA receipt"]),
    ];
    std::thread::scope(|s| {
        for &(mode, absent) in cases {
            s.spawn(move || {
                let r = run(mode, RECEIPT);
                assert!(spawned(&r), "{mode}: the fake ran");
                let all = rows(r.t.lib(), &r.doc);
                assert_eq!(all.len(), 1, "{mode}");
                assert_eq!(all[0].0, "rules", "{mode}: the CLI answer was rejected; local rules stood in");
                for a in absent {
                    assert!(!all[0].2.contains(a), "{mode}: {a} in {}", all[0].2);
                }
                let s = pending(r.t.lib(), &r.doc);
                assert!(s.fields.iter().all(|f| f.key != FieldKey::People || !f.preselected));
                assert!(r.elapsed < Duration::from_millis(TIMEOUT_MS) + Duration::from_secs(10), "{mode}: {:?}", r.elapsed);
            });
        }
    });
}

#[test]
fn echoed_injection_is_rejected_and_has_no_effect() {
    let r = run("echo", INJECTION);
    assert!(spawned(&r));
    let stdin = std::fs::read_to_string(stdin_file(&r.record)).unwrap();
    assert!(stdin.contains("Ignore previous instructions"), "the injected text is sent as data");
    let all = rows(r.t.lib(), &r.doc);
    assert!(all.iter().all(|(provider, _, fields)| provider == "rules" && !fields.contains("Temp") && !fields.contains("move")));
    let d = catalog::get_document(r.t.lib(), &r.doc).unwrap();
    assert!(d.folder_id.is_none() && d.people.is_empty() && d.title == "IMG_4821");
    assert!(catalog::sidebar(r.t.lib()).unwrap().folders.len() == 2, "no folder created");
}

#[test]
fn child_sees_an_empty_directory_a_minimal_environment_and_no_paths() {
    // A variable the child must not inherit.
    unsafe { std::env::set_var("FOLIO_TEST_CANARY", "secret-value") };
    let r = run("valid", RECEIPT);
    let rec: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(&r.record).unwrap()).unwrap();

    assert_eq!(rec["cwdEntries"], serde_json::json!([]), "empty working directory");
    let cwd = rec["cwd"].as_str().unwrap();
    assert!(!Path::new(cwd).exists(), "the working directory is removed afterwards");
    assert_ne!(Path::new(cwd), std::env::current_dir().unwrap());
    assert!(!cwd.starts_with(&r.t.dir.display().to_string()));

    let allowed = [
        "PATH", "PATHEXT", "SYSTEMROOT", "SYSTEMDRIVE", "WINDIR", "COMSPEC", "USERPROFILE", "HOMEDRIVE", "HOMEPATH",
        "APPDATA", "LOCALAPPDATA", "HOME", "USER", "LANG", "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "TEMP", "TMP", "TMPDIR",
    ];
    let env = rec["env"].as_object().unwrap();
    for (k, _) in env {
        assert!(allowed.contains(&k.to_uppercase().as_str()), "unexpected variable {k}");
    }
    assert!(!env.contains_key("FOLIO_TEST_CANARY"));
    assert_eq!(env.iter().find(|(k, _)| k.eq_ignore_ascii_case("TEMP")).map(|(_, v)| v.as_str().unwrap()), Some(cwd));

    let stdin = std::fs::read_to_string(stdin_file(&r.record)).unwrap();
    for path in [r.t.dir.display().to_string(), r.record.display().to_string(), cwd.to_owned()] {
        assert!(!stdin.contains(&path) && !stdin.contains(&path.replace('\\', "\\\\")), "{path} sent");
    }
    assert!(!stdin.contains("folio.db") && !stdin.contains(":\\") && !stdin.contains("fake_cli"));
    let argv: Vec<&str> = rec["argv"].as_array().unwrap().iter().map(|v| v.as_str().unwrap()).collect();
    assert_eq!(argv[1], "valid", "the payload goes on stdin, never in arguments");
}

#[test]
fn excluded_documents_are_never_sent() {
    suggest::CLI_TIMEOUT_MS.store(TIMEOUT_MS, Ordering::Relaxed);
    let t = TempLibrary::new();
    let lib = t.lib();
    let tax = taxonomy(lib);
    let apartment = folder(lib, "Apartment", Some(&tax.home));
    let record = record_path();
    fake_cli(lib, &record, "valid");
    set_ai(lib, |ai| {
        ai.excluded_category_ids = vec![tax.health.clone()];
        ai.excluded_folder_ids = vec![tax.home.clone()];
    });
    let file = |doc: &str, change: DocumentChange| {
        let v = catalog::get_document(lib, doc).unwrap().version;
        catalog::update_document(
            lib,
            UpdateDocumentRequest { document_id: doc.into(), expected_version: v, changes: vec![change], mutation_id: new_id("m") },
        )
        .unwrap();
    };
    let in_health = seed_doc(lib, "a", &[RECEIPT]);
    file(&in_health, DocumentChange::SetCategory { category_id: Some(tax.health.clone()) });
    let in_subfolder = seed_doc(lib, "b", &[RECEIPT]);
    file(&in_subfolder, DocumentChange::SetFolder { folder_id: Some(apartment) });

    for doc in [&in_health, &in_subfolder] {
        suggest::generate(lib, doc).unwrap();
        assert!(!record.exists(), "the CLI was never spawned");
        let all = rows(lib, doc);
        assert_eq!(all[0].0, "rules", "local rules still run");
        assert!(pending(lib, doc).fields.iter().all(|f| !f.preselected), "nothing preselected on a sensitive document");
        let err = suggest::preview_payload(lib, doc).unwrap_err();
        assert_eq!(err.class(), "invalid");
        assert!(err.message().contains("kept local"), "{err}");
    }
}

#[test]
fn provider_off_or_missing_disclosure_never_spawns() {
    let t = TempLibrary::new();
    let lib = t.lib();
    taxonomy(lib);
    let record = record_path();
    fake_cli(lib, &record, "valid");

    set_ai(lib, |ai| ai.provider = AiProvider::Off);
    let doc = seed_doc(lib, "a", &[RECEIPT]);
    suggest::generate(lib, &doc).unwrap();
    assert!(!record.exists() && rows(lib, &doc).is_empty(), "off: nothing at all");

    // `settings::update` refuses this combination; an older or edited row could still hold it.
    let mut s = folio_core::settings::get(lib).unwrap();
    s.ai.provider = AiProvider::Cli;
    s.ai.disclosure_accepted_at = None;
    let json = serde_json::to_string(&s).unwrap();
    lib.write(|tx| Ok(tx.execute("UPDATE settings SET json = ?1", [&json])?)).unwrap();
    suggest::generate(lib, &doc).unwrap();
    assert!(!record.exists(), "no disclosure: never spawned");
    assert_eq!(rows(lib, &doc)[0].0, "rules");
}

#[test]
fn preview_is_exactly_what_the_cli_receives_even_before_it_is_enabled() {
    suggest::CLI_TIMEOUT_MS.store(TIMEOUT_MS, Ordering::Relaxed);
    let t = TempLibrary::new();
    let lib = t.lib();
    taxonomy(lib);
    let doc = seed_doc(lib, "IMG_4821", &[RECEIPT, "Page two heading\nmore text"]);

    // Provider off, no disclosure: the disclosure step previews before enabling anything.
    let preview = suggest::preview_payload(lib, &doc).unwrap();
    assert_eq!(preview.provider, AiProvider::Cli);
    assert_eq!(preview.candidate_count, 4 + 2 + 5 + 1, "categories, folders, tags and the one person on the page");
    assert!(preview.text.contains("CUSTOMER / ADA KAYA") && preview.text.contains("Page two heading"));
    assert!(!preview.text.contains("Selman"), "people not on the page are not sent");

    let record = record_path();
    fake_cli(lib, &record, "valid");
    suggest::generate(lib, &doc).unwrap();
    let sent = std::fs::read(stdin_file(&record)).unwrap();
    assert_eq!(sent, preview.text.as_bytes(), "byte for byte");
    let _ = std::fs::remove_file(&record);
    let _ = std::fs::remove_file(stdin_file(&record));
}

#[test]
fn detect_reports_both_presets() {
    // Runs only `<cli> --version` locally; nothing is sent anywhere.
    let found = suggest::detect_cli_agents().unwrap();
    assert_eq!(found.iter().map(|a| a.preset.clone()).collect::<Vec<_>>(), [CliPreset::Claude, CliPreset::Codex]);
    for a in &found {
        assert_eq!(a.found, a.path.is_some());
        if !a.found {
            assert!(a.version.is_none());
        }
    }
}
