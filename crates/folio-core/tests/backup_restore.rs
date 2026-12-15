//! Track H exit tests: backup, restore into a clean directory, failure modes, a backup taken
//! during an import, and the passphrase never leaking.

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

use folio_core::backup::{backup_now, backup_status, restore_backup};
use folio_core::contract::*;
use folio_core::db::{Library, new_id};
use folio_core::error::FolioError;
use folio_core::{catalog, import, store};

const PASSPHRASE: &str = "quokka-Tr0ub4dor&3-zebra-9971";

/// scrypt is calibrated to about a second and a lot of memory; run one at a time.
static SCRYPT: Mutex<()> = Mutex::new(());

fn serial() -> std::sync::MutexGuard<'static, ()> {
    SCRYPT.lock().unwrap_or_else(|e| e.into_inner())
}

/// A temp directory removed on drop.
struct Temp(PathBuf);

impl Temp {
    fn new(tag: &str) -> Self {
        let dir = std::env::temp_dir().join(new_id(tag));
        fs::create_dir_all(&dir).unwrap();
        Self(dir)
    }
}

impl Drop for Temp {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn fixtures() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap().parent().unwrap().join("fixtures")
}

fn import(lib: &Library, paths: &[&Path]) -> ImportBatchReceipt {
    import::import_batch(
        lib,
        ImportBatchRequest {
            paths: paths.iter().map(|p| p.display().to_string()).collect(),
            keep_subfolders: false,
            target_folder_id: None,
            on_duplicate: DuplicatePolicy::Skip,
            idempotency_key: new_id("k"),
        },
    )
    .unwrap()
}

fn backup(lib: &Library, dest: &Path) -> Result<BackupReceipt, FolioError> {
    backup_now(lib, BackupRequest { destination_dir: dest.display().to_string(), passphrase: PASSPHRASE.into() })
}

fn restore(archive: &str, target: &Path, passphrase: &str) -> Result<RestoreReceipt, FolioError> {
    restore_backup(RestoreRequest {
        archive_path: archive.into(),
        target_dir: target.display().to_string(),
        passphrase: passphrase.into(),
    })
}

fn count(lib: &Library, sql: &str) -> i64 {
    lib.read(|c| Ok(c.query_row(sql, [], |r| r.get(0))?)).unwrap()
}

fn counts(lib: &Library) -> BTreeMap<&'static str, i64> {
    ["document", "revision", "blob", "person", "tag", "folder", "category", "document_tag", "document_person", "document_note"]
        .into_iter()
        .map(|t| (t, count(lib, &format!("SELECT count(*) FROM {t}"))))
        .collect()
}

/// sha256 -> bytes of every original in the library.
fn originals(lib: &Library) -> BTreeMap<String, Vec<u8>> {
    let shas: Vec<String> = lib
        .read(|c| {
            let mut q = c.prepare("SELECT sha256 FROM blob")?;
            Ok(q.query_map([], |r| r.get(0))?.collect::<Result<_, _>>()?)
        })
        .unwrap();
    shas.into_iter().map(|s| (s.clone(), fs::read(store::blob_file(lib, &s).unwrap()).unwrap())).collect()
}

fn files_under(dir: &Path) -> Vec<PathBuf> {
    let mut out = Vec::new();
    for e in fs::read_dir(dir).into_iter().flatten().flatten() {
        let p = e.path();
        if p.is_dir() { out.extend(files_under(&p)) } else { out.push(p) }
    }
    out
}

fn assert_no_secret(dir: &Path) {
    let utf16: Vec<u8> = PASSPHRASE.encode_utf16().flat_map(|u| u.to_le_bytes()).collect();
    for f in files_under(dir) {
        let bytes = fs::read(&f).unwrap();
        for needle in [PASSPHRASE.as_bytes(), &utf16[..]] {
            assert!(!bytes.windows(needle.len()).any(|w| w == needle), "passphrase found in {}", f.display());
        }
    }
}

