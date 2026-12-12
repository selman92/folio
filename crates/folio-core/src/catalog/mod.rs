//! Catalog (track D): document metadata edits with expected versions, bulk edits, trash
//! and restore, the change log and undo, folders, categories, tags, people, saved views,
//! the sidebar summary and suggestion review. Every edit records `change` rows under one
//! `group_id` (the undo ID), refreshes `search::index_metadata` in the same transaction and
//! emits `DocumentsChanged` / `CatalogChanged` after commit.
#![allow(unused_variables)] // Wave 0 stubs; remove once implemented.

use crate::contract::{
    BulkUpdateRequest, Category, CategoryInput, ChangeReceipt, DeleteEntityRequest, DocumentIdsRequest,
    DocumentRecord, Folder, FolderInput, Person, PersonInput, ReviewSuggestionRequest, SavedView,
    SavedViewInput, SidebarSummary, Suggestion, Tag, TagInput, UpdateDocumentRequest, UpdateOutcome,
};
use crate::db::{Library, load_documents};
use crate::error::FolioError;

pub fn get_document(lib: &Library, document_id: &str) -> Result<DocumentRecord, FolioError> {
    lib.read(|c| load_documents(c, &[document_id.to_owned()])).map(|mut docs| docs.remove(0))
}

/// Applies all changes or none. A version mismatch returns `Conflict` with current values.
pub fn update_document(lib: &Library, req: UpdateDocumentRequest) -> Result<UpdateOutcome, FolioError> {
    todo!()
}

/// One undoable action across many documents.
pub fn bulk_update(lib: &Library, req: BulkUpdateRequest) -> Result<ChangeReceipt, FolioError> {
    todo!()
}

/// Excludes documents from every ordinary query and suggestion. Undoable.
pub fn trash_documents(lib: &Library, req: DocumentIdsRequest) -> Result<ChangeReceipt, FolioError> {
    todo!()
}

pub fn restore_documents(lib: &Library, req: DocumentIdsRequest) -> Result<ChangeReceipt, FolioError> {
    todo!()
}

/// Reverts the change group `undo_id` and records the reversal as a new group.
pub fn undo(lib: &Library, undo_id: &str) -> Result<ChangeReceipt, FolioError> {
    todo!()
}

/// Folders, people and categories with counts, saved views, Inbox and Trash counts, status.
pub fn sidebar(lib: &Library) -> Result<SidebarSummary, FolioError> {
    todo!()
}

/// Creates or renames/moves. Moving under a descendant fails with `Invalid`.
pub fn save_folder(lib: &Library, input: FolderInput) -> Result<Folder, FolioError> {
    todo!()
}

pub fn save_category(lib: &Library, input: CategoryInput) -> Result<Category, FolioError> {
    todo!()
}

pub fn save_tag(lib: &Library, input: TagInput) -> Result<Tag, FolioError> {
    todo!()
}

pub fn save_person(lib: &Library, input: PersonInput) -> Result<Person, FolioError> {
    todo!()
}

pub fn save_saved_view(lib: &Library, input: SavedViewInput) -> Result<SavedView, FolioError> {
    todo!()
}

/// Delete or merge (`replace_with`) any catalog entity; `dry_run` previews the count.
pub fn delete_entity(lib: &Library, req: DeleteEntityRequest) -> Result<ChangeReceipt, FolioError> {
    todo!()
}

/// The pending proposal for a document, if any.
pub fn get_suggestion(lib: &Library, document_id: &str) -> Result<Option<Suggestion>, FolioError> {
    todo!()
}

/// Applies accepted fields and edits in one transaction against the expected version.
pub fn review_suggestion(lib: &Library, req: ReviewSuggestionRequest) -> Result<UpdateOutcome, FolioError> {
    todo!()
}
