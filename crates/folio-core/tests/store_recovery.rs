//! Track A storage: crash recovery at every point of the import pipeline, and purge.

use std::fs;
use std::path::{Path, PathBuf};

use folio_core::contract::{DocumentFlag, DocumentIdsRequest, DuplicatePolicy, ImportBatchRequest};
use folio_core::error::FolioError;
use folio_core::db::{Library, load_documents, new_id, now_ms};
use folio_core::store::{self, Staging};
use folio_core::{import, jobs};

struct TempLibrary {
    lib: Option<Library>,
    dir: PathBuf,
}

impl TempLibrary {
    fn new() -> Self {
        let dir = std::env::temp_dir().join(new_id("folio-test"));
        Self { lib: Some(Library::open(&dir).unwrap()), dir }
    }
    fn lib(&self) -> &Library {
        self.lib.as_ref().unwrap()
    }
    /// Closes every connection without any cleanup, as a crash would, and opens again.
    fn reopen(&mut self) {
        self.lib.take();
        self.lib = Some(Library::open(&self.dir).unwrap());
    }
    /// A source directory next to the library, removed with it.
    fn source(&self, name: &str, bytes: &[u8]) -> PathBuf {
        let dir = self.dir.with_extension("src");
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join(name);
        fs::write(&path, bytes).unwrap();
        path
    }
}

impl Drop for TempLibrary {
    fn drop(&mut self) {
        self.lib.take();
        let _ = fs::remove_dir_all(&self.dir);
        let _ = fs::remove_dir_all(self.dir.with_extension("src"));
    }
}

fn import(lib: &Library, path: &Path, policy: DuplicatePolicy) -> String {
    let receipt = import::import_batch(
        lib,
        ImportBatchRequest {
            paths: vec![path.to_string_lossy().into()],
            keep_subfolders: false,
            target_folder_id: None,
            on_duplicate: policy,
            idempotency_key: new_id("k"),
        },
    )
    .unwrap();
    receipt.document_ids.into_iter().next().expect("one new document")
}

fn count(lib: &Library, sql: &str) -> i64 {
    lib.read(|c| Ok(c.query_row(sql, [], |r| r.get(0))?)).unwrap()
}

fn files_in(dir: &Path) -> Vec<PathBuf> {
    let Ok(entries) = fs::read_dir(dir) else { return Vec::new() };
    entries
        .flat_map(|e| {
            let p = e.unwrap().path();
            if p.is_dir() { files_in(&p) } else { vec![p] }
        })
        .collect()
}

