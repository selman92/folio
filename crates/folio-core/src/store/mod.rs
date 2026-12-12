//! Storage (track A): managed copies of original bytes stored by content hash, blob
//! verification, permanent deletion, crash reconciliation and the library status line.
#![allow(unused_variables)] // Wave 0 stubs; remove once implemented.

use std::path::PathBuf;

use crate::contract::{ChangeReceipt, DocumentIdsRequest, LibraryStatus};
use crate::db::Library;
use crate::error::FolioError;

/// Counts for the status line and the `library_status` command.
pub fn library_status(lib: &Library) -> Result<LibraryStatus, FolioError> {
    lib.read(|c| {
        let document_count =
            c.query_row("SELECT count(*) FROM document WHERE trashed_at IS NULL", [], |r| r.get(0))?;
        let (pending_jobs, failed_jobs) = c.query_row(
            "SELECT count(*) FILTER (WHERE state IN ('queued', 'running')),
                    count(*) FILTER (WHERE state = 'failed')
             FROM job",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        Ok(LibraryStatus {
            library_id: lib.id().to_owned(),
            document_count,
            pending_jobs,
            failed_jobs,
            low_disk_space: false, // ponytail: not measured yet; track A checks free space on import
        })
    })
}

/// Absolute path of a revision's managed bytes, for extraction workers and export.
pub fn blob_path(lib: &Library, revision_id: &str) -> Result<PathBuf, FolioError> {
    todo!()
}

/// Permanently deletes trashed documents with their pages, artifacts, search rows
/// (`search::index_metadata`) and history payloads, then deletes bytes no remaining
/// revision references. Not undoable.
pub fn purge_documents(lib: &Library, req: DocumentIdsRequest) -> Result<ChangeReceipt, FolioError> {
    todo!()
}

/// After a crash: removes abandoned staging files and unreferenced blobs, and marks blobs
/// whose managed copy is missing (`blob.missing_at`).
pub fn reconcile(lib: &Library) -> Result<(), FolioError> {
    todo!()
}
