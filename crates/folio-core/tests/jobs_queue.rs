//! Track A jobs: dedupe, leases, retries, isolation, priority, cancellation and progress.
//! Handlers are injected: the production dispatch calls other tracks' functions.

use std::cell::RefCell;
use std::fs;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use folio_core::contract::{FolioEvent, JobStage};
use folio_core::error::FolioError;
use folio_core::db::{Library, new_id, now_ms};
use folio_core::jobs::{self, Job, MAX_ATTEMPTS};
use rusqlite::params;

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
}

impl Drop for TempLibrary {
    fn drop(&mut self) {
        self.lib.take();
        let _ = fs::remove_dir_all(&self.dir);
    }
}

/// A document with one revision, seeded as track A's import would leave it.
fn seed_document(lib: &Library) -> (String, String) {
    let (blob, doc, rev) = (new_id("b"), new_id("d"), new_id("r"));
    lib.write(|c| {
        let sha = format!("{:0>64}", &blob[2..]);
        c.execute(
            "INSERT INTO blob (id, library_id, sha256, size, media_type, created_at) VALUES (?1, ?2, ?3, 1, 'application/pdf', 0)",
            params![blob, lib.id(), sha],
        )?;
        c.execute(
            "INSERT INTO document (id, library_id, title, added_at, current_revision_id) VALUES (?1, ?2, 't', 0, ?3)",
            params![doc, lib.id(), rev],
        )?;
        add_revision(c, lib, &doc, &rev, &blob)?;
        Ok(())
    })
    .unwrap();
    (doc, rev)
}

fn add_revision(c: &rusqlite::Connection, lib: &Library, doc: &str, rev: &str, blob: &str) -> rusqlite::Result<usize> {
    c.execute(
        "INSERT INTO revision (id, library_id, document_id, blob_id, original_filename, capture_source, created_at)
         VALUES (?1, ?2, ?3, ?4, 'f.pdf', 'import', 0)",
        params![rev, lib.id(), doc, blob],
    )
}

fn enqueue(lib: &Library, stage: JobStage, rev: &str, ordinal: u32, engine: &str) {
    lib.write(|c| jobs::enqueue(c, stage, rev, ordinal, engine)).unwrap();
}

fn job_state(lib: &Library, id: i64) -> (String, u32, Option<String>) {
    lib.read(|c| {
        Ok(c.query_row("SELECT state, attempt, error_class FROM job WHERE id = ?1", [id], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?))
        })?)
    })
    .unwrap()
}

fn sql(lib: &Library, sql: &str) {
    lib.write(|c| Ok(c.execute(sql, [])?)).unwrap();
}

fn count(lib: &Library, sql: &str) -> i64 {
    lib.read(|c| Ok(c.query_row(sql, [], |r| r.get(0))?)).unwrap()
}

/// Runs everything claimable, recording which job ran in which order.
fn drain(lib: &Library, mut handler: impl FnMut(&Job) -> Result<(), FolioError>) -> Vec<Job> {
    let ran = RefCell::new(Vec::new());
    while jobs::run_next_with(lib, |_, job| {
        ran.borrow_mut().push(job.clone());
        handler(job)
    })
    .unwrap()
    {}
    ran.into_inner()
}

#[test]
fn enqueue_dedupes_on_revision_stage_page_and_engine() {
    let t = TempLibrary::new();
    let lib = t.lib();
    let (_, rev) = seed_document(lib);
    enqueue(lib, JobStage::Ocr, &rev, 2, "tess-5");
    enqueue(lib, JobStage::Ocr, &rev, 2, "tess-5");
    assert_eq!(count(lib, "SELECT count(*) FROM job"), 1);
    enqueue(lib, JobStage::Ocr, &rev, 2, "tess-6");
    enqueue(lib, JobStage::Ocr, &rev, 3, "tess-5");
    enqueue(lib, JobStage::Extract, &rev, 2, "tess-5");
    assert_eq!(count(lib, "SELECT count(*) FROM job"), 4);

    // Done work stays done; failed work is queued afresh.
    sql(lib, "UPDATE job SET state = 'done' WHERE engine_version = 'tess-6'");
    sql(lib, "UPDATE job SET state = 'failed', attempt = 3, error_class = 'io' WHERE ordinal = 3");
    enqueue(lib, JobStage::Ocr, &rev, 2, "tess-6");
    enqueue(lib, JobStage::Ocr, &rev, 3, "tess-5");
    assert_eq!(count(lib, "SELECT count(*) FROM job WHERE engine_version = 'tess-6' AND state = 'done'"), 1);
    assert_eq!(count(lib, "SELECT count(*) FROM job WHERE ordinal = 3 AND state = 'queued' AND attempt = 0 AND error_class IS NULL"), 1);
    assert_eq!(count(lib, "SELECT count(*) FROM job"), 4);

    let missing = lib.write(|c| jobs::enqueue(c, JobStage::Ocr, "r_missing", 1, ""));
    assert!(matches!(missing, Err(FolioError::NotFound(_))));
}