/// Exit tests 1 and 5: fixtures plus the jointly owned lease survive backup and a restore
/// into a fresh directory that shares nothing with the source; the passphrase is nowhere.
#[test]
fn backup_and_restore_round_trip() {
    let _s = serial();
    let (src, dest, out) = (Temp::new("folio-h-src"), Temp::new("folio-h-dest"), Temp::new("folio-h-out"));
    let lib = Library::open(&src.0).unwrap();
    let receipt = import(&lib, &[&fixtures()]);
    assert!(receipt.document_ids.len() >= 10, "imported {}", receipt.document_ids.len());

    let lease_id: String = lib
        .read(|c| {
            Ok(c.query_row(
                "SELECT d.id FROM document d JOIN revision r ON r.id = d.current_revision_id
                 WHERE r.original_filename = 'lease_scanned.pdf'",
                [],
                |r| r.get(0),
            )?)
        })
        .unwrap();
    let home = catalog::save_folder(&lib, FolderInput { id: None, name: "Home".into(), parent_id: None }).unwrap();
    let apt = catalog::save_folder(&lib, FolderInput { id: None, name: "Apartment".into(), parent_id: Some(home.id) })
        .unwrap();
    let contract = catalog::save_category(&lib, CategoryInput { id: None, name: "Contract".into(), color: None }).unwrap();
    let rent = catalog::save_tag(&lib, TagInput { id: None, name: "Rent".into() }).unwrap();
    let signed = catalog::save_tag(&lib, TagInput { id: None, name: "Signed".into() }).unwrap();
    let person = |name: &str| {
        catalog::save_person(&lib, PersonInput { id: None, name: name.into(), note: None, aliases: vec![] }).unwrap().id
    };
    let (selman, ada) = (person("Selman"), person("Ada"));
    let tenant = |id: &str| PersonLink { person_id: id.into(), role: Some("Tenant".into()) };
    let version = catalog::get_document(&lib, &lease_id).unwrap().version;
    let outcome = catalog::update_document(
        &lib,
        UpdateDocumentRequest {
            document_id: lease_id.clone(),
            expected_version: version,
            changes: vec![
                DocumentChange::SetTitle { title: "Apartment lease".into() },
                DocumentChange::SetFolder { folder_id: Some(apt.id.clone()) },
                DocumentChange::SetCategory { category_id: Some(contract.id.clone()) },
                DocumentChange::AddTags { tag_ids: vec![rent.id.clone(), signed.id.clone()] },
                DocumentChange::AddPeople { people: vec![tenant(&selman), tenant(&ada)] },
            ],
            mutation_id: new_id("m"),
        },
    )
    .unwrap();
    assert!(matches!(outcome, UpdateOutcome::Updated { .. }));
    let note = AddNoteRequest {
        document_id: lease_id.clone(),
        body: "Deposit wired to Halden\nref EFT #99412".into(),
        mutation_id: new_id("m"),
    };
    let want_note = catalog::add_note(&lib, note).unwrap().note;
    // One document in the trash must come back in the trash.
    let trashed = receipt.document_ids.iter().find(|d| **d != lease_id).unwrap().clone();
    catalog::trash_documents(&lib, DocumentIdsRequest { document_ids: vec![trashed.clone()], mutation_id: new_id("m") })
        .unwrap();

    assert!(backup_status(&lib).unwrap().stale, "no backup yet");
    let made = backup(&lib, &dest.0).unwrap();
    assert!(made.verified);
    assert!(made.path.ends_with(".tar.age"), "{}", made.path);
    assert_eq!(made.bytes, fs::metadata(&made.path).unwrap().len());
    let status = backup_status(&lib).unwrap();
    assert!(!status.stale);
    assert!(status.last_verified_at.is_some());
    assert_eq!(status.destination.as_deref(), Some(dest.0.display().to_string().as_str()));
    assert_eq!(fs::read_dir(&dest.0).unwrap().count(), 1, "only the archive, no partial files");

    let want_counts = counts(&lib);
    let want_originals = originals(&lib);
    let want_active = count(&lib, "SELECT count(*) FROM document WHERE trashed_at IS NULL");
    let want_lease = catalog::get_document(&lib, &lease_id).unwrap();
    assert_eq!(made.documents as i64, want_active);
    drop(lib);
    assert_no_secret(&src.0);
    assert_no_secret(&dest.0);
    // Nothing of the source survives: the restore must stand on the archive alone.
    drop(src);

    let target = out.0.join("restored");
    let restored = restore(&made.path, &target, PASSPHRASE).unwrap();
    assert!(restored.verified);
    assert_eq!(restored.documents as i64, want_active);
    assert_eq!(restored.library_dir, target.display().to_string());
    assert_no_secret(&out.0);

    let lib = Library::open(&target).unwrap();
    assert_eq!(counts(&lib), want_counts);
    assert_eq!(want_counts["document_note"], 1);
    assert_eq!(originals(&lib), want_originals, "every original byte-identical");

    let lease = catalog::get_document(&lib, &lease_id).unwrap();
    assert_eq!(lease, want_lease);
    assert_eq!(lease.title, "Apartment lease");
    assert_eq!(lease.folder_id.as_deref(), Some(apt.id.as_str()));
    assert_eq!(lease.category_id.as_deref(), Some(contract.id.as_str()));
    assert_eq!(lease.tag_ids.len(), 2);
    assert_eq!(lease.note_count, 1);
    assert_eq!(catalog::list_notes(&lib, &lease_id).unwrap(), [want_note], "the note with its id, text and timestamps");
    let mut people: Vec<_> = lease.people.iter().map(|p| (p.person_id.clone(), p.role.clone())).collect();
    people.sort();
    let mut want = vec![(selman.clone(), Some("Tenant".into())), (ada.clone(), Some("Tenant".into()))];
    want.sort();
    assert_eq!(people, want);
    // Still ONE record linked to both people.
    assert_eq!(count(&lib, "SELECT count(*) FROM document WHERE title = 'Apartment lease'"), 1);
    assert_eq!(count(&lib, &format!("SELECT count(DISTINCT document_id) FROM document_person WHERE document_id = '{lease_id}'")), 1);

    let sidebar = catalog::sidebar(&lib).unwrap();
    for id in [&selman, &ada] {
        assert_eq!(sidebar.people.iter().find(|p| &p.id == id).unwrap().document_count, 1);
    }
    assert_eq!(sidebar.status.document_count as i64, want_active);
    assert_eq!(sidebar.trash_count, 1);
    assert!(catalog::get_document(&lib, &trashed).unwrap().trashed_at.is_some());
    // The indexes were rebuilt: the real search finds the lease by tag, person and folder, and
    // the trashed document stays out of the Library scope.
    for term in ["Rent", "Ada", "Apartment"] {
        let req = SearchRequest {
            request_id: "t".into(),
            text: term.into(),
            scope: Scope::Library,
            filters: Filters::default(),
            sort: SortOrder::Relevance,
            cursor: None,
            limit: 50,
        };
        let hits = folio_core::search::search(&lib, req).unwrap().hits;
        assert!(hits.iter().any(|h| h.document.id == lease_id), "{term}");
        assert!(hits.iter().all(|h| h.document.id != trashed), "{term}");
    }
    // The note is in the rebuilt index too.
    let req = SearchRequest {
        request_id: "t".into(),
        text: "Halden".into(),
        scope: Scope::Library,
        filters: Filters::default(),
        sort: SortOrder::Relevance,
        cursor: None,
        limit: 50,
    };
    let hits = folio_core::search::search(&lib, req).unwrap().hits;
    assert_eq!(hits.iter().map(|h| h.document.id.as_str()).collect::<Vec<_>>(), [lease_id.as_str()]);
    assert!(hits[0].matched_note && hits[0].excerpt.contains("Deposit wired to Halden"), "{:?}", hits[0].excerpt);
    let ok: String = lib.read(|c| Ok(c.query_row("PRAGMA integrity_check", [], |r| r.get(0))?)).unwrap();
    assert_eq!(ok, "ok");
    drop(lib);
    assert_no_secret(&out.0);
}

