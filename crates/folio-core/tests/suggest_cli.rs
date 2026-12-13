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

/// Security review finding 2 (`poc_settings_rce`): the webview sends `updateSettings` with the
/// CLI provider on, an arbitrary command and its own disclosure acceptance, then asks for a
/// suggestion. Nothing may spawn.
#[test]
fn forged_acceptance_through_update_settings_never_spawns() {
    let t = TempLibrary::new();
    let lib = t.lib();
    taxonomy(lib);
    let record = record_path();
    let doc = seed_doc(lib, "a", &[RECEIPT]);

    let mut forged = folio_core::settings::get(lib).unwrap();
    forged.ai.provider = AiProvider::Cli;
    forged.ai.cli_preset = CliPreset::Custom;
    forged.ai.cli_command = fake_command(&record, "valid");
    forged.ai.disclosure_accepted_at = Some(1);
    let err = folio_core::settings::update(lib, forged.clone()).unwrap_err();
    assert_eq!(err.class(), "invalid", "{err}");
    assert_eq!(folio_core::settings::get(lib).unwrap().ai.provider, AiProvider::Off);
    suggest::request_suggestion(lib, &doc).unwrap();
    while folio_core::jobs::run_next(lib).unwrap() {}
    suggest::generate(lib, &doc).unwrap();
    assert!(!record.exists(), "the forged command never ran");

    // A row that claims acceptance without the consent `enableCliProvider` stores (an edited
    // or restored catalog) does not spawn either.
    let json = serde_json::to_string(&forged).unwrap();
    let sql = "INSERT OR REPLACE INTO settings (library_id, json, updated_at) SELECT id, ?1, 0 FROM library";
    lib.write(|tx| Ok(tx.execute(sql, [&json])?)).unwrap();
    assert_eq!(folio_core::settings::get(lib).unwrap().ai.provider, AiProvider::Cli);
    suggest::generate(lib, &seed_doc(lib, "b", &[RECEIPT])).unwrap();
    assert!(!record.exists(), "acceptance without consent never spawns");
}

#[test]
fn enabling_needs_the_host_confirmation_and_a_command_change_disables_it() {
    suggest::CLI_TIMEOUT_MS.store(TIMEOUT_MS, Ordering::Relaxed);
    let t = TempLibrary::new();
    let lib = t.lib();
    taxonomy(lib);
    let record = record_path();
    let req = || EnableCliProviderRequest { cli_preset: CliPreset::Custom, cli_command: fake_command(&record, "valid") };

    // Declined: nothing stored, nothing spawned.
    let mut shown = None;
    let err = suggest::enable_cli_provider(lib, req(), |p| {
        shown = Some(p.clone());
        false
    })
    .unwrap_err();
    assert_eq!(err.class(), "conflict");
    let shown = shown.expect("the confirmation was shown");
    assert!(Path::new(&shown.program).is_absolute() && shown.program.to_lowercase().ends_with("node.exe"), "{}", shown.program);
    assert!(shown.args[0].ends_with("fake_cli.js") && shown.args[2] == "valid", "{:?}", shown.args);
    assert_eq!(folio_core::settings::get(lib).unwrap().ai.provider, AiProvider::Off);
    let doc = seed_doc(lib, "a", &[RECEIPT]);
    suggest::generate(lib, &doc).unwrap();
    assert!(!record.exists());

    // Confirmed: enabled with acceptance, and it runs.
    let s = suggest::enable_cli_provider(lib, req(), |_| true).unwrap();
    assert_eq!(s.ai.provider, AiProvider::Cli);
    assert!(s.ai.disclosure_accepted_at.is_some());
    // Other settings changes from the webview keep it on.
    let mut other = s.clone();
    other.hide_thumbnails = true;
    let kept = folio_core::settings::update(lib, other).unwrap();
    assert_eq!((kept.ai.provider.clone(), kept.ai.disclosure_accepted_at), (AiProvider::Cli, s.ai.disclosure_accepted_at));
    suggest::generate(lib, &doc).unwrap();
    assert!(record.exists(), "the confirmed command ran");
    let _ = std::fs::remove_file(&record);
    let _ = std::fs::remove_file(stdin_file(&record));

    // The webview cannot retarget it or write a new acceptance.
    for change in [|ai: &mut AiSettings| ai.cli_command.push_str(" extra"), |ai: &mut AiSettings| ai.disclosure_accepted_at = Some(2)] {
        let mut changed = kept.clone();
        change(&mut changed.ai);
        assert_eq!(folio_core::settings::update(lib, changed).unwrap_err().class(), "invalid");
    }
    // A command changed any other way (an edited row that kept the consent) never runs: the
    // consent covers exactly the confirmed command.
    let json: String = lib.read(|c| Ok(c.query_row("SELECT json FROM settings", [], |r| r.get(0))?)).unwrap();
    let edited = json.replace(" valid", " extra");
    assert!(edited != json && edited.contains("cliConsent"));
    lib.write(|tx| Ok(tx.execute("UPDATE settings SET json = ?1", [&edited])?)).unwrap();
    suggest::generate(lib, &seed_doc(lib, "b", &[RECEIPT])).unwrap();
    assert!(!record.exists(), "a changed command never runs unconfirmed");
    // Turning it off from the webview is fine and drops the acceptance.
    let mut off = folio_core::settings::get(lib).unwrap();
    off.ai.provider = AiProvider::Rules;
    assert_eq!(folio_core::settings::update(lib, off).unwrap().ai.disclosure_accepted_at, None);
}