#[test]
fn expired_leases_are_reclaimed_and_late_workers_are_fenced_off() {
    let t = TempLibrary::new();
    let lib = t.lib();
    let (_, rev) = seed_document(lib);
    enqueue(lib, JobStage::Extract, &rev, 0, "");

    let dead = jobs::claim(lib).unwrap().unwrap();
    assert_eq!(dead.attempt, 1);
    assert!(jobs::claim(lib).unwrap().is_none(), "a leased job was handed out twice");
    assert_eq!(jobs::reclaim_expired(lib).unwrap(), 0, "lease still valid");

    sql(lib, "UPDATE job SET lease_expires_at = 1");
    assert_eq!(jobs::reclaim_expired(lib).unwrap(), 1);
    assert_eq!(job_state(lib, dead.id).0, "queued");

    let ran = drain(lib, |_| Ok(()));
    assert_eq!(ran.len(), 1);
    assert_eq!(ran[0].attempt, 2);
    // The first worker wakes up and reports a failure: ignored.
    jobs::finish(lib, &dead, Err(FolioError::Internal("late".into()))).unwrap();
    assert_eq!(job_state(lib, dead.id), ("done".into(), 2, None));

    // A job whose worker keeps dying fails instead of looping forever.
    enqueue(lib, JobStage::Thumbnail, &rev, 1, "");
    for _ in 0..MAX_ATTEMPTS {
        let job = jobs::claim(lib).unwrap().unwrap();
        sql(lib, "UPDATE job SET lease_expires_at = 1 WHERE state = 'running'");
        assert_eq!(jobs::reclaim_expired(lib).unwrap(), 1);
        if job.attempt == MAX_ATTEMPTS {
            assert_eq!(job_state(lib, job.id), ("failed".into(), MAX_ATTEMPTS, Some("internal".into())));
        }
    }
    assert!(jobs::claim(lib).unwrap().is_none());
}

#[test]
fn transient_failures_retry_with_backoff_up_to_the_bound() {
    let t = TempLibrary::new();
    let lib = t.lib();
    let (_, rev) = seed_document(lib);
    enqueue(lib, JobStage::Extract, &rev, 0, "");

    let before = now_ms();
    let ran = drain(lib, |_| Err(FolioError::Io("disk hiccup".into())));
    assert_eq!(ran.len(), 1, "a job in backoff must not run again immediately");
    let (id, not_before): (i64, i64) =
        lib.read(|c| Ok(c.query_row("SELECT id, not_before FROM job", [], |r| Ok((r.get(0)?, r.get(1)?)))?)).unwrap();
    assert_eq!(job_state(lib, id), ("queued".into(), 1, Some("io".into())));
    assert!(not_before >= before + jobs::BACKOFF_MS);

    for attempt in 2..=MAX_ATTEMPTS {
        sql(lib, "UPDATE job SET not_before = 0");
        let ran = drain(lib, |_| Err(FolioError::Io("disk hiccup".into())));
        assert_eq!(ran[0].attempt, attempt);
    }
    assert_eq!(job_state(lib, id), ("failed".into(), MAX_ATTEMPTS, Some("io".into())));
    sql(lib, "UPDATE job SET not_before = 0");
    assert!(drain(lib, |_| Ok(())).is_empty(), "a failed job ran again");

    // Persistent errors fail at once.
    enqueue(lib, JobStage::Ocr, &rev, 1, "");
    let ran = drain(lib, |_| Err(FolioError::NeedsPassword("locked".into())));
    assert_eq!(job_state(lib, ran[0].id), ("failed".into(), 1, Some("needsPassword".into())));
}

#[test]
fn one_failing_job_does_not_stop_the_others() {
    let t = TempLibrary::new();
    let lib = t.lib();
    let (_, rev) = seed_document(lib);
    enqueue(lib, JobStage::Thumbnail, &rev, 1, "");
    enqueue(lib, JobStage::Extract, &rev, 0, "");

    let ran = drain(lib, |job| match job.stage {
        JobStage::Thumbnail => panic!("renderer crashed"),
        _ => Ok(()),
    });
    assert_eq!(ran.len(), 2);
    assert_eq!(job_state(lib, ran[0].id), ("failed".into(), 1, Some("internal".into())));
    assert_eq!(job_state(lib, ran[1].id), ("done".into(), 1, None));
    let message: String =
        lib.read(|c| Ok(c.query_row("SELECT error_message FROM job WHERE id = ?1", [ran[0].id], |r| r.get(0))?)).unwrap();
    assert_eq!(message, "renderer crashed");
}

