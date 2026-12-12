//! Jobs (track A): durable background work keyed by revision, stage, page and engine
//! version, with leases, bounded retries and coalesced `JobProgress` events. Dispatches to
//! `extract` and `search`; a failed job never removes the original or verified text.
//!
//! Lifecycle: `queued` -> `claim` (lease, attempt + 1) -> handler -> `finish`: `done`, or
//! `queued` again after a backoff for transient errors, or `failed` once persistent or out
//! of attempts. Trashing or replacing a document cancels its jobs (triggers in
//! `002_store.sql`); `finish` is fenced by state and attempt, so a late or cancelled worker
//! cannot overwrite a newer outcome.

use std::panic::{AssertUnwindSafe, catch_unwind};
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use rusqlite::{Connection, OptionalExtension};

use crate::contract::{FolioEvent, JobFailure, JobProgress, JobStage, RetryFailedRequest, ScaleBucket};
use crate::db::{Library, enum_from_sql, enum_to_sql, now_ms};
use crate::error::FolioError;
use crate::{extract, search, suggest};

/// Attempts before a job that keeps failing transiently (or keeps killing its worker) fails.
pub const MAX_ATTEMPTS: u32 = 3;
/// How long a claim lasts before `reclaim_expired` hands the job to another worker.
pub const LEASE_MS: i64 = 5 * 60 * 1000;
/// First retry delay; each later retry waits four times longer.
pub const BACKOFF_MS: i64 = 2_000;
/// Added to the priority of jobs for the page the user is looking at.
pub const VISIBLE_BOOST: i64 = 100;
const PROGRESS_INTERVAL: Duration = Duration::from_millis(250);

/// A claimed job, as handed to a handler.
#[derive(Debug, Clone, PartialEq)]
pub struct Job {
    pub id: i64,
    pub stage: JobStage,
    pub revision_id: Option<String>,
    pub ordinal: u32,
    pub engine_version: String,
    /// 1 on the first run; `finish` only applies to the attempt that is current.
    pub attempt: u32,
    pub batch_id: Option<String>,
}

/// Plan §08 order: visible page (`prioritize`), first covers, text extraction, OCR, then
/// suggestions. Ties run oldest first.
fn base_priority(stage: &JobStage, ordinal: u32) -> i64 {
    match stage {
        JobStage::Thumbnail if ordinal <= 1 => 50,
        JobStage::Extract => 40,
        JobStage::Index => 35,
        JobStage::Ocr => 30,
        JobStage::Thumbnail => 20,
        JobStage::Suggest => 10,
        JobStage::Import => 0,
    }
}

/// Queues work unless the same key is already queued, running or done; a failed or
/// cancelled job with that key is queued again from attempt 0. Call inside the transaction
/// that creates the revision. `ordinal` is the page, 0 for the whole revision. The job
/// inherits the revision's library and import batch.
pub fn enqueue(
    tx: &Connection,
    stage: JobStage,
    revision_id: &str,
    ordinal: u32,
    engine_version: &str,
) -> Result<(), FolioError> {
    let now = now_ms();
    let inserted = tx.execute(
        "INSERT INTO job (library_id, stage, revision_id, ordinal, engine_version, batch_id, priority, created_at, updated_at)
         SELECT library_id, ?2, id, ?3, ?4, import_batch_id, ?5, ?6, ?6 FROM revision WHERE id = ?1
         ON CONFLICT (revision_id, stage, ordinal, engine_version) DO UPDATE SET
           state = 'queued', attempt = 0, not_before = 0, lease_expires_at = NULL,
           error_class = NULL, error_message = NULL, updated_at = excluded.updated_at
         WHERE job.state IN ('failed', 'cancelled')",
        (revision_id, enum_to_sql(&stage)?, ordinal, engine_version, base_priority(&stage, ordinal), now),
    )?;
    if inserted == 0 {
        tx.query_row("SELECT 1 FROM revision WHERE id = ?1", [revision_id], |_| Ok(()))
            .optional()?
            .ok_or_else(|| FolioError::NotFound(format!("revision {revision_id}")))?;
    }
    Ok(())
}

/// Moves queued work for the page the user opened (and whole-revision work) ahead of
/// everything else. Returns how many jobs moved.
pub fn prioritize(lib: &Library, revision_id: &str, page: u32) -> Result<u32, FolioError> {
    lib.write(|tx| {
        Ok(tx.execute(
            "UPDATE job SET priority = priority + ?3
             WHERE revision_id = ?1 AND state = 'queued' AND ordinal IN (0, ?2) AND priority < ?3",
            (revision_id, page, VISIBLE_BOOST),
        )? as u32)
    })
}

/// Claims and runs the highest-priority queued job, records the outcome and emits
/// progress. Returns `false` when there is nothing to do. The host calls it from a worker
/// thread.
pub fn run_next(lib: &Library) -> Result<bool, FolioError> {
    run_next_with(lib, dispatch)
}