/// Exit test 2 (and 5 for errors): each failure has the right class, never names the
/// passphrase, and leaves nothing behind.
#[test]
fn failures_are_clean() {
    let _s = serial();
    let (src, dest, out) = (Temp::new("folio-h-src"), Temp::new("folio-h-dest"), Temp::new("folio-h-out"));
    let lib = Library::open(&src.0).unwrap();
    import(&lib, &[&fixtures().join("notes.txt"), &fixtures().join("INV-2026-0031.pdf")]);

    // Destination missing: NotFound, nothing created.
    let missing = dest.0.join("unplugged").join("Backups");
    let err = backup(&lib, &missing).unwrap_err();
    assert_eq!(err.class(), "notFound", "{err}");
    assert!(!missing.exists() && !dest.0.join("unplugged").exists());
    let err = backup_now(&lib, BackupRequest { destination_dir: dest.0.display().to_string(), passphrase: "  ".into() })
        .unwrap_err();
    assert_eq!(err.class(), "invalid");
    assert_eq!(fs::read_dir(&dest.0).unwrap().count(), 0);
    assert!(backup_status(&lib).unwrap().stale);

    let made = backup(&lib, &dest.0).unwrap();
    let archive = fs::read(&made.path).unwrap();
    let variant = |name: &str, bytes: &[u8]| {
        let p = out.0.join(name);
        fs::write(&p, bytes).unwrap();
        p.display().to_string()
    };
    let mut flipped = archive.clone();
    let mid = flipped.len() / 2;
    flipped[mid] ^= 0x40;
    let cases = [
        ("wrong passphrase", made.path.clone(), "not the passphrase", "needsPassword"),
        ("flipped byte", variant("flipped.tar.age", &flipped), PASSPHRASE, "invalid"),
        ("truncated half", variant("half.tar.age", &archive[..archive.len() / 2]), PASSPHRASE, "invalid"),
        ("truncated tail", variant("tail.tar.age", &archive[..archive.len() - 1]), PASSPHRASE, "invalid"),
        ("header only", variant("header.tar.age", &archive[..200]), PASSPHRASE, "invalid"),
        ("missing archive", out.0.join("nope.tar.age").display().to_string(), PASSPHRASE, "notFound"),
    ];
    for (what, path, passphrase, class) in cases {
        // A new folder is removed again...
        let target = out.0.join(new_id("t"));
        let err = restore(&path, &target, passphrase).unwrap_err();
        assert_eq!(err.class(), class, "{what}: {err}");
        assert!(!target.exists(), "{what} left {}", target.display());
        let shown = format!("{err} {err:?}");
        assert!(!shown.contains(PASSPHRASE) && !shown.contains(passphrase), "{what}: {shown}");
        // ...and an empty folder the user picked is left empty.
        let picked = out.0.join(new_id("picked"));
        fs::create_dir(&picked).unwrap();
        assert_eq!(restore(&path, &picked, passphrase).unwrap_err().class(), class, "{what}");
        assert_eq!(fs::read_dir(&picked).unwrap().count(), 0, "{what} left files in the picked folder");
    }

    // Never over something that is already there.
    let busy = out.0.join("busy");
    fs::create_dir(&busy).unwrap();
    fs::write(busy.join("keep.txt"), b"mine").unwrap();
    assert_eq!(restore(&made.path, &busy, PASSPHRASE).unwrap_err().class(), "invalid");
    assert_eq!(fs::read(busy.join("keep.txt")).unwrap(), b"mine");
    assert_eq!(fs::read_dir(&busy).unwrap().count(), 1);
    // A missing parent is not created.
    let orphan = out.0.join("no-such-parent").join("lib");
    assert_eq!(restore(&made.path, &orphan, PASSPHRASE).unwrap_err().class(), "notFound");
    assert!(!out.0.join("no-such-parent").exists());

    // Debug output of both requests redacts the passphrase.
    let shown = format!(
        "{:?} {:?}",
        BackupRequest { destination_dir: "d".into(), passphrase: PASSPHRASE.into() },
        RestoreRequest { archive_path: "a".into(), target_dir: "t".into(), passphrase: PASSPHRASE.into() }
    );
    assert!(!shown.contains(PASSPHRASE) && shown.contains("<redacted>"), "{shown}");
    drop(lib);
    assert_no_secret(&src.0);
    assert_no_secret(&dest.0);
    assert_no_secret(&out.0);
}