#[test]
fn jobs_run_in_plan_priority_order_with_the_visible_page_first() {
    let t = TempLibrary::new();
    let lib = t.lib();
    let (_, rev) = seed_document(lib);
    let (_, opened) = seed_document(lib);
    enqueue(lib, JobStage::Suggest, &rev, 0, "");
    enqueue(lib, JobStage::Ocr, &rev, 2, "");
    enqueue(lib, JobStage::Thumbnail, &rev, 3, "");
    enqueue(lib, JobStage::Extract, &rev, 0, "");
    enqueue(lib, JobStage::Thumbnail, &rev, 1, "");
    enqueue(lib, JobStage::Ocr, &opened, 1, "");
    enqueue(lib, JobStage::Ocr, &opened, 2, "");

    // The user opens page 2 of the other document.
    assert_eq!(jobs::prioritize(lib, &opened, 2).unwrap(), 1);
    let order: Vec<(String, JobStage, u32)> = drain(lib, |_| Ok(()))
        .into_iter()
        .map(|j| (if j.revision_id.as_deref() == Some(&opened) { "opened" } else { "other" }.into(), j.stage, j.ordinal))
        .collect();
    let expect = [
        ("opened", JobStage::Ocr, 2),
        ("other", JobStage::Thumbnail, 1),
        ("other", JobStage::Extract, 0),
        ("other", JobStage::Ocr, 2),
        ("opened", JobStage::Ocr, 1),
        ("other", JobStage::Thumbnail, 3),
        ("other", JobStage::Suggest, 0),
    ];
    let expect: Vec<(String, JobStage, u32)> = expect.into_iter().map(|(d, s, o)| (d.into(), s, o)).collect();
    assert_eq!(order, expect);
}

#[test]
fn trashing_or_replacing_a_document_cancels_its_work() {
    let t = TempLibrary::new();
    let lib = t.lib();
    let (doc, rev) = seed_document(lib);
    enqueue(lib, JobStage::Extract, &rev, 0, "");
    enqueue(lib, JobStage::Thumbnail, &rev, 1, "");
    let running = jobs::claim(lib).unwrap().unwrap();

    lib.write(|c| Ok(c.execute("UPDATE document SET trashed_at = ?1 WHERE id = ?2", params![now_ms(), doc])?)).unwrap();
    assert_eq!(count(lib, "SELECT count(*) FROM job WHERE state = 'cancelled'"), 2);
    assert!(jobs::claim(lib).unwrap().is_none());
    jobs::finish(lib, &running, Ok(())).unwrap();
    assert_eq!(job_state(lib, running.id).0, "cancelled", "a cancelled job was completed");

    // Restore resumes the work.
    sql(lib, "UPDATE document SET trashed_at = NULL");
    assert_eq!(count(lib, "SELECT count(*) FROM job WHERE state = 'queued' AND attempt = 0"), 2);

    // A new current revision cancels the old revision's work.
    let rev2 = new_id("r");
    lib.write(|c| {
        let blob: String = c.query_row("SELECT blob_id FROM revision WHERE id = ?1", [&rev], |r| r.get(0))?;
        add_revision(c, lib, &doc, &rev2, &blob)?;
        c.execute("UPDATE document SET current_revision_id = ?1 WHERE id = ?2", params![rev2, doc])?;
        jobs::enqueue(c, JobStage::Extract, &rev2, 0, "")
    })
    .unwrap();
    assert_eq!(count(lib, "SELECT count(*) FROM job WHERE state = 'cancelled'"), 2);
    let ran = drain(lib, |_| Ok(()));
    assert_eq!(ran.len(), 1);
    assert_eq!(ran[0].revision_id.as_deref(), Some(rev2.as_str()));
}

#[test]
fn progress_counts_the_current_wave_and_reports_completion() {
    let t = TempLibrary::new();
    let lib = t.lib();
    let events = Arc::new(Mutex::new(Vec::new()));
    let sink = events.clone();
    lib.set_event_sink(move |e| {
        if let FolioEvent::JobProgress(p) = e {
            sink.lock().unwrap().push(p.clone());
        }
    });
    let idle = jobs::progress(lib, None).unwrap();
    assert_eq!((idle.done, idle.total, idle.failed), (0, 0, 0));

    let (_, rev) = seed_document(lib);
    lib.write(|c| {
        c.execute(
            "INSERT INTO import_batch (id, library_id, idempotency_key, keep_subfolders, on_duplicate, created_at)
             VALUES ('ib_1', ?1, 'k', 0, 'skip', 0)",
            [lib.id()],
        )?;
        Ok(c.execute("UPDATE revision SET import_batch_id = 'ib_1'", [])?)
    })
    .unwrap();
    for page in 1..=3 {
        enqueue(lib, JobStage::Ocr, &rev, page, "");
    }
    let p = jobs::progress(lib, None).unwrap();
    assert_eq!((p.stage, p.done, p.total), (JobStage::Ocr, 0, 3));

    drain(lib, |job| if job.ordinal == 2 { Err(FolioError::Unsupported("bad page".into())) } else { Ok(()) });
    let events = events.lock().unwrap();
    let last = events.last().expect("progress emitted");
    assert_eq!(last.batch_id.as_deref(), Some("ib_1"), "jobs inherit the revision's import batch");
    assert_eq!((last.done, last.failed, last.total), (2, 1, 3));
    assert!(events.len() <= 3);
    let batch = jobs::progress(lib, Some("ib_1")).unwrap();
    assert_eq!((batch.done, batch.failed, batch.total), (2, 1, 3));
    assert_eq!(jobs::progress(lib, None).unwrap().total, 0, "idle");
}
