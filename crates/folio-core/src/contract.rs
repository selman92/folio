//! The contract between the UI and the core. Every type here crosses the Tauri boundary
//! and is mirrored to TypeScript in `apps/desktop/src/client/generated` by `pnpm gen`.
//!
//! Conventions (plan §04):
//! - JSON is camelCase; IDs are stable opaque strings (`d_…` document, `r_…` revision,
//!   `f_…` folder, `c_…` category, `t_…` tag, `p_…` person, `v_…` saved view).
//! - Page numbers are one-based.
//! - Text offsets are zero-based, half-open UTF-16 ranges into the string they accompany.
//! - Timestamps are UTC milliseconds since the Unix epoch. Date-only values are
//!   `YYYY-MM-DD` text with no time zone.
//! - Cursors are opaque; a stale cursor fails with `ErrorClass::StaleCursor`.
//! - Mutations carry a client-generated `mutationId` so a retried request applies once.

use serde::{Deserialize, Serialize};
use ts_rs::TS;

/// Applies the derives and attributes every contract type shares.
macro_rules! contract {
    ($($item:item)*) => {$(
        #[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
        #[serde(rename_all = "camelCase")]
        #[ts(export)]
        $item
    )*};
}

// ---------------------------------------------------------------------------
// Documents
// ---------------------------------------------------------------------------

contract! {
    /// One document as every view sees it: list rows, search hits, reader and inspector.
    pub struct DocumentRecord {
        pub id: String,
        /// Current revision; pass it to `getPage`.
        pub revision_id: String,
        /// Editable display title.
        pub title: String,
        /// Filename at import, never rewritten.
        pub original_filename: String,
        /// Short display label such as `PDF` or `JPG`.
        pub format: String,
        pub media_type: String,
        pub size_bytes: u64,
        /// 0 until extraction has counted the pages.
        pub page_count: u32,
        pub date: Option<DocDate>,
        pub added_at: i64,
        pub folder_id: Option<String>,
        pub category_id: Option<String>,
        pub tag_ids: Vec<String>,
        pub people: Vec<PersonLink>,
        pub starred: bool,
        pub review_state: ReviewState,
        /// Increments on every metadata change; send it back as `expectedVersion`.
        pub version: u32,
        /// Recovery states to show on this document, empty when healthy.
        pub flags: Vec<DocumentFlag>,
        /// First-page cover image, `None` until rendered.
        pub thumbnail_url: Option<String>,
        /// Set while the document is in the trash.
        pub trashed_at: Option<i64>,
    }

    /// Date printed on the document, as precise as the evidence allows.
    pub struct DocDate {
        /// Always a full `YYYY-MM-DD`; parts beyond `precision` are `01`.
        pub value: String,
        pub precision: DatePrecision,
        pub source: DateSource,
    }

    pub enum DatePrecision { Year, Month, Day }

    /// Where the date came from.
    pub enum DateSource { User, Document, Filename, Import }

    /// A person linked to a document. The same person may appear once per role.
    pub struct PersonLink {
        pub person_id: String,
        /// Free text such as `Tenant` or `Buyer`.
        pub role: Option<String>,
    }

    /// Inbox membership, independent of extraction status.
    pub enum ReviewState { Inbox, Reviewed }

    pub enum DocumentFlag {
        /// Text still indexing.
        Indexing,
        /// Waiting for password.
        NeedsPassword,
        PreviewUnavailable,
        /// Choose a clearer scan.
        PoorScan,
        OriginalMissing,
    }
}

// ---------------------------------------------------------------------------
// Listing and search
// ---------------------------------------------------------------------------