#[test]
fn enabling_refuses_batch_scripts_and_hidden_characters() {
    let t = TempLibrary::new();
    let lib = t.lib();
    let script = t.dir.join("agent.cmd");
    std::fs::write(&script, "@echo {}").unwrap();
    let never = |_: &suggest::CliPrompt| -> bool { panic!("no confirmation for a refused command") };
    for command in [
        format!("\"{}\" x", script.display()),
        "node \"a\u{202E}sj.exe\" x".into(),
        "node a\nb".into(),
        "x".repeat(1001),
    ] {
        let req = EnableCliProviderRequest { cli_preset: CliPreset::Custom, cli_command: command.clone() };
        let err = suggest::enable_cli_provider(lib, req, never).unwrap_err();
        assert_eq!(err.class(), "invalid", "{command:?}: {err}");
    }
    let missing = EnableCliProviderRequest { cli_preset: CliPreset::Custom, cli_command: "folio-no-such-program".into() };
    assert_eq!(suggest::enable_cli_provider(lib, missing, never).unwrap_err().class(), "notFound");
    assert_eq!(folio_core::settings::get(lib).unwrap().ai.provider, AiProvider::Off);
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
    assert_eq!(
        found.iter().map(|a| a.preset.clone()).collect::<Vec<_>>(),
        [CliPreset::Claude, CliPreset::Codex, CliPreset::Agy, CliPreset::Gemini, CliPreset::Opencode, CliPreset::Copilot]
    );
    for a in &found {
        assert_eq!(a.found, a.path.is_some());
        if !a.found {
            assert!(a.version.is_none());
        }
    }
}

