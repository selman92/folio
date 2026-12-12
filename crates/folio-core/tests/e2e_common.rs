//! Shared setup for the end-to-end tests (`mod e2e_common;`): real import, the production
//! job pipeline (PDFium worker, OCR) and real search. Needs PDFium (`FOLIO_PDFIUM_PATH` or
//! `vendor/pdfium/bin`); `cargo test` builds `folio-worker` next to the test binaries.
#![allow(dead_code)]

use std::path::{Path, PathBuf};

use folio_core::contract::{
    DuplicatePolicy, Filters, ImportBatchReceipt, ImportBatchRequest, Scope, SearchRequest, SearchResponse, SortOrder,
};
use folio_core::db::{Library, new_id};
use folio_core::{import, jobs, search, store};

/// A scratch directory removed on drop.
pub struct TempDir(pub PathBuf);

impl TempDir {
    pub fn new(tag: &str) -> Self {
        let dir = std::env::temp_dir().join(new_id(&format!("folio-e2e-{tag}")));
        std::fs::create_dir_all(&dir).unwrap();
        Self(dir)
    }
    pub fn path(&self, rel: &str) -> PathBuf {
        self.0.join(rel)
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

pub fn fixture(name: &str) -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../fixtures").join(name)
}

/// Opens a library the way the host does: reconcile before any work.
pub fn open(dir: &Path) -> Library {
    let lib = Library::open(dir).unwrap();
    store::reconcile(&lib).unwrap();
    lib
}

pub fn import(lib: &Library, files: &[PathBuf], on_duplicate: DuplicatePolicy) -> ImportBatchReceipt {
    import::import_batch(
        lib,
        ImportBatchRequest {
            paths: files.iter().map(|p| p.to_string_lossy().into_owned()).collect(),
            keep_subfolders: false,
            target_folder_id: None,
            on_duplicate,
            idempotency_key: new_id("e2e"),
        },
    )
    .unwrap()
}

/// Runs queued jobs until none is left; returns how many ran.
pub fn drain(lib: &Library) -> u32 {
    let mut n = 0;
    while jobs::run_next(lib).unwrap() {
        n += 1;
    }
    n
}

pub fn search(lib: &Library, text: &str) -> SearchResponse {
    search::search(
        lib,
        SearchRequest {
            request_id: new_id("q"),
            text: text.into(),
            scope: Scope::Library,
            filters: Filters::default(),
            sort: SortOrder::Relevance,
            cursor: None,
            limit: 30,
        },
    )
    .unwrap()
}

pub fn count(lib: &Library, sql: &str) -> i64 {
    lib.read(|c| Ok(c.query_row(sql, [], |r| r.get(0))?)).unwrap()
}

/// Files under `<library>/blobs`.
pub fn blob_files(root: &Path) -> usize {
    let Ok(fans) = std::fs::read_dir(root.join("blobs")) else { return 0 };
    fans.flatten().map(|f| std::fs::read_dir(f.path()).map_or(0, |d| d.count())).sum()
}