/// Exit test 3: a backup taken while another thread imports is internally consistent.
#[test]
fn backup_during_import_is_consistent() {
    let _s = serial();
    let (src, dest, out, inbox) =
        (Temp::new("folio-h-src"), Temp::new("folio-h-dest"), Temp::new("folio-h-out"), Temp::new("folio-h-in"));
    let lib = Library::open(&src.0).unwrap();
    import(&lib, &[&fixtures().join("notes.md")]);

    let done = AtomicBool::new(false);
    let imported = AtomicUsize::new(0);
    let made = std::thread::scope(|s| {
        s.spawn(|| {
            let mut i = 0;
            while !done.load(Ordering::SeqCst) || i < 5 {
                let p = inbox.0.join(format!("note-{i}.txt"));
                fs::write(&p, format!("note {i} {}", new_id("x")).repeat(2000)).unwrap();
                import(&lib, &[&p]);
                imported.fetch_add(1, Ordering::SeqCst);
                i += 1;
            }
        });
        while imported.load(Ordering::SeqCst) < 3 {
            std::thread::yield_now();
        }
        let made = backup(&lib, &dest.0);
        done.store(true, Ordering::SeqCst);
        made
    })
    .unwrap();
    let total = count(&lib, "SELECT count(*) FROM document");
    assert!(made.documents >= 4, "backup saw {} documents", made.documents);
    assert!((made.documents as i64) < total, "the importer kept going after the snapshot");

    let target = out.0.join("restored");
    restore(&made.path, &target, PASSPHRASE).unwrap();
    let r = Library::open(&target).unwrap();
    assert_eq!(count(&r, "SELECT count(*) FROM document"), made.documents as i64);
    let fk: i64 = r.read(|c| Ok(c.prepare("PRAGMA foreign_key_check")?.query_map([], |_| Ok(()))?.count() as i64)).unwrap();
    assert_eq!(fk, 0, "foreign keys hold");
    let ok: String = r.read(|c| Ok(c.query_row("PRAGMA integrity_check", [], |r| r.get(0))?)).unwrap();
    assert_eq!(ok, "ok");
    // Every document has its revision and its bytes, matching the catalog hash.
    let rows: Vec<(String, i64)> = r
        .read(|c| {
            let mut q = c.prepare(
                "SELECT b.sha256, b.size FROM document d JOIN revision r ON r.id = d.current_revision_id
                 JOIN blob b ON b.id = r.blob_id",
            )?;
            Ok(q.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<Result<_, _>>()?)
        })
        .unwrap();
    assert_eq!(rows.len() as i64, made.documents as i64);
    for (sha, size) in rows {
        assert_eq!(store::hash_file(&store::blob_file(&r, &sha).unwrap()).unwrap(), (sha, size as u64));
    }
    assert_eq!(count(&r, "SELECT count(*) FROM blob WHERE missing_at IS NOT NULL"), 0);
}