#[test]
fn reconcile_after_a_crash_at_every_point_of_an_import() {
    let mut t = TempLibrary::new();
    let kept_src = t.source("kept.txt", b"committed before the crash");
    let lost_src = t.source("lost.txt", b"bytes that will go missing");
    let kept = import(t.lib(), &kept_src, DuplicatePolicy::Skip);
    let lost = import(t.lib(), &lost_src, DuplicatePolicy::Skip);
    let lost_rev = t.lib().read(|c| load_documents(c, std::slice::from_ref(&lost))).unwrap()[0].revision_id.clone();

    // Crash point 1: staged (complete or partial) but never placed, by a process now gone.
    let staging = store::staging_dir(t.lib());
    fs::write(staging.join("4242-abandoned.part"), b"half a file").unwrap();
    fs::write(staging.join("4242-finished.part"), b"a whole file, not yet placed").unwrap();
    // Crash point 2: placed under its hash, catalog never committed.
    let mut s = Staging::create(t.lib()).unwrap();
    s.write(b"placed but never catalogued").unwrap();
    let staged = s.finish().unwrap();
    let orphan = store::blob_file(t.lib(), &staged.sha256).unwrap();
    store::place(t.lib(), staged).unwrap();
    assert!(orphan.is_file());
    // Crash point 3 is `kept`: committed. And a committed document whose bytes vanished.
    let lost_blob = store::blob_path(t.lib(), &lost_rev).unwrap();
    fs::remove_file(&lost_blob).unwrap();
    // A worker died holding a job.
    let job = jobs::claim(t.lib()).unwrap().expect("queued extract job");

    t.reopen();
    let lib = t.lib();
    store::reconcile(lib).unwrap();

    assert!(files_in(&store::staging_dir(lib)).is_empty(), "staging not cleaned");
    assert!(!orphan.exists(), "unreferenced blob kept");
    let blobs = files_in(&lib.root().join("blobs"));
    assert_eq!(blobs.len(), 1, "{blobs:?}");

    let docs = lib.read(|c| load_documents(c, &[kept.clone(), lost.clone()])).unwrap();
    let kept_rev = &docs[0].revision_id;
    assert_eq!(fs::read(store::blob_path(lib, kept_rev).unwrap()).unwrap(), fs::read(&kept_src).unwrap());
    assert!(!docs[0].flags.contains(&DocumentFlag::OriginalMissing));
    assert!(docs[1].flags.contains(&DocumentFlag::OriginalMissing), "{:?}", docs[1].flags);
    assert!(matches!(store::blob_path(lib, &lost_rev), Err(FolioError::NotFound(_))));
    assert_eq!(count(lib, "SELECT count(*) FROM document"), 2, "a committed document was lost");

    let (state, attempt): (String, u32) = lib
        .read(|c| Ok(c.query_row("SELECT state, attempt FROM job WHERE id = ?1", [job.id], |r| Ok((r.get(0)?, r.get(1)?)))?))
        .unwrap();
    assert_eq!((state.as_str(), attempt), ("queued", 1));

    // Importing the same bytes again restores the missing copy; reconcile agrees.
    let receipt = import::import_batch(
        lib,
        ImportBatchRequest {
            paths: vec![lost_src.to_string_lossy().into()],
            keep_subfolders: false,
            target_folder_id: None,
            on_duplicate: DuplicatePolicy::Skip,
            idempotency_key: new_id("k"),
        },
    )
    .unwrap();
    assert_eq!(receipt.duplicates[0].existing_document_id, lost);
    store::reconcile(lib).unwrap();
    let healed = lib.read(|c| load_documents(c, std::slice::from_ref(&lost))).unwrap();
    assert!(healed[0].flags.iter().all(|f| *f != DocumentFlag::OriginalMissing));
    assert_eq!(fs::read(store::blob_path(lib, &lost_rev).unwrap()).unwrap(), fs::read(&lost_src).unwrap());
    assert_eq!(files_in(&lib.root().join("blobs")).len(), 2);
}

#[test]
fn reconcile_keeps_staging_files_of_this_process() {
    let t = TempLibrary::new();
    let mut s = Staging::create(t.lib()).unwrap();
    s.write(b"in flight").unwrap();
    store::reconcile(t.lib()).unwrap();
    s.write(b" and still writing").unwrap();
    let staged = s.finish().unwrap();
    assert!(staged.path().is_file());
    drop(staged);
    assert!(files_in(&store::staging_dir(t.lib())).is_empty(), "dropped staging file not removed");
}