contract! {
    #[serde(tag = "kind", rename_all_fields = "camelCase")]
    pub enum Scope {
        /// Everything not in the trash, Inbox included.
        Library,
        Inbox,
        Starred,
        Recent,
        Trash,
        Folder { id: String },
        Person { id: String },
        SavedView { id: String },
    }

    /// Facet constraints: OR within a facet, AND between facets. Empty lists constrain nothing.
    #[derive(Default)]
    #[serde(default)]
    pub struct Filters {
        pub folder_ids: Vec<String>,
        pub category_ids: Vec<String>,
        pub tag_ids: Vec<String>,
        pub person_ids: Vec<String>,
        /// Require every listed tag instead of any.
        pub match_all_tags: bool,
        /// Require every listed person instead of any.
        pub match_all_people: bool,
        /// Inclusive `YYYY-MM-DD` bounds on the document date.
        pub date_from: Option<String>,
        pub date_to: Option<String>,
    }

    pub enum SortOrder {
        /// Search default; lists fall back to `Newest`.
        Relevance,
        /// Document date, newest first; undated last.
        Newest,
        Oldest,
        RecentlyAdded,
        Title,
    }

    pub struct ListDocumentsRequest {
        pub scope: Scope,
        pub filters: Filters,
        pub sort: SortOrder,
        #[ts(optional)]
        pub cursor: Option<String>,
        pub limit: u32,
    }

    pub struct DocumentPage {
        pub items: Vec<DocumentRecord>,
        /// Matching documents across all pages.
        pub total: u32,
        pub next_cursor: Option<String>,
    }

    pub struct SearchRequest {
        /// Echoed back so the UI can drop late responses.
        pub request_id: String,
        pub text: String,
        pub scope: Scope,
        pub filters: Filters,
        pub sort: SortOrder,
        #[ts(optional)]
        pub cursor: Option<String>,
        pub limit: u32,
    }

    pub struct SearchResponse {
        pub request_id: String,
        /// One hit per document.
        pub hits: Vec<SearchHit>,
        pub total: u32,
        /// Pages not yet indexed; results may grow.
        pub pending_pages: u32,
        /// Matches the scope and filters hid, for "Search everywhere".
        pub matches_outside_scope: u32,
        pub next_cursor: Option<String>,
    }

    pub struct SearchHit {
        pub document: DocumentRecord,
        /// Best page, `None` when only metadata matched.
        pub page: Option<u32>,
        /// Plain text; render escaped.
        pub excerpt: String,
        pub match_offsets: Vec<(u32, u32)>,
        pub title_match_offsets: Vec<(u32, u32)>,
    }
}

// ---------------------------------------------------------------------------
// Pages
// ---------------------------------------------------------------------------

contract! {
    pub enum ScaleBucket {
        /// Cover-sized, about 200 px wide.
        Thumb,
        /// About 1000 px wide.
        X1,
        /// About 2000 px wide, for zoom and high-DPI screens.
        X2,
    }

    pub struct GetPageRequest {
        pub revision_id: String,
        pub page: u32,
        pub scale: ScaleBucket,
        /// Search text to locate on the page; matches come back as `highlights`.
        #[ts(optional)]
        pub highlight: Option<String>,
    }

    pub struct PageView {
        pub revision_id: String,
        pub page: u32,
        /// Short-lived image handle, `None` while rendering or when unavailable.
        pub image_url: Option<String>,
        /// Page size in points.
        pub width: f64,
        pub height: f64,
        pub text_boxes: Vec<TextBox>,
        pub highlights: Vec<Rect>,
    }

    /// A rectangle as fractions of the page (0..1), origin top-left.
    pub struct Rect { pub x: f64, pub y: f64, pub w: f64, pub h: f64 }

    pub struct TextBox { pub text: String, pub rect: Rect }
}

// ---------------------------------------------------------------------------
// Mutations and undo
// ---------------------------------------------------------------------------