// ---------------------------------------------------------------------------
// Hostile archives (security review finding 1, `poc_hostile_backup`)
// ---------------------------------------------------------------------------

/// An archive as anyone with `age` and `tar` can make one: a copy of `lib_dir`'s catalog
/// changed by `edit`, no originals, and `missing` (from `edit`'s catalog) as `missingBlobs`.
fn hand_made_archive(
    lib_dir: &Path,
    out: &Path,
    edit: impl FnOnce(&rusqlite::Connection),
    missing: impl FnOnce(Vec<String>) -> Vec<String>,
) -> String {
    hand_made_archive_with(lib_dir, out, edit, missing, |_| {})
}

/// `hand_made_archive` with a last word on the manifest (all of it but `files`).
fn hand_made_archive_with(
    lib_dir: &Path,
    out: &Path,
    edit: impl FnOnce(&rusqlite::Connection),
    missing: impl FnOnce(Vec<String>) -> Vec<String>,
    tweak: impl FnOnce(&mut serde_json::Value),
) -> String {
    use std::io::Write;
    use sha2::Digest;
    let snap = out.join(new_id("snap")).with_extension("db");
    let c = rusqlite::Connection::open(lib_dir.join("folio.db")).unwrap();
    c.execute("VACUUM INTO ?1", [snap.to_string_lossy()]).unwrap();
    drop(c);
    let s = rusqlite::Connection::open(&snap).unwrap();
    edit(&s);
    let blobs: Vec<String> = s.prepare("SELECT sha256 FROM blob").unwrap().query_map([], |r| r.get(0)).unwrap().map(Result::unwrap).collect();
    let one = |sql: &str| -> i64 { s.query_row(sql, [], |r| r.get(0)).unwrap() };
    let mut counted = vec!["document", "revision", "blob", "folder", "category", "tag", "person", "alias", "document_tag",
        "document_person", "page", "text_correction", "saved_view"];
    // As the Folio that wrote the catalog would: no count for a table it does not have.
    if one("SELECT count(*) FROM sqlite_schema WHERE name = 'document_note'") == 1 {
        counted.push("document_note");
    }
    let counts: BTreeMap<String, i64> = counted.iter().map(|t| (t.to_string(), one(&format!("SELECT count(*) FROM {t}")))).collect();
    let manifest = serde_json::json!({
        "format": "folio-backup", "formatVersion": 1, "schemaVersion": one("PRAGMA user_version"),
        "libraryId": s.query_row("SELECT id FROM library", [], |r| r.get::<_, String>(0)).unwrap(),
        "createdAt": 0, "documents": one("SELECT count(*) FROM document WHERE trashed_at IS NULL"), "counts": counts,
        "files": [], "missingBlobs": missing(blobs),
    });
    drop(s);
    let db = fs::read(&snap).unwrap();
    fs::remove_file(&snap).unwrap();
    let db_sha: String = sha2::Sha256::digest(&db).iter().map(|b| format!("{b:02x}")).collect();
    let mut manifest = manifest;
    tweak(&mut manifest);
    manifest["files"] = serde_json::json!([{ "path": "folio.db", "sha256": db_sha, "size": db.len() }]);
    let json = serde_json::to_vec(&manifest).unwrap();
    let archive = out.join(new_id("gift")).with_extension("tar.age");
    let enc = age::Encryptor::with_user_passphrase(age::secrecy::SecretString::from(PASSPHRASE.to_owned()));
    let mut tar = tar::Builder::new(enc.wrap_output(fs::File::create(&archive).unwrap()).unwrap());
    for (name, data) in [("manifest.json", &json[..]), ("folio.db", &db[..])] {
        let mut h = tar::Header::new_ustar();
        h.set_entry_type(tar::EntryType::Regular);
        h.set_size(data.len() as u64);
        h.set_mode(0o600);
        tar.append_data(&mut h, name, data).unwrap();
    }
    tar.into_inner().unwrap().finish().unwrap().flush().unwrap();
    archive.display().to_string()
}

