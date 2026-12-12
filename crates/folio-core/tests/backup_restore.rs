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
    ["document", "revision", "blob", "person", "tag", "folder", "category", "document_tag", "document_person"]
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
    shas.into_iter().map(|s| (s.clone(), fs::read(store::blob_file(lib, &s)).unwrap())).collect()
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
    assert_eq!(originals(&lib), want_originals, "every original byte-identical");

    let lease = catalog::get_document(&lib, &lease_id).unwrap();
    assert_eq!(lease, want_lease);
    assert_eq!(lease.title, "Apartment lease");
    assert_eq!(lease.folder_id.as_deref(), Some(apt.id.as_str()));
    assert_eq!(lease.category_id.as_deref(), Some(contract.id.as_str()));
    assert_eq!(lease.tag_ids.len(), 2);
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
        assert_eq!(store::hash_file(&store::blob_file(&r, &sha)).unwrap(), (sha, size as u64));
    }
    assert_eq!(count(&r, "SELECT count(*) FROM blob WHERE missing_at IS NOT NULL"), 0);
}