#[test]
fn purge_deletes_everything_but_bytes_still_referenced() {
    let t = TempLibrary::new();
    let lib = t.lib();
    let lease = t.source("lease.pdf", b"%PDF-1.7 the security deposit equals one month of rent");
    let copy = t.source("lease_copy.pdf", b"%PDF-1.7 the security deposit equals one month of rent");
    let other = t.source("notes.txt", b"unrelated");
    let first = import(lib, &lease, DuplicatePolicy::Skip);
    let second = import(lib, &copy, DuplicatePolicy::KeepSeparate);
    let third = import(lib, &other, DuplicatePolicy::Skip);
    let docs = lib.read(|c| load_documents(c, &[first.clone(), second.clone()])).unwrap();
    let (rev1, rev2) = (docs[0].revision_id.clone(), docs[1].revision_id.clone());
    let shared = store::blob_path(lib, &rev1).unwrap();
    assert_eq!(shared, store::blob_path(lib, &rev2).unwrap());

    // Derivatives and history for the first document.
    let artifact = lib.root().join(store::CACHE_DIR).join("thumbs").join("lease.png");
    fs::create_dir_all(artifact.parent().unwrap()).unwrap();
    fs::write(&artifact, b"png").unwrap();
    lib.write(|c| {
        c.execute("INSERT INTO page (revision_id, ordinal, text) VALUES (?1, 1, 'security deposit')", [&rev1])?;
        c.execute(
            "INSERT INTO artifact (revision_id, kind, engine_version, path, created_at) VALUES (?1, 'thumbnail', 'x', 'thumbs/lease.png', 0)",
            [&rev1],
        )?;
        c.execute(
            "INSERT INTO change (library_id, group_id, mutation_id, entity_kind, entity_id, old_json, new_json, created_at)
             VALUES (?1, 'g', 'm', 'document', ?2, '{\"title\":\"secret\"}', '{\"title\":\"x\"}', 0)",
            (lib.id(), &first),
        )?;
        Ok(())
    })
    .unwrap();

    let purge = |ids: &[&String]| {
        store::purge_documents(
            lib,
            DocumentIdsRequest { document_ids: ids.iter().map(|s| s.to_string()).collect(), mutation_id: new_id("m") },
        )
    };
    let trash = |id: &str| lib.write(|c| Ok(c.execute("UPDATE document SET trashed_at = ?1 WHERE id = ?2", (now_ms(), id))?)).unwrap();

    // Only trashed documents can be purged, and a refusal changes nothing.
    assert!(matches!(purge(&[&first]), Err(FolioError::Invalid(_))));
    trash(&first);
    assert!(matches!(purge(&[&first, &third]), Err(FolioError::Invalid(_))));
    assert_eq!(count(lib, "SELECT count(*) FROM document"), 3);

    let receipt = purge(&[&first]).unwrap();
    assert_eq!((receipt.affected, receipt.undo_id), (1, None));
    assert!(shared.is_file(), "bytes still referenced by the second document were deleted");
    assert!(!artifact.exists(), "derivative left behind");
    let leftovers: Vec<i64> = lib
        .read(|c| {
            [
                "SELECT count(*) FROM revision WHERE document_id = ?1",
                "SELECT count(*) FROM page_fts WHERE page_fts MATCH 'deposit'",
                "SELECT count(*) FROM document_fts WHERE document_id = ?1",
                "SELECT count(*) FROM job WHERE revision_id IN (SELECT id FROM revision WHERE document_id = ?1)",
                "SELECT count(*) FROM change WHERE entity_id = ?1 AND (old_json IS NOT NULL OR new_json IS NOT NULL)",
                "SELECT count(*) FROM artifact",
            ]
            .iter()
            .map(|sql| {
                let mut q = c.prepare(sql)?;
                let n = if q.parameter_count() == 1 { q.query_row([&first], |r| r.get(0))? } else { q.query_row([], |r| r.get(0))? };
                Ok(n)
            })
            .collect()
        })
        .unwrap();
    assert_eq!(leftovers, [0, 0, 0, 0, 0, 0]);
    assert_eq!(count(lib, "SELECT count(*) FROM change WHERE new_json IS NULL AND old_json IS NULL"), 1, "tombstone");
    assert_eq!(fs::read(store::blob_path(lib, &rev2).unwrap()).unwrap(), fs::read(&copy).unwrap());

    trash(&second);
    purge(&[&second]).unwrap();
    assert!(!shared.exists(), "unreferenced bytes kept");
    assert_eq!(count(lib, "SELECT count(*) FROM blob"), 1);
    assert_eq!(files_in(&lib.root().join("blobs")).len(), 1);
    assert_eq!(purge(&[&second]).unwrap().affected, 0, "purging again is a no-op");
    assert!(store::blob_path(lib, &lib.read(|c| load_documents(c, std::slice::from_ref(&third))).unwrap()[0].revision_id).is_ok());
}