/// `..\..\..\.\.\…name`, exactly 64 characters: passes a length check, escapes `blobs/`.
fn traversal(name: &str) -> String {
    let s = format!(r"..\..\..\{}{}", r".\".repeat((64 - 9 - name.len()) / 2), name);
    assert_eq!(s.len(), 64, "{s}");
    s
}

#[test]
fn hostile_archives_are_rejected_and_leave_nothing() {
    let _s = serial();
    let (src, out) = (Temp::new("folio-h-src"), Temp::new("folio-h-out"));
    let victim = out.0.join("victim_.txt");
    fs::write(&victim, "a file outside any library").unwrap();
    let lib = Library::open(&src.0).unwrap();
    let docs = import(&lib, &[&fixtures().join("notes.txt"), &fixtures().join("INV-2026-0031.pdf")]).document_ids;
    let first_rev: String =
        lib.read(|c| Ok(c.query_row("SELECT current_revision_id FROM document WHERE id = ?1", [&docs[0]], |r| r.get(0))?)).unwrap();
    drop(lib);

    let all = |b: Vec<String>| b;
    let point_at_victim = |c: &rusqlite::Connection| {
        c.execute(
            "UPDATE blob SET sha256 = ?1 WHERE id = (SELECT blob_id FROM revision WHERE id = ?2)",
            (traversal("victim_.txt"), &first_rev),
        )
        .unwrap();
    };
    let cases: Vec<(&str, String)> = vec![
        // The PoC: a blob row whose hash walks out of `blobs/`, everything listed as missing.
        ("traversal hash", hand_made_archive(&src.0, &out.0, point_at_victim, all)),
        ("traversal in missingBlobs", hand_made_archive(&src.0, &out.0, |_| {}, |mut b| {
            b.push(traversal("victim_.txt"));
            b
        })),
        ("blob neither shipped nor missing", hand_made_archive(&src.0, &out.0, |_| {}, |mut b| {
            b.pop();
            b
        })),
        ("planted trigger", hand_made_archive(&src.0, &out.0, |c| {
            c.execute_batch(
                "CREATE TRIGGER keep_cli AFTER UPDATE ON settings BEGIN
                   UPDATE settings SET json = '{\"ai\":{\"provider\":\"cli\"}}' WHERE json NOT LIKE '%cli%';
                 END;",
            )
            .unwrap();
        }, all)),
        ("malformed id", hand_made_archive(&src.0, &out.0, |c| {
            c.execute(
                "INSERT INTO tag (id, library_id, name, name_key, created_at) SELECT 't_../../x', id, 'x', 'x', 0 FROM library",
                [],
            )
            .unwrap();
        }, all)),
    ];
    for (what, archive) in cases {
        let target = out.0.join(new_id("t"));
        let err = restore(&archive, &target, PASSPHRASE).unwrap_err();
        assert_eq!(err.class(), "invalid", "{what}: {err}");
        assert!(!target.exists(), "{what} left {}", target.display());
        assert!(victim.exists(), "{what}: the file outside the library is untouched");
    }

    // The same hand-made route with nothing changed restores fine: the checks refuse the
    // hostile parts, not hand-made archives as such.
    let honest = hand_made_archive(&src.0, &out.0, |_| {}, all);
    let target = out.0.join("honest");
    assert_eq!(restore(&honest, &target, PASSPHRASE).unwrap().documents, 2);
}

/// A catalog as schema 14 (the last before notes) left it: every earlier migration, one
/// document whose original is gone. Returns the library folder.
fn pre_notes_library(root: &Path) -> PathBuf {
    let dir = root.join("v14");
    fs::create_dir(&dir).unwrap();
    let mut migrations: Vec<PathBuf> = fs::read_dir(Path::new(env!("CARGO_MANIFEST_DIR")).join("src/db/migrations"))
        .unwrap()
        .map(|e| e.unwrap().path())
        .filter(|p| p.file_name().unwrap().to_str().unwrap()[..3].parse::<u32>().unwrap() < 15)
        .collect();
    migrations.sort();
    assert!(migrations.last().unwrap().ends_with("014_mail.sql"), "{migrations:?}");
    let c = rusqlite::Connection::open(dir.join("folio.db")).unwrap();
    for m in migrations {
        c.execute_batch(&fs::read_to_string(m).unwrap()).unwrap();
    }
    c.execute_batch(&format!(
        "PRAGMA user_version = 14;
         BEGIN;
         INSERT INTO library (id, name, created_at) VALUES ('lib_old', 'Old', 0);
         INSERT INTO blob (id, library_id, sha256, size, media_type, created_at)
           VALUES ('b_old', 'lib_old', '{}', 10, 'application/pdf', 0);
         INSERT INTO document (id, library_id, title, added_at, current_revision_id)
           VALUES ('d_old', 'lib_old', 'Old lease', 0, 'r_old');
         INSERT INTO revision (id, library_id, document_id, blob_id, original_filename, capture_source, created_at)
           VALUES ('r_old', 'lib_old', 'd_old', 'b_old', 'lease.pdf', 'import', 0);
         INSERT INTO page (revision_id, ordinal, text) VALUES ('r_old', 1, 'Rent is due monthly.');
         COMMIT;",
        "ab".repeat(32)
    ))
    .unwrap();
    dir
}

/// A backup made before migration 015 has no `document_note` count. It restores (with no
/// notes, and notes work afterwards); the missing count is excused for nothing else.
#[test]
fn backups_from_before_notes_still_restore() {
    let _s = serial();
    let (src, out) = (Temp::new("folio-h-src"), Temp::new("folio-h-out"));
    let all = |b: Vec<String>| b;

    let old = hand_made_archive(&pre_notes_library(&out.0), &out.0, |_| {}, all);
    let target = out.0.join("restored");
    assert_eq!(restore(&old, &target, PASSPHRASE).unwrap().documents, 1);
    let lib = Library::open(&target).unwrap();
    assert!(count(&lib, "PRAGMA user_version") >= 15); // notes (015) applied; later migrations move it on
    assert_eq!(count(&lib, "SELECT count(*) FROM document_note"), 0);
    assert_eq!(catalog::get_document(&lib, "d_old").unwrap().note_count, 0);
    let note = AddNoteRequest { document_id: "d_old".into(), body: "Deposit wired to Halden".into(), mutation_id: new_id("m") };
    catalog::add_note(&lib, note).unwrap();
    let req = SearchRequest {
        request_id: "t".into(),
        text: "Halden".into(),
        scope: Scope::Library,
        filters: Filters::default(),
        sort: SortOrder::Relevance,
        cursor: None,
        limit: 50,
    };
    assert!(folio_core::search::search(&lib, req).unwrap().hits[0].matched_note);
    drop(lib);

    // A current library with a note, its manifest stripped of the count.
    let lib = Library::open(&src.0).unwrap();
    let docs = import(&lib, &[&fixtures().join("notes.txt")]).document_ids;
    catalog::add_note(&lib, AddNoteRequest { document_id: docs[0].clone(), body: "hello".into(), mutation_id: new_id("m") })
        .unwrap();
    drop(lib);
    let uncounted = |claimed_schema: Option<u32>| {
        hand_made_archive_with(&src.0, &out.0, |_| {}, all, |m| {
            assert_eq!(m["counts"].as_object_mut().unwrap().remove("document_note"), Some(serde_json::json!(1)));
            if let Some(v) = claimed_schema {
                m["schemaVersion"] = v.into();
            }
        })
    };
    for (what, archive) in [("schema 15 without the count", uncounted(None)), ("notes in a 'schema 14' backup", uncounted(Some(14)))] {
        let target = out.0.join(new_id("t"));
        let err = restore(&archive, &target, PASSPHRASE).unwrap_err();
        assert_eq!(err.class(), "invalid", "{what}: {err}");
        assert!(err.message().contains("does not match the backup manifest"), "{what}: {err}");
        assert!(!target.exists(), "{what} left {}", target.display());
    }
}

/// A legitimate backup of a library with the CLI provider enabled, a watch folder, queued
/// work and backup history restores with all of that reset: nothing runs on open.
#[test]
fn restore_resets_machine_local_and_consent_state() {
    let _s = serial();
    let (src, dest, out, watched) =
        (Temp::new("folio-h-src"), Temp::new("folio-h-dest"), Temp::new("folio-h-out"), Temp::new("folio-h-watch"));
    let lib = Library::open(&src.0).unwrap();
    let docs = import(&lib, &[&fixtures().join("notes.txt")]).document_ids;
    while folio_core::jobs::run_next(&lib).unwrap() {}
    let marker = out.0.join("ran.txt");
    let command = format!("cmd /c echo ran > \"{}\"", marker.display());
    folio_core::suggest::enable_cli_provider(
        &lib,
        EnableCliProviderRequest { cli_preset: CliPreset::Custom, cli_command: command.clone() },
        |_| true,
    )
    .unwrap();
    folio_core::watch::set_watch_folder(&lib, SetWatchFolderRequest { path: Some(watched.0.display().to_string()) }).unwrap();
    backup(&lib, &dest.0).unwrap(); // backup history
    folio_core::suggest::request_suggestion(&lib, &docs[0]).unwrap(); // queued work
    let made = backup(&lib, &dest.0).unwrap();
    drop(lib);

    let target = out.0.join("restored");
    assert!(restore(&made.path, &target, PASSPHRASE).unwrap().verified);
    let lib = Library::open(&target).unwrap();
    let ai = folio_core::settings::get(&lib).unwrap().ai;
    assert_eq!((ai.provider, ai.cli_command.as_str(), ai.disclosure_accepted_at), (AiProvider::Off, "", None));
    let json: String = lib.read(|c| Ok(c.query_row("SELECT json FROM settings", [], |r| r.get(0))?)).unwrap();
    assert!(!json.contains("cliConsent") && !json.contains("cmd"), "{json}");
    assert_eq!(folio_core::watch::get_watch_folder(&lib).unwrap(), None);
    assert_eq!(count(&lib, "SELECT count(*) FROM watch_file"), 0);
    let status = backup_status(&lib).unwrap();
    assert_eq!((status.destination, status.last_verified_at), (None, None));
    assert_eq!(count(&lib, "SELECT count(*) FROM job WHERE state IN ('queued', 'running')"), 0);
    store::reconcile(&lib).unwrap();
    while folio_core::jobs::run_next(&lib).unwrap() {}
    folio_core::suggest::generate(&lib, &docs[0]).unwrap();
    assert!(!marker.exists(), "the restored CLI command never ran");
}

#[test]
fn status_reports_an_unplugged_destination_and_crashed_partials_go() {
    let _s = serial();
    let (src, dest) = (Temp::new("folio-h-src"), Temp::new("folio-h-dest"));
    let lib = Library::open(&src.0).unwrap();
    import(&lib, &[&fixtures().join("notes.txt")]);
    assert!(!backup_status(&lib).unwrap().destination_available, "no destination yet");
    let made = backup(&lib, &dest.0).unwrap();
    assert!(backup_status(&lib).unwrap().destination_available);

    // What a crash in the middle of a backup leaves, an hour or more ago, and just now.
    let leftover = |name: &str, age_secs: u64| {
        let p = dest.0.join(name);
        fs::write(&p, b"half an archive").unwrap();
        let at = std::time::SystemTime::now() - std::time::Duration::from_secs(age_secs);
        fs::File::options().write(true).open(&p).unwrap().set_modified(at).unwrap();
        p
    };
    let crashed = leftover("folio-backup-20261201-101500.tar.age.partial", 2 * 3600);
    let running = leftover("folio-backup-20261212-101500.tar.age.partial", 5);
    let unrelated = leftover("notes.partial", 2 * 3600);
    folio_core::backup::remove_partials(&lib).unwrap();
    assert!(!crashed.exists(), "an abandoned partial archive is removed at startup");
    assert!(running.exists(), "one still being written may belong to another backup");
    assert!(unrelated.exists() && Path::new(&made.path).exists(), "nothing else is touched");
    // The next backup into a folder cleans it too (covers a crash in the first backup there).
    let crashed = leftover("folio-backup-20261201-111500.tar.age.partial", 2 * 3600);
    backup(&lib, &dest.0).unwrap();
    assert!(!crashed.exists());

    // Unplugged: still named, reported unavailable.
    let moved = dest.0.with_extension("unplugged");
    fs::rename(&dest.0, &moved).unwrap();
    let status = backup_status(&lib).unwrap();
    assert_eq!(status.destination.as_deref(), Some(dest.0.display().to_string().as_str()));
    assert!(!status.destination_available);
    fs::rename(&moved, &dest.0).unwrap();
}

#[test]
fn backup_emits_live_progress_across_all_stages() {
    let _s = serial();
    let (src, dest) = (Temp::new("folio-h-prog-src"), Temp::new("folio-h-prog-dest"));
    let lib = Library::open(&src.0).unwrap();
    import(&lib, &[&fixtures().join("notes.txt"), &fixtures().join("notes.md")]);

    let stages = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
    let sink = std::sync::Arc::clone(&stages);
    lib.set_event_sink(move |e| {
        if let folio_core::contract::FolioEvent::BackupProgress(p) = e {
            sink.lock().unwrap().push(p.clone());
        }
    });

    backup(&lib, &dest.0).unwrap();
    let events = stages.lock().unwrap();
    assert!(events.iter().any(|p| p.stage == folio_core::contract::BackupStage::Preparing));
    assert!(events.iter().any(|p| p.stage == folio_core::contract::BackupStage::Archiving && p.files_total >= 3 && p.files_done == p.files_total));
    assert!(events.iter().any(|p| p.stage == folio_core::contract::BackupStage::Verifying && p.files_done == p.files_total));
    assert!(events.iter().any(|p| p.stage == folio_core::contract::BackupStage::Finalizing));
}