contract! {
    /// One field change. Tags and people change by addition and removal so bulk edits and
    /// concurrent edits compose.
    #[serde(tag = "op", rename_all_fields = "camelCase")]
    pub enum DocumentChange {
        SetTitle { title: String },
        SetFolder { folder_id: Option<String> },
        SetCategory { category_id: Option<String> },
        SetDate { date: Option<DocDate> },
        SetStarred { starred: bool },
        SetReviewState { review_state: ReviewState },
        AddTags { tag_ids: Vec<String> },
        RemoveTags { tag_ids: Vec<String> },
        AddPeople { people: Vec<PersonLink> },
        RemovePeople { people: Vec<PersonLink> },
    }

    pub struct UpdateDocumentRequest {
        pub document_id: String,
        pub expected_version: u32,
        pub changes: Vec<DocumentChange>,
        pub mutation_id: String,
    }

    #[serde(tag = "status", rename_all_fields = "camelCase")]
    pub enum UpdateOutcome {
        Updated { document: DocumentRecord, undo_id: String },
        /// Someone changed the document first; nothing was applied.
        Conflict { current: DocumentRecord },
    }

    /// Applies the same changes to every document, as one undoable action.
    pub struct BulkUpdateRequest {
        pub document_ids: Vec<String>,
        pub changes: Vec<DocumentChange>,
        pub mutation_id: String,
    }

    pub struct DocumentIdsRequest {
        pub document_ids: Vec<String>,
        pub mutation_id: String,
    }

    /// Result of a multi-document or catalog action.
    pub struct ChangeReceipt {
        pub document_ids: Vec<String>,
        /// Documents and links affected, for "N files changed" and dry-run previews.
        pub affected: u32,
        /// `None` when the action cannot be undone (purge, dry run).
        pub undo_id: Option<String>,
    }
}

// ---------------------------------------------------------------------------
// Catalog: folders, categories, tags, people, saved views
// ---------------------------------------------------------------------------

contract! {
    pub struct Folder {
        pub id: String,
        pub name: String,
        pub parent_id: Option<String>,
        pub document_count: u32,
    }

    pub struct Category {
        pub id: String,
        pub name: String,
        /// `#RRGGBB` dot colour.
        pub color: Option<String>,
        pub document_count: u32,
    }

    pub struct Tag {
        pub id: String,
        /// Display casing; uniqueness ignores case and spacing.
        pub name: String,
        pub document_count: u32,
    }

    /// A reference in the catalog, never an account. Names need not be unique.
    pub struct Person {
        pub id: String,
        pub name: String,
        /// Disambiguating note for people who share a name.
        pub note: Option<String>,
        pub aliases: Vec<String>,
        pub document_count: u32,
    }

    pub struct SavedView {
        pub id: String,
        pub name: String,
        pub filters: Filters,
        /// A referenced ID no longer exists; the view returns nothing rather than more.
        pub broken: bool,
    }

    /// Create when `id` is absent, otherwise rename or move.
    pub struct FolderInput {
        #[ts(optional)]
        pub id: Option<String>,
        pub name: String,
        #[ts(optional)]
        pub parent_id: Option<String>,
    }

    pub struct CategoryInput {
        #[ts(optional)]
        pub id: Option<String>,
        pub name: String,
        #[ts(optional)]
        pub color: Option<String>,
    }

    pub struct TagInput {
        #[ts(optional)]
        pub id: Option<String>,
        pub name: String,
    }

    pub struct PersonInput {
        #[ts(optional)]
        pub id: Option<String>,
        pub name: String,
        #[ts(optional)]
        pub note: Option<String>,
        pub aliases: Vec<String>,
    }

    pub struct SavedViewInput {
        #[ts(optional)]
        pub id: Option<String>,
        pub name: String,
        pub filters: Filters,
    }

    pub enum CatalogKind { Folder, Category, Tag, Person, SavedView }

    /// Delete, or merge when `replaceWith` is set: documents (and child folders) move to the
    /// replacement. Documents are never deleted with their folder.
    pub struct DeleteEntityRequest {
        pub kind: CatalogKind,
        pub id: String,
        #[ts(optional)]
        pub replace_with: Option<String>,
        /// Count what would change without changing it.
        pub dry_run: bool,
        pub mutation_id: String,
    }

    pub struct SidebarSummary {
        pub folders: Vec<Folder>,
        pub categories: Vec<Category>,
        pub tags: Vec<Tag>,
        pub people: Vec<Person>,
        pub saved_views: Vec<SavedView>,
        pub inbox_count: u32,
        pub trash_count: u32,
        pub status: LibraryStatus,
    }

    pub struct LibraryStatus {
        pub library_id: String,
        /// Documents not in the trash.
        pub document_count: u32,
        pub pending_jobs: u32,
        pub failed_jobs: u32,
        /// Free space on the library volume is below the safety margin.
        pub low_disk_space: bool,
    }
}

