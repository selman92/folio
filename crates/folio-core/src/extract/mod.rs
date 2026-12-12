//! Extraction (track B): page count and sizes, native text with positions, OCR only where
//! usable text is missing, and page rendering. Parsing runs in isolated worker processes;
//! their output is validated here before it is written.
#![allow(unused_variables)] // Wave 0 stubs; remove once implemented.

use crate::contract::{GetPageRequest, PageView, ScaleBucket};
use crate::db::Library;
use crate::error::FolioError;

/// Job handler: writes `page` and `text_span` rows and `revision.page_count`.
/// `page_fts` follows through triggers. Keeps rows from `text_correction`.
pub fn extract_revision(lib: &Library, revision_id: &str) -> Result<(), FolioError> {
    todo!()
}

/// Page size, text boxes and highlight rectangles for `req.highlight`. `image_url` is
/// filled by the host, which serves `render_page` output.
pub fn get_page(lib: &Library, req: GetPageRequest) -> Result<PageView, FolioError> {
    todo!()
}

/// PNG bytes of one page at a scale bucket, cached as an `artifact`.
pub fn render_page(lib: &Library, revision_id: &str, page: u32, scale: ScaleBucket) -> Result<Vec<u8>, FolioError> {
    todo!()
}
