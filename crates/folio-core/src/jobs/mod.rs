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

use crate::contract::{
    AiProvider, DocumentStageEvent, DocumentStageState, FolioEvent, JobFailure, JobProgress, JobStage,
    RetryFailedRequest, ScaleBucket,
};
use crate::db::{Library, enum_from_sql, enum_to_sql, now_ms};
use crate::error::FolioError;
use crate::{extract, search, settings, suggest};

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

/// Re-queues a manual `Suggest` request even if an earlier job for the same revision and
/// settings finished (`done`), boosting its priority above background queue items.
pub(crate) fn requeue_suggest(tx: &Connection, revision_id: &str, engine_version: &str) -> Result<(), FolioError> {
    let now = now_ms();
    let priority = base_priority(&JobStage::Suggest, 0) + VISIBLE_BOOST;
    let inserted = tx.execute(
        "INSERT INTO job (library_id, stage, revision_id, ordinal, engine_version, batch_id, priority, created_at, updated_at)
         SELECT library_id, ?2, id, 0, ?3, import_batch_id, ?4, ?5, ?5 FROM revision WHERE id = ?1
         ON CONFLICT (revision_id, stage, ordinal, engine_version) DO UPDATE SET
           state = 'queued', attempt = 0, not_before = 0, lease_expires_at = NULL,
           error_class = NULL, error_message = NULL, priority = excluded.priority, updated_at = excluded.updated_at
         WHERE job.state IN ('failed', 'cancelled', 'done')",
        (revision_id, enum_to_sql(&JobStage::Suggest)?, engine_version, priority, now),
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
///
/// After the job's outcome is recorded, announces its document with `DocumentsChanged` so
/// flags, page count, thumbnail and suggestion refresh, and the library status when the job
/// failed or the queue ran dry, so the failure count stays current.
// ponytail: one event per finished job; coalesce per document if a bulk import's refetches
// ever cost the UI frames.
pub fn run_next(lib: &Library) -> Result<bool, FolioError> {
    let mut claimed: Option<(i64, Option<String>, JobStage, Option<String>, Instant)> = None;
    let mut stage_detail: Option<String> = None;
    let ran = run_next_with(lib, |lib, job| {
        let doc_id: Option<String> = job.revision_id.as_deref().and_then(|rev| {
            lib.read(|c| Ok(c.query_row("SELECT document_id FROM revision WHERE id = ?1", [rev], |r| r.get(0)).optional()?))
                .ok()
                .flatten()
        });
        let remaining_before: u32 = job.revision_id.as_deref().and_then(|rev| {
            lib.read(|c| {
                c.query_row("SELECT count(*) FROM job WHERE revision_id = ?1 AND state IN ('queued', 'running')", [rev], |r| r.get(0))
                    .map_err(FolioError::from)
            })
            .ok()
        }).unwrap_or(1);
        if let Some(ref doc) = doc_id {
            lib.emit(FolioEvent::DocumentStage(DocumentStageEvent {
                document_id: doc.clone(),
                stage: job.stage.clone(),
                state: DocumentStageState::Started,
                detail: None,
                elapsed_ms: None,
                remaining_jobs: remaining_before,
            }));
        }
        claimed = Some((job.id, job.revision_id.clone(), job.stage.clone(), doc_id, Instant::now()));
        stage_detail = dispatch(lib, job)?;
        Ok(())
    })?;
    let Some((job_id, revision, stage, doc_id, started)) = claimed else { return Ok(ran) };
    let elapsed_ms = started.elapsed().as_millis() as u64;
    let (doc, seq, status_changed, job_state, error_msg, remaining_jobs, extract_detail): (
        Option<String>,
        i64,
        bool,
        Option<String>,
        Option<String>,
        u32,
        Option<String>,
    ) = lib.read(|c| {
        let doc = match doc_id {
            Some(id) => Some(id),
            None => c.query_row("SELECT document_id FROM revision WHERE id = ?1", [&revision], |r| r.get(0)).optional()?,
        };
        let seq = c.query_row("SELECT coalesce(max(seq), 0) FROM change", [], |r| r.get(0))?;
        let (job_state, error_msg): (Option<String>, Option<String>) = c
            .query_row("SELECT state, error_message FROM job WHERE id = ?1", [job_id], |r| Ok((r.get(0)?, r.get(1)?)))
            .optional()?
            .unwrap_or((None, None));
        let changed = job_state.as_deref() == Some("failed")
            || c.query_row("SELECT NOT EXISTS (SELECT 1 FROM job WHERE state IN ('queued', 'running'))", [], |r| r.get(0))?;
        let remaining: u32 = match revision.as_deref() {
            Some(rev) => c.query_row(
                "SELECT count(*) FROM job WHERE revision_id = ?1 AND state IN ('queued', 'running')",
                [rev],
                |r| r.get(0),
            )?,
            None => 0,
        };
        let detail = if job_state.as_deref() == Some("done")
            && matches!(stage, JobStage::Extract | JobStage::Ocr)
            && let Some(rev) = revision.as_deref()
        {
            let (pages, has_text, ocr_pages): (u32, bool, u32) = c.query_row(
                "SELECT coalesce((SELECT page_count FROM revision WHERE id = ?1), count(*)),
                        coalesce(sum(length(text)), 0) > 0,
                        count(*) FILTER (WHERE text_origin IN ('ocr', 'mixed'))
                 FROM page WHERE revision_id = ?1",
                [rev],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )?;
            Some(format_extract_detail(pages, has_text, ocr_pages))
        } else {
            None
        };
        Ok((doc, seq, changed, job_state, error_msg, remaining, detail))
    })?;
    if let Some(doc) = doc {
        if let Some((state, detail)) = match job_state.as_deref() {
            Some("done") => Some((DocumentStageState::Done, stage_detail.or(extract_detail))),
            Some("failed") => Some((DocumentStageState::Failed, error_msg)),
            _ => None,
        } {
            lib.emit(FolioEvent::DocumentStage(DocumentStageEvent {
                document_id: doc.clone(),
                stage,
                state,
                detail,
                elapsed_ms: Some(elapsed_ms),
                remaining_jobs,
            }));
        }
        lib.emit(FolioEvent::DocumentsChanged { seq: seq as u64, document_ids: vec![doc] });
    }
    if status_changed {
        lib.emit(FolioEvent::LibraryStatus(crate::store::library_status(lib)?));
    }
    Ok(ran)
}

fn format_extract_detail(pages: u32, has_text: bool, ocr_pages: u32) -> String {
    let mut parts = Vec::new();
    if pages > 0 {
        parts.push(if pages == 1 { "1 page".into() } else { format!("{pages} pages") });
    }
    if ocr_pages > 0 {
        parts.push("OCR".into());
    } else if !has_text {
        parts.push("No selectable text".into());
    }
    if parts.is_empty() { "No selectable text".into() } else { parts.join(" · ") }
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
pub fn retry_failed(lib: &Library, req: RetryFailedRequest) -> Result<u32, FolioError> {
    let ids = req.document_ids.map(|ids| serde_json::to_string(&ids)).transpose()?;
    let now = now_ms();
    let queued = lib.write(|tx| {
        let revisions = "SELECT current_revision_id FROM document WHERE library_id = ?1 AND trashed_at IS NULL
                           AND (?2 IS NULL OR id IN (SELECT value FROM json_each(?2)))";
        let mut queued = tx.execute(
            &format!(
                "UPDATE job SET state = 'queued', attempt = 0, not_before = 0, lease_expires_at = NULL,
                        error_class = NULL, error_message = NULL, updated_at = ?3
                 WHERE state = 'failed' AND engine_version <> ?4 AND revision_id IN ({revisions})"
            ),
            (lib.id(), &ids, now, extract::FLAG_ENGINE),
        )? as u32;
        // Recovery flags: extraction itself succeeded, so run it again (done or not).
        let flagged: Vec<String> = tx
            .prepare(&format!(
                "SELECT DISTINCT revision_id FROM job WHERE engine_version = ?3 AND revision_id IN ({revisions})"
            ))?
            .query_map((lib.id(), &ids, extract::FLAG_ENGINE), |r| r.get(0))?
            .collect::<Result<_, _>>()?;
        for rev in flagged {
            let busy: bool = tx.query_row(
                "SELECT EXISTS (SELECT 1 FROM job WHERE revision_id = ?1 AND stage = 'extract' AND ordinal = 0
                                  AND engine_version = ?2 AND state IN ('queued', 'running'))",
                (&rev, extract::ENGINE_VERSION),
                |r| r.get(0),
            )?;
            if busy {
                continue;
            }
            enqueue(tx, JobStage::Extract, &rev, 0, extract::ENGINE_VERSION)?;
            tx.execute(
                "UPDATE job SET state = 'queued', attempt = 0, not_before = 0, updated_at = ?3
                 WHERE revision_id = ?1 AND stage = 'extract' AND ordinal = 0 AND engine_version = ?2 AND state = 'done'",
                (&rev, extract::ENGINE_VERSION, now),
            )?;
            queued += 1;
        }
        Ok(queued)
    })?;
    if queued > 0 {
        emit_progress(lib, progress(lib, None)?, true);
    }
    Ok(queued)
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

/// Production handlers, one per stage. Returns optional user-facing stage detail on success.
fn dispatch(lib: &Library, job: &Job) -> Result<Option<String>, FolioError> {
    let revision = job.revision_id.as_deref().ok_or_else(|| FolioError::Invalid("job without a revision".into()))?;
    match job.stage {
        // ponytail: extract_revision OCRs pages without usable text itself; dispatch OCR
        // per page once track B exposes a page-level entry point.
        JobStage::Extract | JobStage::Ocr => {
            extract::extract_revision(lib, revision)?;
            // If the extracted text looks like a receipt (e.g. pasted screenshot or e-Arşiv PDF),
            // auto-parse and cache its structured items without blocking extraction on errors.
            let _ = crate::scan::auto_parse_document_receipt(lib, revision);
            // Suggestions follow once the text is in (plan §05 "Make it useful").
            if settings::get(lib)?.ai.provider != AiProvider::Off {
                lib.write(|tx| enqueue(tx, JobStage::Suggest, revision, 0, extract::ENGINE_VERSION))?;
            }
            Ok(None)
        }
        // A locked or unreadable file gets no cover; extraction shows why as a document flag,
        // so this is not a failed job (which would also pin `NeedsPassword` after an unlock).
        JobStage::Thumbnail => match extract::render_page(lib, revision, 1, ScaleBucket::Thumb) {
            Ok(_) | Err(FolioError::NeedsPassword(_) | FolioError::Unsupported(_)) => Ok(None),
            Err(e) => Err(e),
        },
        JobStage::Index => {
            lib.write(|tx| {
                let doc: String = tx.query_row("SELECT document_id FROM revision WHERE id = ?1", [revision], |r| r.get(0))?;
                search::index_metadata(tx, &[doc])
            })?;
            Ok(None)
        }
        JobStage::Suggest => {
            let doc: String =
                lib.read(|c| Ok(c.query_row("SELECT document_id FROM revision WHERE id = ?1", [revision], |r| r.get(0))?))?;
            suggest::generate_with_detail(lib, &doc)
        }
        JobStage::Import => Err(FolioError::Unsupported("no handler for import jobs".into())),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formats_extract_telemetry_concisely() {
        assert_eq!(format_extract_detail(1, true, 0), "1 page");
        assert_eq!(format_extract_detail(3, true, 2), "3 pages · OCR");
        assert_eq!(format_extract_detail(2, false, 0), "2 pages · No selectable text");
        assert_eq!(format_extract_detail(0, false, 0), "No selectable text");
    }
}
