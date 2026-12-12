//! Seams between tracks: catalog undo after a store purge, trash/restore against the job
//! queue, search latency while a bulk import drains, and one shared blob for an imported
//! duplicate through backup and restore. Run with `--nocapture` for the measurements.

mod e2e_common;

use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use e2e_common::*;
use folio_core::contract::{
    BackupRequest, DocumentChange, DocumentIdsRequest, DuplicatePolicy, RestoreRequest, TagInput, UpdateDocumentRequest,
    UpdateOutcome,
};
use folio_core::db::new_id;
use folio_core::{backup, catalog, jobs, store};

#[test]
fn undo_of_an_edit_to_a_purged_document_skips_cleanly() {
    let tmp = TempDir::new("purge-undo");
    let lib = open(&tmp.path("library"));
    let doc = import(&lib, &[fixture("notes.txt")], DuplicatePolicy::Skip).document_ids.remove(0);
    let tag = catalog::save_tag(&lib, TagInput { id: None, name: "Moving".into() }).unwrap();
    let version = catalog::get_document(&lib, &doc).unwrap().version;
    let UpdateOutcome::Updated { undo_id, .. } = catalog::update_document(
        &lib,
        UpdateDocumentRequest {
            document_id: doc.clone(),
            expected_version: version,
            changes: vec![DocumentChange::SetTitle { title: "Moving notes".into() }, DocumentChange::AddTags { tag_ids: vec![tag.id] }],
            mutation_id: new_id("m"),
        },
    )
    .unwrap() else {
        panic!("edit conflicted")
    };
    let ids = |m: &str| DocumentIdsRequest { document_ids: vec![doc.clone()], mutation_id: m.into() };
    catalog::trash_documents(&lib, ids("trash")).unwrap();
    store::purge_documents(&lib, ids("purge")).unwrap();

    let report = catalog::undo(&lib, &undo_id).expect("undo after purge is not an error");
    println!("undo after purge skipped: {:?}", report.skipped);
    assert!(
        report.skipped.iter().any(|s| s.entity_kind == "document" && s.entity_id == doc && s.field == "*"),
        "the purged document is reported as skipped: {report:?}"
    );
    assert_eq!(count(&lib, "SELECT count(*) FROM document"), 0, "undo never resurrects a purged document");
}

#[test]
fn trash_cancels_queued_jobs_and_restore_requeues_them() {
    let tmp = TempDir::new("trash-jobs");
    let lib = open(&tmp.path("library"));
    let doc = import(&lib, &[fixture("INV-2026-0031.pdf")], DuplicatePolicy::Skip).document_ids.remove(0);
    let queued = || count(&lib, "SELECT count(*) FROM job WHERE state = 'queued'");
    let cancelled = || count(&lib, "SELECT count(*) FROM job WHERE state = 'cancelled'");
    let before = queued();
    assert!(before > 0, "import queued work");

    let ids = |m: &str| DocumentIdsRequest { document_ids: vec![doc.clone()], mutation_id: m.into() };
    catalog::trash_documents(&lib, ids("trash")).unwrap();
    assert_eq!(queued(), 0, "trash cancels queued jobs");
    assert_eq!(cancelled(), before);
    assert!(!jobs::run_next(&lib).unwrap(), "nothing runs for a trashed document");

    catalog::restore_documents(&lib, ids("restore")).unwrap();
    assert_eq!(queued(), before, "restore requeues them");
    drain(&lib);
    let record = catalog::get_document(&lib, &doc).unwrap();
    assert_eq!(record.page_count, 1);
    assert!(record.flags.is_empty(), "{:?}", record.flags);
}