/// `run_next` with an explicit handler (tests, alternative workers). A handler panic is
/// recorded as a persistent failure of that job only.
pub fn run_next_with(
    lib: &Library,
    handler: impl FnOnce(&Library, &Job) -> Result<(), FolioError>,
) -> Result<bool, FolioError> {
    let Some(job) = claim(lib)? else { return Ok(false) };
    let outcome = catch_unwind(AssertUnwindSafe(|| handler(lib, &job))).unwrap_or_else(|panic| {
        let msg = panic
            .downcast_ref::<&str>()
            .map(|s| s.to_string())
            .or_else(|| panic.downcast_ref::<String>().cloned())
            .unwrap_or_else(|| "handler panicked".into());
        Err(FolioError::Internal(msg))
    });
    finish(lib, &job, outcome)?;
    Ok(true)
}

static PAUSED: AtomicBool = AtomicBool::new(false);

/// `setProcessingPaused`: while paused, `claim` hands out nothing; running jobs finish.
// ponytail: process-wide and not persisted, fine for one library per process; store it with
// the library if pausing must survive a restart.
pub fn set_paused(paused: bool) {
    PAUSED.store(paused, Ordering::SeqCst);
}

pub fn is_paused() -> bool {
    PAUSED.load(Ordering::SeqCst)
}

/// `listFailures`: failed jobs of documents not in the trash, newest first. Extraction's
/// flag rows are recovery states shown on the document, not failures, and are left out.
pub fn list_failures(lib: &Library) -> Result<Vec<JobFailure>, FolioError> {
    lib.read(|c| {
        let mut q = c.prepare(
            "SELECT d.id, d.title, j.stage, j.ordinal, coalesce(j.error_class, 'internal'), coalesce(j.error_message, ''), j.attempt
             FROM job j JOIN document d ON d.current_revision_id = j.revision_id
             WHERE j.state = 'failed' AND j.engine_version <> ?1 AND d.trashed_at IS NULL
             ORDER BY j.updated_at DESC, j.id DESC",
        )?;
        let rows = q.query_map([extract::FLAG_ENGINE], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get::<_, String>(2)?, r.get::<_, u32>(3)?, r.get(4)?, r.get(5)?, r.get(6)?))
        })?;
        rows.map(|row| {
            let (document_id, title, stage, ordinal, error_class, message, attempts) = row?;
            let page = (ordinal > 0).then_some(ordinal);
            Ok(JobFailure { document_id, title, stage: enum_from_sql(&stage)?, page, error_class, message, attempts })
        })
        .collect()
    })
}

/// `retryFailed`: queues failed work again from attempt 0, for the listed documents or all,
/// including re-running extraction for documents showing a recovery flag (e.g. after
/// the OCR models were installed). Returns how many jobs were queued.
#[allow(unused_variables)] // stub
pub fn retry_failed(lib: &Library, req: RetryFailedRequest) -> Result<u32, FolioError> {
    todo!("track G")
}

/// Leases the highest-priority claimable job to the caller. `None` while paused.
pub fn claim(lib: &Library) -> Result<Option<Job>, FolioError> {
    if is_paused() {
        return Ok(None);
    }
    let now = now_ms();
    let row = lib.write(|tx| {
        Ok(tx
            .query_row(
                "UPDATE job SET state = 'running', attempt = attempt + 1, lease_expires_at = ?1 + ?2, updated_at = ?1
                 WHERE id = (SELECT id FROM job WHERE state = 'queued' AND not_before <= ?1
                             ORDER BY priority DESC, id LIMIT 1)
                 RETURNING id, stage, revision_id, ordinal, engine_version, attempt, batch_id",
                (now, LEASE_MS),
                |r| {
                    Ok((
                        r.get(0)?,
                        r.get::<_, String>(1)?,
                        r.get(2)?,
                        r.get(3)?,
                        r.get(4)?,
                        r.get(5)?,
                        r.get(6)?,
                    ))
                },
            )
            .optional()?)
    })?;
    row.map(|(id, stage, revision_id, ordinal, engine_version, attempt, batch_id)| {
        Ok(Job { id, stage: enum_from_sql(&stage)?, revision_id, ordinal, engine_version, attempt, batch_id })
    })
    .transpose()
}

/// Records a claimed job's outcome, unless the job was cancelled or reclaimed meanwhile.
pub fn finish(lib: &Library, job: &Job, outcome: Result<(), FolioError>) -> Result<(), FolioError> {
    let now = now_ms();
    lib.write(|tx| {
        let fence = "WHERE id = ?1 AND state = 'running' AND attempt = ?2";
        match &outcome {
            Ok(()) => tx.execute(
                &format!(
                    "UPDATE job SET state = 'done', lease_expires_at = NULL, error_class = NULL,
                            error_message = NULL, updated_at = ?3 {fence}"
                ),
                (job.id, job.attempt, now),
            )?,
            Err(e) => {
                let retry = is_transient(e) && job.attempt < MAX_ATTEMPTS;
                let not_before = now + BACKOFF_MS * 4i64.pow(job.attempt.saturating_sub(1));
                tx.execute(
                    &format!(
                        "UPDATE job SET state = ?3, not_before = ?4, lease_expires_at = NULL,
                                error_class = ?5, error_message = ?6, updated_at = ?7 {fence}"
                    ),
                    (
                        job.id,
                        job.attempt,
                        if retry { "queued" } else { "failed" },
                        if retry { not_before } else { 0 },
                        e.class(),
                        e.message(),
                        now,
                    ),
                )?
            }
        };
        Ok(())
    })?;
    let p = progress(lib, job.batch_id.as_deref())?;
    let finished = p.done + p.failed >= p.total;
    emit_progress(lib, p, finished);
    Ok(())
}