// ---------------------------------------------------------------------------
// Import
// ---------------------------------------------------------------------------

contract! {
    /// Paths come from native pickers or drops; the host validates them before the core
    /// sees them.
    pub struct ImportPreviewRequest {
        pub paths: Vec<String>,
    }

    pub struct ImportPreview {
        pub candidates: Vec<ImportCandidate>,
        pub skipped: Vec<SkippedItem>,
        pub duplicates: Vec<DuplicateItem>,
        pub required_bytes: u64,
        pub available_bytes: Option<u64>,
    }

    pub struct ImportCandidate {
        pub path: String,
        /// Folder path relative to the selected root, used by "Keep subfolders".
        pub relative_folder: Option<String>,
        pub size_bytes: u64,
        pub format: String,
    }

    pub struct SkippedItem {
        pub path: String,
        pub reason: SkipReason,
    }

    pub enum SkipReason { Unreadable, Link, TooLarge, Hidden, Empty }

    /// An exact byte match of a document already in the library.
    pub struct DuplicateItem {
        pub path: String,
        pub existing_document_id: String,
    }

    pub enum DuplicatePolicy {
        /// Keep the existing document only.
        Skip,
        /// Record the new path as another source of the existing document.
        AddSource,
        /// New document record sharing the same bytes.
        KeepSeparate,
    }

    pub struct ImportBatchRequest {
        pub paths: Vec<String>,
        pub keep_subfolders: bool,
        #[ts(optional)]
        pub target_folder_id: Option<String>,
        pub on_duplicate: DuplicatePolicy,
        /// Same key, same batch: a retried request never imports twice.
        pub idempotency_key: String,
    }

    pub struct ImportBatchReceipt {
        pub batch_id: String,
        /// New documents, visible immediately; extraction continues as jobs.
        pub document_ids: Vec<String>,
        pub duplicates: Vec<DuplicateItem>,
        pub skipped: Vec<SkippedItem>,
    }
}

// ---------------------------------------------------------------------------
// Suggestions
// ---------------------------------------------------------------------------

contract! {
    pub struct Suggestion {
        pub id: String,
        pub document_id: String,
        /// Document version the proposal was computed against.
        pub document_version: u32,
        pub evidence: Vec<Evidence>,
        pub fields: Vec<SuggestedField>,
    }

    /// Text on a page that supports the proposal.
    pub struct Evidence {
        pub page: u32,
        pub text: String,
        pub rect: Option<Rect>,
    }

    pub struct SuggestedField {
        pub key: FieldKey,
        /// Applying the field applies this change.
        pub change: DocumentChange,
        /// Checked by default. People are never preselected.
        pub preselected: bool,
        pub note: Option<String>,
    }

    pub enum FieldKey { Title, Date, Folder, Category, Tags, People }

    /// Apply: accepted keys, `markReviewed`. Keep as-is: no keys, `markReviewed`.
    /// Skip: no keys, not `markReviewed` (the same proposal will not come back).
    pub struct ReviewSuggestionRequest {
        pub suggestion_id: String,
        pub expected_version: u32,
        pub accepted_keys: Vec<FieldKey>,
        /// User-edited values, applied in the same transaction.
        pub edits: Vec<DocumentChange>,
        pub mark_reviewed: bool,
        pub mutation_id: String,
    }
}

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

/// Tauri event name carrying every `FolioEvent`.
pub const EVENT_NAME: &str = "folio:event";

contract! {
    /// Pushed from core to UI. `seq` comes from the change log; a gap means "refetch".
    #[serde(tag = "type", rename_all_fields = "camelCase")]
    pub enum FolioEvent {
        DocumentsChanged { seq: u64, document_ids: Vec<String> },
        /// Folders, categories, tags, people or saved views changed.
        CatalogChanged { seq: u64 },
        /// Coalesced: at most a few per second.
        JobProgress(JobProgress),
        LibraryStatus(LibraryStatus),
    }

    pub struct JobProgress {
        pub batch_id: Option<String>,
        pub stage: JobStage,
        pub done: u32,
        pub total: u32,
        pub failed: u32,
    }

    pub enum JobStage { Import, Extract, Ocr, Thumbnail, Index, Suggest }
}
