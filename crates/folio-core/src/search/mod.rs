//! Search and listing (track C): scope, facet filters (OR within, AND between), sorting and
//! cursors for lists; query parsing, FTS5 ranking, best-page collapse, excerpts and UTF-16
//! match offsets for search; the metadata index.
#![allow(unused_variables)] // Wave 0 stubs; remove once implemented.

use rusqlite::Connection;

use crate::contract::{DocumentPage, ListDocumentsRequest, SearchRequest, SearchResponse};
use crate::db::Library;
use crate::error::FolioError;

pub fn list_documents(lib: &Library, req: ListDocumentsRequest) -> Result<DocumentPage, FolioError> {
    todo!()
}

pub fn search(lib: &Library, req: SearchRequest) -> Result<SearchResponse, FolioError> {
    todo!()
}

/// Rebuilds the `document_fts` rows of `document_ids`; trashed or deleted documents end
/// up with none. Call inside the write transaction that changed title, filename, folder,
/// category, tags, people or aliases.
// Wave 0 baseline so catalog and store can call it; track C owns and may replace it.
// ponytail: DELETE by an UNINDEXED column scans document_fts; key rows by an integer
// document rowid if this shows up in bulk-edit profiles.
pub fn index_metadata(tx: &Connection, document_ids: &[String]) -> Result<(), FolioError> {
    let mut delete = tx.prepare_cached("DELETE FROM document_fts WHERE document_id = ?1")?;
    let mut insert = tx.prepare_cached(
        "INSERT INTO document_fts (document_id, title, original_filename, labels)
         SELECT d.id, d.title, r.original_filename,
                concat_ws(' ', f.name, c.name,
                  (SELECT group_concat(t.name, ' ')
                     FROM document_tag dt JOIN tag t ON t.id = dt.tag_id
                    WHERE dt.document_id = d.id),
                  (SELECT group_concat(p.name || coalesce(' ' ||
                            (SELECT group_concat(a.alias, ' ') FROM alias a WHERE a.person_id = p.id), ''), ' ')
                     FROM person p
                    WHERE p.id IN (SELECT person_id FROM document_person WHERE document_id = d.id)))
         FROM document d
         JOIN revision r ON r.id = d.current_revision_id
         LEFT JOIN folder f ON f.id = d.folder_id
         LEFT JOIN category c ON c.id = d.category_id
         WHERE d.id = ?1 AND d.trashed_at IS NULL",
    )?;
    for id in document_ids {
        delete.execute([id])?;
        insert.execute([id])?;
    }
    Ok(())
}
