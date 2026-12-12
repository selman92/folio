//! Jobs (track A): durable background work keyed by revision, stage, page and engine
//! version, with leases, bounded retries and coalesced `JobProgress` events. Dispatches to
//! `extract` and `search`; a failed job never removes the original or verified text.
#![allow(unused_variables)] // Wave 0 stubs; remove once implemented.

use rusqlite::Connection;

use crate::contract::{JobProgress, JobStage};
use crate::db::Library;
use crate::error::FolioError;

/// Queues work unless the same key is already queued; call inside the transaction that
/// creates the revision. `ordinal` is the page, 0 for the whole revision.
pub fn enqueue(
    tx: &Connection,
    stage: JobStage,
    revision_id: &str,
    ordinal: u32,
    engine_version: &str,
) -> Result<(), FolioError> {
    todo!()
}

/// Claims and runs the highest-priority queued job, records the outcome and emits
/// progress. Returns `false` when there is nothing to do. The host calls it from a worker
/// thread.
pub fn run_next(lib: &Library) -> Result<bool, FolioError> {
    todo!()
}

/// Requeues running jobs whose lease expired (the worker died). Returns how many.
pub fn reclaim_expired(lib: &Library) -> Result<u32, FolioError> {
    todo!()
}

/// Progress for one import batch, or for all outstanding work.
pub fn progress(lib: &Library, batch_id: Option<&str>) -> Result<JobProgress, FolioError> {
    todo!()
}
