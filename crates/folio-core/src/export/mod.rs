//! Portable export (track H): originals with safe names, optional manifest and CSV, never
//! overwriting an existing file.
#![allow(unused_variables)] // Wave 2 stubs; remove once implemented.

use crate::contract::{ExportReceipt, ExportRequest};
use crate::db::Library;
use crate::error::FolioError;

/// `exportDocuments`: copies originals into `destination_dir`, resolving name conflicts by
/// `on_conflict`; with `include_manifest`, also a versioned JSON manifest and a CSV.
pub fn export_documents(lib: &Library, req: ExportRequest) -> Result<ExportReceipt, FolioError> {
    todo!("track H")
}