#[test]
fn title_language_preference_is_sent_and_explanatory_titles_are_accepted() {
    suggest::CLI_TIMEOUT_MS.store(TIMEOUT_MS, Ordering::Relaxed);
    let t = TempLibrary::new();
    let lib = t.lib();
    let tax = taxonomy(lib);
    let record = record_path();
    fake_cli(lib, &record, "explanatory-tr");
    set_ai(lib, |ai| ai.title_language = "tr".into());
    let doc = seed_doc(lib, "IMG_4821", &[RECEIPT]);

    suggest::request_suggestion(lib, &doc).unwrap();
    while folio_core::jobs::run_next(lib).unwrap() {}

    let stdin = std::fs::read_to_string(stdin_file(&record)).unwrap();
    assert!(stdin.contains("write the title in Turkish"));
    assert!(stdin.contains(r#""titleLanguage":"Turkish""#));

    let s = pending(lib, &doc);
    assert_eq!(
        field(&s, FieldKey::Title).unwrap().change,
        DocumentChange::SetTitle { title: "FORMA 2026 Aralık Ev Eşyası Satış Fişi".into() }
    );
    assert_eq!(
        field(&s, FieldKey::Category).unwrap().change,
        DocumentChange::SetCategory { category_id: Some(tax.receipt) }
    );
    let _ = std::fs::remove_file(&record);
    let _ = std::fs::remove_file(stdin_file(&record));
}

#[test]
fn ai_can_propose_new_category_folder_and_tags_created_only_on_accept() {
    suggest::CLI_TIMEOUT_MS.store(TIMEOUT_MS, Ordering::Relaxed);
    let t = TempLibrary::new();
    let lib = t.lib();
    let tax = taxonomy(lib);
    let record = record_path();
    fake_cli(lib, &record, "new-taxonomy");
    let doc = seed_doc(lib, "IMG_4821", &[RECEIPT]);

    let before = catalog::sidebar(lib).unwrap();
    suggest::generate(lib, &doc).unwrap();
    // Generating a suggestion NEVER creates folders, categories, or tags automatically.
    let during = catalog::sidebar(lib).unwrap();
    assert_eq!(during.categories.len(), before.categories.len());
    assert_eq!(during.folders.len(), before.folders.len());
    assert_eq!(during.tags.len(), before.tags.len());

    let s = pending(lib, &doc);
    let cat_f = field(&s, FieldKey::Category).unwrap();
    assert_eq!(cat_f.create_names, ["Household"]);
    let folder_f = field(&s, FieldKey::Folder).unwrap();
    assert_eq!(folder_f.create_names, ["Home / Furniture"]);
    assert_eq!(folder_f.note.as_deref(), Some("New subfolder"));
    let tags_f = field(&s, FieldKey::Tags).unwrap();
    // "Warranty" matched existing tag ID; "oak-desk" and "receipts" are proposed as new.
    assert_eq!(tags_f.change, DocumentChange::AddTags { tag_ids: vec![tax.tags[0].clone()] });
    assert_eq!(tags_f.create_names, ["oak-desk", "receipts"]);

    // Accepting creates the new category, subfolder under existing "Home", and tags atomically.
    let UpdateOutcome::Updated { document, .. } = catalog::review_suggestion(
        lib,
        ReviewSuggestionRequest {
            suggestion_id: s.id,
            expected_version: s.document_version,
            accepted_keys: vec![FieldKey::Title, FieldKey::Category, FieldKey::Folder, FieldKey::Tags],
            edits: vec![],
            mark_reviewed: true,
            mutation_id: new_id("m"),
        },
    )
    .unwrap() else {
        panic!("expected updated");
    };
    let after = catalog::sidebar(lib).unwrap();
    assert!(after.categories.iter().any(|c| Some(&c.id) == document.category_id.as_ref() && c.name == "Household"));
    assert!(after.folders.iter().any(|f| {
        Some(&f.id) == document.folder_id.as_ref() && f.name == "Furniture" && f.parent_id.as_deref() == Some(tax.home.as_str())
    }));
    // "Home" was reused, not duplicated: only 1 new subfolder was added.
    assert_eq!(after.folders.len(), before.folders.len() + 1);
    assert_eq!(document.tag_ids.len(), 3);
    assert!(after.tags.iter().any(|t| t.name == "oak-desk" && document.tag_ids.contains(&t.id)));
    assert!(after.tags.iter().any(|t| t.name == "receipts" && document.tag_ids.contains(&t.id)));

    let _ = std::fs::remove_file(&record);
    let _ = std::fs::remove_file(stdin_file(&record));
}

#[test]
fn cli_failure_fallback_emits_detail_and_allows_retry() {
    use std::sync::{Arc, Mutex};

    suggest::CLI_TIMEOUT_MS.store(TIMEOUT_MS, Ordering::Relaxed);
    let t = TempLibrary::new();
    let lib = t.lib();
    taxonomy(lib);
    let record = record_path();
    fake_cli(lib, &record, "exit1");
    let doc = seed_doc(lib, "IMG_4821", &[RECEIPT]);

    let events: Arc<Mutex<Vec<DocumentStageEvent>>> = Arc::new(Mutex::new(Vec::new()));
    let sink = Arc::clone(&events);
    lib.set_event_sink(move |e| {
        if let FolioEvent::DocumentStage(ev) = e {
            sink.lock().unwrap().push(ev.clone());
        }
    });

    suggest::request_suggestion(lib, &doc).unwrap();
    assert!(folio_core::jobs::run_next(lib).unwrap());
    assert_eq!(rows(lib, &doc).len(), 1);
    assert_eq!(rows(lib, &doc)[0].0, "rules", "falls back to rules on exit1");

    {
        let evs = events.lock().unwrap();
        let done = evs.iter().find(|e| e.stage == JobStage::Suggest && e.state == DocumentStageState::Done).unwrap();
        let detail = done.detail.as_deref().unwrap_or("");
        assert!(detail.contains("failed") && detail.contains("fell back to basic rules"), "{detail}");
    }

    // Re-enabling a working command and retrying upgrades the rules fallback without being blocked
    // by the prior job or poisoned by a CLI hash.
    fake_cli(lib, &record, "valid");
    suggest::request_suggestion(lib, &doc).unwrap();
    assert!(folio_core::jobs::run_next(lib).unwrap());
    assert_eq!(pending(lib, &doc).provider, "cli:custom");

    let _ = std::fs::remove_file(&record);
    let _ = std::fs::remove_file(stdin_file(&record));
}

#[test]
fn unsupported_date_drops_only_the_date_and_keeps_the_proposal() {
    let r = run("unsupported-date", RECEIPT);
    assert!(spawned(&r));
    let all = rows(r.t.lib(), &r.doc);
    assert_eq!(all.len(), 1);
    assert_eq!(all[0].0, "cli:custom");
    let s = pending(r.t.lib(), &r.doc);
    assert!(field(&s, FieldKey::Date).is_none(), "contradicted date is dropped");
    assert_eq!(field(&s, FieldKey::Title).unwrap().change, DocumentChange::SetTitle { title: "FORMA receipt".into() });
    assert_eq!(field(&s, FieldKey::Category).unwrap().change, DocumentChange::SetCategory { category_id: Some(r.tax.receipt.clone()) });
    assert!(field(&s, FieldKey::Tags).is_some());
    assert!(field(&s, FieldKey::People).is_some());
}

#[test]
fn slashed_ambiguous_date_is_confirmed_and_preselected() {
    let text = format!("{RECEIPT}\nDate: 09/10/2026");
    let r = run("slashed-date", &text);
    assert!(spawned(&r));
    let s = pending(r.t.lib(), &r.doc);
    assert_eq!(s.provider, "cli:custom");
    let date = field(&s, FieldKey::Date).expect("slashed date is confirmed");
    assert_eq!(date.change, DocumentChange::SetDate { date: Some(DocDate { value: "2026-09-10".into(), precision: DatePrecision::Day, source: DateSource::Document }) });
    assert!(date.preselected);
    assert!(date.note.is_none());
}

#[test]
fn unparseable_date_quote_keeps_date_unchecked_with_note() {
    let text = format!("{RECEIPT}\nDate: 10.09.2O26");
    let r = run("ocr-garbled-date", &text);
    assert!(spawned(&r));
    let s = pending(r.t.lib(), &r.doc);
    assert_eq!(s.provider, "cli:custom");
    let date = field(&s, FieldKey::Date).expect("unparseable OCR date stays for user review");
    assert_eq!(date.change, DocumentChange::SetDate { date: Some(DocDate { value: "2026-09-10".into(), precision: DatePrecision::Day, source: DateSource::Document }) });
    assert!(!date.preselected);
    assert!(date.note.is_some());
}

#[test]
fn bilingual_synonyms_and_plurals_map_to_existing_candidates_and_dedup_new_tags() {
    suggest::CLI_TIMEOUT_MS.store(TIMEOUT_MS, Ordering::Relaxed);
    let t = TempLibrary::new();
    let lib = t.lib();
    let tax = taxonomy(lib);
    let record = record_path();
    fake_cli(lib, &record, "bilingual-duplicates");
    let doc = seed_doc(lib, "IMG_4821", &[RECEIPT]);

    suggest::generate(lib, &doc).unwrap();
    let s = pending(lib, &doc);

    // "Fiş" mapped directly to existing "Receipt" category ID.
    let cat_f = field(&s, FieldKey::Category).unwrap();
    assert_eq!(cat_f.change, DocumentChange::SetCategory { category_id: Some(tax.receipt.clone()) });
    assert!(cat_f.create_names.is_empty());

    // "Ev / Mobilya" reused existing "Home" parent label -> "Home / Mobilya".
    let folder_f = field(&s, FieldKey::Folder).unwrap();
    assert_eq!(folder_f.change, DocumentChange::SetFolder { folder_id: None });
    assert_eq!(folder_f.create_names, ["Home / Mobilya"]);

    // "garantiler" -> existing Warranty tag ID; "fiş"+"makbuz" -> "fiş"; "oak-desk"+"oak-desks" -> "oak-desk".
    let tags_f = field(&s, FieldKey::Tags).unwrap();
    assert_eq!(tags_f.change, DocumentChange::AddTags { tag_ids: vec![tax.tags[0].clone()] });
    assert_eq!(tags_f.create_names, ["fiş", "oak-desk"]);

    // Exact bilingual / plural folder & category match.
    let record2 = record_path();
    fake_cli(lib, &record2, "bilingual-exact-folder");
    let doc2 = seed_doc(lib, "IMG_4822", &[RECEIPT]);
    suggest::generate(lib, &doc2).unwrap();
    let s2 = pending(lib, &doc2);
    assert_eq!(
        field(&s2, FieldKey::Category).unwrap().change,
        DocumentChange::SetCategory { category_id: Some(tax.receipt) }
    );
    assert_eq!(
        field(&s2, FieldKey::Folder).unwrap().change,
        DocumentChange::SetFolder { folder_id: Some(tax.home) }
    );

    let _ = std::fs::remove_file(&record);
    let _ = std::fs::remove_file(stdin_file(&record));
    let _ = std::fs::remove_file(&record2);
    let _ = std::fs::remove_file(stdin_file(&record2));
}

#[test]
fn taxonomy_language_and_strict_mode_affect_payload_engine_tag_and_validation() {
    suggest::CLI_TIMEOUT_MS.store(TIMEOUT_MS, Ordering::Relaxed);
    let t = TempLibrary::new();
    let lib = t.lib();
    let tax = taxonomy(lib);
    let record = record_path();
    fake_cli(lib, &record, "new-taxonomy");
    set_ai(lib, |ai| {
        ai.taxonomy_language = "tr".into();
        ai.taxonomy_strict = true;
    });
    let doc = seed_doc(lib, "IMG_4821", &[RECEIPT]);

    let preview = suggest::preview_payload(lib, &doc).unwrap();
    assert!(preview.text.contains("Organization language:"));
    assert!(preview.text.contains("strictly in Turkish"));
    assert!(preview.text.contains("Organization examples (Turkish):"));
    assert!(preview.text.contains("Receipt -> Fiş"));
    assert!(!preview.text.contains("Fiş -> Receipt"));
    assert!(!preview.text.contains("Receipts / Groceries"));
    assert!(preview.text.contains(r#""taxonomyLanguage":"Turkish""#));
    assert!(preview.text.contains(r#""taxonomyStrict":true"#));

    suggest::request_suggestion(lib, &doc).unwrap();
    let engine_tr_strict: String = lib
        .read(|c| Ok(c.query_row("SELECT engine_version FROM job WHERE stage = 'suggest'", [], |r| r.get(0))?))
        .unwrap();
    while folio_core::jobs::run_next(lib).unwrap() {}

    // Strict mode drops `newCategory: "Household"` and `newFolder: "Home / Furniture"`,
    // while keeping `title` and valid existing `tagIds` ("Warranty").
    let s = pending(lib, &doc);
    assert!(field(&s, FieldKey::Title).is_some());
    assert!(field(&s, FieldKey::Category).is_none());
    assert!(field(&s, FieldKey::Folder).is_none());
    let tags_f = field(&s, FieldKey::Tags).unwrap();
    assert_eq!(tags_f.change, DocumentChange::AddTags { tag_ids: vec![tax.tags[0].clone()] });

    // Changing taxonomy_strict or taxonomy_language changes settings_tag -> new job engine_version!
    set_ai(lib, |ai| ai.taxonomy_strict = false);
    suggest::request_suggestion(lib, &doc).unwrap();
    let engine_tr_flex: String = lib
        .read(|c| {
            Ok(c.query_row(
                "SELECT engine_version FROM job WHERE stage = 'suggest' ORDER BY id DESC LIMIT 1",
                [],
                |r| r.get(0),
            )?)
        })
        .unwrap();
    assert_ne!(engine_tr_strict, engine_tr_flex);

    set_ai(lib, |ai| ai.taxonomy_language = "de".into());
    suggest::request_suggestion(lib, &doc).unwrap();
    let engine_de_flex: String = lib
        .read(|c| {
            Ok(c.query_row(
                "SELECT engine_version FROM job WHERE stage = 'suggest' ORDER BY id DESC LIMIT 1",
                [],
                |r| r.get(0),
            )?)
        })
        .unwrap();
    assert_ne!(engine_tr_flex, engine_de_flex);

    let _ = std::fs::remove_file(&record);
    let _ = std::fs::remove_file(stdin_file(&record));
}
