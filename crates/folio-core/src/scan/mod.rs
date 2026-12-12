//! Scan assembly (track M): picked images become one multi-page document.
#![allow(unused_variables)] // Wave 2 stubs; remove once implemented.

use crate::contract::{ImportBatchReceipt, ImportScanRequest};
use crate::db::Library;
use crate::error::FolioError;

/// `importScan`: one Inbox document whose pages are the images in `req.paths`, in order,
/// with `capture_source = 'scan'`. Idempotent per `idempotency_key`, like `import_batch`.
pub fn import_scan(lib: &Library, req: ImportScanRequest) -> Result<ImportBatchReceipt, FolioError> {
    todo!("track M")
}