/// Worth another attempt: the cause may go away (I/O hiccup, busy database, full disk).
fn is_transient(e: &FolioError) -> bool {
    matches!(e, FolioError::Io(_) | FolioError::Database(_) | FolioError::OutOfSpace(_) | FolioError::Conflict(_))
}

/// Requeues running jobs whose lease expired (the worker died). A job whose worker died
/// `MAX_ATTEMPTS` times fails instead. Returns how many jobs were requeued or failed.
pub fn reclaim_expired(lib: &Library) -> Result<u32, FolioError> {
    let now = now_ms();
    lib.write(|tx| {
        Ok(tx.execute(
            "UPDATE job SET
               state = CASE WHEN attempt >= ?2 THEN 'failed' ELSE 'queued' END,
               error_class = CASE WHEN attempt >= ?2 THEN 'internal' ELSE error_class END,
               error_message = CASE WHEN attempt >= ?2 THEN 'worker stopped responding' ELSE error_message END,
               lease_expires_at = NULL, updated_at = ?1
             WHERE state = 'running' AND lease_expires_at < ?1",
            (now, MAX_ATTEMPTS),
        )? as u32)
    })
}

/// Progress for one import batch, or for all outstanding work. Without a batch, the counts
/// cover every job created since the oldest one still outstanding (zeros when idle).
/// Cancelled jobs are left out. `stage` is the stage being worked on.
pub fn progress(lib: &Library, batch_id: Option<&str>) -> Result<JobProgress, FolioError> {
    lib.read(|c| {
        let scope = "state <> 'cancelled' AND (batch_id = ?1 OR (?1 IS NULL AND created_at >=
                       (SELECT min(created_at) FROM job WHERE state IN ('queued', 'running'))))";
        let (total, done, failed) = c.query_row(
            &format!(
                "SELECT count(*), count(*) FILTER (WHERE state = 'done'), count(*) FILTER (WHERE state = 'failed')
                 FROM job WHERE {scope}"
            ),
            [batch_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )?;
        let stage: Option<String> = c
            .query_row(
                &format!(
                    "SELECT stage FROM job WHERE {scope}
                     ORDER BY state IN ('queued', 'running') DESC, priority DESC, updated_at DESC LIMIT 1"
                ),
                [batch_id],
                |r| r.get(0),
            )
            .optional()?;
        let stage = stage.map_or(Ok(JobStage::Import), |s| enum_from_sql(&s))?;
        Ok(JobProgress { batch_id: batch_id.map(str::to_owned), stage, done, total, failed })
    })
}

static LAST_PROGRESS: Mutex<Option<Instant>> = Mutex::new(None);

/// Emits `JobProgress` at most every 250 ms, and always when `force` (work finished).
// ponytail: one process-wide throttle shared by all libraries and batches; key it by batch
// if two batches progress at once and one starves the other's updates.
pub fn emit_progress(lib: &Library, progress: JobProgress, force: bool) {
    {
        let mut last = LAST_PROGRESS.lock().unwrap_or_else(|e| e.into_inner());
        if !force && last.is_some_and(|t| t.elapsed() < PROGRESS_INTERVAL) {
            return;
        }
        *last = Some(Instant::now());
    }
    lib.emit(FolioEvent::JobProgress(progress));
}

/// Production handlers, one per stage.
fn dispatch(lib: &Library, job: &Job) -> Result<(), FolioError> {
    let revision = job.revision_id.as_deref().ok_or_else(|| FolioError::Invalid("job without a revision".into()))?;
    match job.stage {
        // ponytail: extract_revision OCRs pages without usable text itself; dispatch OCR
        // per page once track B exposes a page-level entry point.
        JobStage::Extract | JobStage::Ocr => extract::extract_revision(lib, revision),
        JobStage::Thumbnail => {
            extract::render_page(lib, revision, job.ordinal.max(1), ScaleBucket::Thumb).map(drop)
        }
        JobStage::Index => lib.write(|tx| {
            let doc: String = tx.query_row("SELECT document_id FROM revision WHERE id = ?1", [revision], |r| r.get(0))?;
            search::index_metadata(tx, &[doc])
        }),
        JobStage::Suggest => {
            let doc: String =
                lib.read(|c| Ok(c.query_row("SELECT document_id FROM revision WHERE id = ?1", [revision], |r| r.get(0))?))?;
            suggest::generate(lib, &doc)
        }
        JobStage::Import => Err(FolioError::Unsupported("no handler for import jobs".into())),
    }
}
