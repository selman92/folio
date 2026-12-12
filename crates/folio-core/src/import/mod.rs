//! Import (track A): inspect selected paths, stream bytes into the library while hashing,
//! resolve exact duplicates, and commit document, revision, import source and queued jobs
//! in one transaction. Publishes documents before extraction finishes.
#![allow(unused_variables)] // Wave 0 stubs; remove once implemented.

use crate::contract::{ImportBatchReceipt, ImportBatchRequest, ImportPreview, ImportPreviewRequest};
use crate::db::Library;
use crate::error::FolioError;

/// Counts candidates, skipped items, duplicates and required space. Changes nothing.
pub fn preview(lib: &Library, req: ImportPreviewRequest) -> Result<ImportPreview, FolioError> {
    todo!()
}

/// Imports `req.paths` into the Inbox. Idempotent per `idempotency_key`.
pub fn import_batch(lib: &Library, req: ImportBatchRequest) -> Result<ImportBatchReceipt, FolioError> {
    todo!()
}