#[test]
fn search_stays_responsive_while_a_bulk_import_drains() {
    let tmp = TempDir::new("latency");
    let lib = open(&tmp.path("library"));
    // Something to find before the load starts.
    import(&lib, &[fixture("lease_scan_final_v2.pdf")], DuplicatePolicy::Skip);
    drain(&lib);

    let corpus: Vec<_> = [
        "lease_scanned.pdf",
        "IMG_4821.jpg",
        "kira_sozlesmesi_tarama.png",
        "kira_sozlesmesi.pdf",
        "Policy_2026_Family.pdf",
        "Forma_FY2026_Report.pdf",
        "SignalBank_2026_12.pdf",
        "LX1805_BoardingPass.pdf",
        "INV-2026-0031.pdf",
        "notes.txt",
        "notes.md",
    ]
    .iter()
    .map(|f| fixture(f))
    .collect();
    let done = AtomicBool::new(false);
    let mut latencies = Vec::new();
    let mut imported = 0;
    std::thread::scope(|s| {
        // The bulk import (three separate copies of the corpus) and two workers, as the host runs them.
        let importer = s.spawn(|| (0..3).map(|_| import(&lib, &corpus, DuplicatePolicy::KeepSeparate).document_ids.len()).sum::<usize>());
        let workers: Vec<_> = (0..2)
            .map(|_| {
                s.spawn(|| {
                    while !done.load(Ordering::SeqCst) {
                        if !jobs::run_next(&lib).unwrap() {
                            std::thread::sleep(Duration::from_millis(50));
                        }
                    }
                })
            })
            .collect();
        let started = Instant::now();
        while started.elapsed() < Duration::from_secs(600) {
            let t = Instant::now();
            let res = search(&lib, "security deposit");
            latencies.push(t.elapsed());
            assert!(!res.hits.is_empty());
            let pending = count(&lib, "SELECT count(*) FROM job WHERE state IN ('queued', 'running')");
            if importer.is_finished() && pending == 0 {
                break;
            }
            std::thread::sleep(Duration::from_millis(25));
        }
        done.store(true, Ordering::SeqCst);
        imported = importer.join().unwrap();
        workers.into_iter().for_each(|w| w.join().unwrap());
    });

    latencies.sort();
    let pct = |p: f64| latencies[((latencies.len() - 1) as f64 * p).round() as usize];
    println!(
        "search during bulk import of {imported} documents: {} queries, p50 {:?}, p95 {:?}, p99 {:?}, max {:?}",
        latencies.len(),
        pct(0.5),
        pct(0.95),
        pct(0.99),
        latencies.last().unwrap()
    );
    assert_eq!(count(&lib, "SELECT count(*) FROM job WHERE state IN ('queued', 'running')"), 0, "the import drained");
    assert!(pct(0.95) < Duration::from_millis(200), "plan §08: under 200 ms for concurrent warm search");
}

#[test]
fn a_duplicate_shares_one_blob_through_backup_and_restore() {
    let tmp = TempDir::new("dup-blob");
    let lib = open(&tmp.path("library"));
    let receipt = import(&lib, &[fixture("lease_scan_final_v2.pdf"), fixture("lease_copy_renamed.pdf")], DuplicatePolicy::KeepSeparate);
    assert_eq!(receipt.document_ids.len(), 2, "kept as two records");
    assert_eq!(receipt.duplicates.len(), 1);
    assert_eq!(count(&lib, "SELECT count(*) FROM blob"), 1);
    assert_eq!(blob_files(lib.root()), 1);

    let backups = tmp.path("backups");
    std::fs::create_dir_all(&backups).unwrap();
    let pass = "duplicate test passphrase";
    let backed = backup::backup_now(&lib, BackupRequest { destination_dir: backups.to_string_lossy().into(), passphrase: pass.into() }).unwrap();
    assert_eq!(backed.documents, 2);
    let target = tmp.path("restored");
    std::fs::create_dir_all(&target).unwrap();
    let restored = backup::restore_backup(RestoreRequest {
        archive_path: backed.path,
        target_dir: target.to_string_lossy().into(),
        passphrase: pass.into(),
    })
    .unwrap();
    let lib = open(std::path::Path::new(&restored.library_dir));
    assert_eq!(count(&lib, "SELECT count(*) FROM document"), 2);
    assert_eq!(count(&lib, "SELECT count(*) FROM blob"), 1, "still one blob row");
    assert_eq!(blob_files(lib.root()), 1, "still one blob file");
}
