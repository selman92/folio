//! The contract between the UI and the core. Every type here crosses the Tauri boundary
//! and is mirrored to TypeScript in `apps/desktop/src/client/generated` by `pnpm gen`.
//!
//! Conventions (plan §04):
//! - JSON is camelCase; IDs are stable opaque strings (`d_…` document, `r_…` revision,
//!   `f_…` folder, `c_…` category, `t_…` tag, `p_…` person, `v_…` saved view, `n_…` note).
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
        /// True when an earlier source scan is stored alongside a generated document (e.g. a parsed receipt).
        #[serde(default)]
        pub has_source_scan: bool,
        /// Number of contextual notes attached to this document.
        #[serde(default)]
        pub note_count: u32,
    }

    /// One timestamped contextual note attached to a document.
    pub struct DocumentNote {
        pub id: String,
        pub document_id: String,
        pub body: String,
        pub created_at: i64,
        pub updated_at: i64,
    }

    pub struct AddNoteRequest {
        pub document_id: String,
        pub body: String,
        pub mutation_id: String,
    }

    pub struct UpdateNoteRequest {
        pub note_id: String,
        pub body: String,
        pub mutation_id: String,
    }

    pub struct DeleteNoteRequest {
        pub note_id: String,
        pub mutation_id: String,
    }

    /// Result of adding or editing a note, with its `undoId`.
    pub struct NoteOutcome {
        pub note: DocumentNote,
        pub undo_id: String,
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
        /// OCR unavailable: pages need OCR but no engine is installed.
        OcrUnavailable,
    }
}

/// Requests that carry a password or passphrase: `contract!` minus `Debug`, which redacts
/// the secret instead, so it cannot reach a log through `{:?}`.
macro_rules! secret_request {
    ($(#[doc = $doc:literal])* $name:ident { $($(#[doc = $fdoc:literal])* $field:ident),* ; secret $secret:ident }) => {
        $(#[doc = $doc])*
        #[derive(Clone, PartialEq, Serialize, Deserialize, TS)]
        #[serde(rename_all = "camelCase")]
        #[ts(export)]
        pub struct $name {
            $($(#[doc = $fdoc])* pub $field: String,)*
            pub $secret: String,
        }

        impl std::fmt::Debug for $name {
            fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.debug_struct(stringify!($name))
                    $(.field(stringify!($field), &self.$field))*
                    .field(stringify!($secret), &"<redacted>")
                    .finish()
            }
        }
    };
}

secret_request! {
    /// Re-extracts a password-protected PDF. The password is used once, never stored or logged.
    UnlockRequest { document_id; secret password }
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
        Category { id: String },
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
        /// Exclude documents matching any of these IDs (folders exclude their subfolders too).
        pub exclude_folder_ids: Vec<String>,
        pub exclude_category_ids: Vec<String>,
        pub exclude_tag_ids: Vec<String>,
        pub exclude_person_ids: Vec<String>,
        /// Require every listed tag instead of any.
        pub match_all_tags: bool,
        /// Require every listed person instead of any.
        pub match_all_people: bool,
        /// Inclusive `YYYY-MM-DD` bounds on the document date.
        pub date_from: Option<String>,
        pub date_to: Option<String>,
        /// Missing-metadata and status filters.
        pub unfiled_only: bool,
        pub uncategorized_only: bool,
        pub undated_only: bool,
        pub has_notes: bool,
        pub starred_only: bool,
    }

    pub struct FilterFacetsRequest {
        pub scope: Scope,
        pub filters: Filters,
    }

    pub struct FacetCount {
        pub id: String,
        pub count: u32,
    }

    /// Available filter options and exact counts for a scope under the current filters
    /// (each facet is tallied against all *other* active filters so counts narrow live).
    pub struct FilterFacets {
        pub folders: Vec<FacetCount>,
        pub categories: Vec<FacetCount>,
        pub people: Vec<FacetCount>,
        pub tags: Vec<FacetCount>,
        pub unfiled_count: u32,
        pub uncategorized_count: u32,
        pub undated_count: u32,
        pub has_notes_count: u32,
        pub starred_count: u32,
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
        /// True when `excerpt` and `matchOffsets` come from a contextual note on the document.
        #[serde(default)]
        pub matched_note: bool,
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
        /// The page's text, only for formats with no page image (plain text, Markdown):
        /// the reader shows it in place of the image.
        pub text: Option<String>,
        /// Extracted or OCR text for image/PDF pages (including structured receipt lines),
        /// used by the reader's Items / Text view toggle.
        #[serde(default)]
        #[ts(optional)]
        pub extracted_text: Option<String>,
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

    /// Result of `undo`. Its receipt's `undoId` reverts the undo (redo).
    pub struct UndoReport {
        pub receipt: ChangeReceipt,
        /// Fields left alone because a later edit changed them; the UI says so.
        pub skipped: Vec<Skipped>,
    }

    /// A field undo left alone. `field` is a document field (`title`, `tag/<id>`,
    /// `person/<id>/<role>`, ...), an entity field, or `*` for the whole entity.
    pub struct Skipped {
        pub entity_kind: String,
        pub entity_id: String,
        pub field: String,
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
        /// Inbox documents that are processed, analyzed, and have ready recommended suggestions to apply.
        pub inbox_ready_suggestions: u32,
        pub trash_count: u32,
        pub status: LibraryStatus,
    }

    pub struct LibraryStatus {
        pub library_id: String,
        /// Absolute path of the open library's directory, for display and "Reveal".
        pub library_dir: String,
        /// Documents not in the trash.
        pub document_count: u32,
        pub pending_jobs: u32,
        /// Jobs that failed. Recovery states (locked, poor scan, OCR unavailable) are
        /// document flags and not counted here.
        pub failed_jobs: u32,
        /// Free space on the library volume is below the safety margin.
        pub low_disk_space: bool,
        /// Background processing is paused (`setProcessingPaused`).
        pub processing_paused: bool,
    }

    pub struct HomeCategorySlice {
        /// `None` for active documents without a category (`Uncategorized`).
        pub category_id: Option<String>,
        pub name: String,
        pub color: Option<String>,
        pub count: u32,
        pub bytes: u64,
    }

    pub struct HomeMonthPoint {
        /// `YYYY-MM` UTC month key.
        pub month: String,
        /// Active documents whose `added_at` falls in this month.
        pub added_count: u32,
        /// Active documents whose printed `doc_date` falls in this month.
        pub doc_date_count: u32,
    }

    pub struct HomeAttentionCounts {
        pub needs_password: u32,
        pub poor_scan: u32,
        pub ocr_unavailable: u32,
        pub failed_jobs: u32,
        /// Distinct active documents carrying any recovery flag (`needsPassword`, `poorScan`, `ocrUnavailable`, `previewUnavailable`, `originalMissing`).
        pub total_flagged_docs: u32,
    }

    pub struct HomeSummary {
        pub document_count: u32,
        pub total_bytes: u64,
        pub inbox_count: u32,
        pub unfiled_count: u32,
        pub starred_count: u32,
        pub indexed_count: u32,
        pub pending_jobs: u32,
        pub added_this_month: u32,
        pub added_last_month: u32,
        pub needs_review_count: u32,
        pub attention: HomeAttentionCounts,
        pub categories: Vec<HomeCategorySlice>,
        /// Chronological 12-month series ending with the current UTC month (`YYYY-MM`).
        pub activity: Vec<HomeMonthPoint>,
        /// Up to 6 active documents needing review (flagged documents prioritized first, then `review_state = 'inbox'`, newest `added_at` first).
        pub needs_review_items: Vec<DocumentRecord>,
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

    /// Picked images, in page order, become one multi-page document in the Inbox.
    pub struct ImportScanRequest {
        pub paths: Vec<String>,
        #[ts(optional)]
        pub target_folder_id: Option<String>,
        pub idempotency_key: String,
    }

    /// `startPhoneCapture`: the link a phone on the same network opens to send photos into the
    /// Inbox, and that link as a QR code (an SVG document, dark on light).
    pub struct PhoneCaptureSession {
        pub url: String,
        pub qr_svg: String,
    }

    /// One line item parsed from a scanned receipt.
    pub struct ReceiptItem {
        pub name: String,
        #[ts(optional)]
        pub quantity: Option<String>,
        pub price: String,
        /// `name` translated into `ParsedReceipt::translated_to`; `name` keeps the receipt's language.
        #[ts(optional)]
        pub translation: Option<String>,
    }

    /// Structured supermarket or store receipt extracted from a scanned image or PDF.
    pub struct ParsedReceipt {
        pub title: String,
        pub merchant: String,
        #[ts(optional)]
        pub subtitle: Option<String>,
        #[ts(optional)]
        pub date: Option<String>,
        #[ts(optional)]
        pub time: Option<String>,
        #[ts(optional)]
        pub receipt_number: Option<String>,
        pub currency: String,
        pub items: Vec<ReceiptItem>,
        #[ts(optional)]
        pub subtotal: Option<String>,
        #[ts(optional)]
        pub tax: Option<String>,
        #[ts(optional)]
        pub discount: Option<String>,
        pub total: String,
        #[ts(optional)]
        pub payment_method: Option<String>,
        #[ts(optional)]
        pub notes: Option<String>,
        pub raw_text: String,
        /// Which engine parsed it: `"cli:claude"`, `"cli:codex"`, `"cli:custom"`, or `"rules"`.
        pub parser: String,
        /// Language code the item translations are in; absent when none were produced
        /// (not requested, or parsed by the local rules parser, which cannot translate).
        #[ts(optional)]
        pub translated_to: Option<String>,
        /// ISO 639-1 code of the language the receipt is printed in: the requested one, else the
        /// detected one; None when unknown.
        #[ts(optional)]
        pub source_language: Option<String>,
        /// Why the enabled AI agent was not used and the local rules parsed instead (timed
        /// out, failed, unusable answer); None when it was used or none is enabled.
        #[ts(optional)]
        pub ai_error: Option<String>,
    }

    /// Runs OCR + receipt parsing on picked image/PDF paths before the user confirms saving.
    /// Several photos are parts of one long receipt, top to bottom.
    pub struct ParseReceiptRequest {
        pub paths: Vec<String>,
        /// Language code (`"en"`) to translate product names into; absent or empty = none.
        #[ts(optional)]
        pub translate_to: Option<String>,
        /// Language printed on the receipt (ISO 639-1, e.g. "bg"); None/empty = detect it.
        #[ts(optional)]
        pub source_language: Option<String>,
        /// Echoed in `receiptProgress` events; none are sent without it.
        #[ts(optional)]
        pub request_id: Option<String>,
    }

    /// Progress of one `parseReceipt` call, sent while it runs.
    pub struct ReceiptProgress {
        pub request_id: String,
        pub stage: ReceiptStage,
        /// 1-based photo this is about; 0 for stages about the whole receipt.
        pub photo: u32,
        pub photos: u32,
        /// Text lines read: in that photo on `read`, in all photos on `structuring`/`local`.
        pub lines: u32,
        /// OCR script model used for the photo ("latin", "cyrillic", ...), on `read`.
        pub script: Option<String>,
        /// Up to 4 recognised lines (each cut to 60 chars) from the photo, on `read`.
        pub preview: Vec<String>,
        /// On `structuring`: who parses, same values as `ParsedReceipt.parser` ("cli:claude", ...).
        pub parser: Option<String>,
    }

    /// `reading` a photo (OCR started), `read` it, `structuring` with the AI CLI agent, or
    /// parsing with the `local` rules.
    pub enum ReceiptStage { Reading, Read, Structuring, Local }

    /// Saves a confirmed generated receipt PNG as the visible document while preserving the
    /// original scanned image(s) as a hidden predecessor source revision.
    pub struct ImportReceiptRequest {
        pub source_paths: Vec<String>,
        pub receipt: ParsedReceipt,
        pub rendered_png_base64: String,
        #[ts(optional)]
        pub category_id: Option<String>,
        #[ts(optional)]
        pub target_folder_id: Option<String>,
        pub idempotency_key: String,
    }

    /// A parsed receipt imported headlessly (e.g. from Telegram) waiting for the desktop UI to
    /// render its archival PNG receipt image.
    pub struct PendingReceiptRender {
        pub document_id: String,
        pub receipt: ParsedReceipt,
    }

    /// Promotes a UI-rendered archival receipt PNG as the visible revision of a pending receipt
    /// while preserving the original photo(s) as its hidden predecessor.
    pub struct FinalizeReceiptRenderRequest {
        pub document_id: String,
        pub rendered_png_base64: String,
    }

    /// The opt-in watch folder: stable new files are imported once, originals stay in place.
    pub struct WatchFolderStatus {
        pub path: String,
        /// The folder exists and is being watched.
        pub available: bool,
        /// Files imported from it so far.
        pub imported: u32,
        pub last_imported_at: Option<i64>,
        /// When the folder was last polled.
        pub last_scan_at: Option<i64>,
        /// Files seen but not handled yet (still being written, or waiting a second look).
        pub pending: u32,
    }

    /// `path: null` turns watching off.
    pub struct SetWatchFolderRequest {
        pub path: Option<String>,
    }

    /// Retry failed work for these documents, or for every failure when absent.
    pub struct RetryFailedRequest {
        #[ts(optional)]
        pub document_ids: Option<Vec<String>>,
    }

    /// One failed job, for the failure list.
    pub struct JobFailure {
        pub document_id: String,
        pub title: String,
        pub stage: JobStage,
        /// `None` when the whole document failed rather than one page.
        pub page: Option<u32>,
        /// A `FolioError` class such as `internal` or `io`.
        pub error_class: String,
        pub message: String,
        pub attempts: u32,
    }

    /// Run queued work for the page the user is looking at first.
    pub struct PrioritizeRequest {
        pub revision_id: String,
        pub page: u32,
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
        /// Which provider produced this suggestion (`"rules"`, `"cli:claude"`, `"cli:codex"`, `"cli:custom"`).
        #[serde(default)]
        pub provider: String,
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
        /// New category, folder, or tag name(s) proposed when no existing entry fits.
        /// Nothing is created until the user accepts this field.
        #[serde(default)]
        pub create_names: Vec<String>,
    }

    pub enum FieldKey { Title, Date, Folder, Category, Tags, People }

    /// Apply: accepted keys, `markReviewed`. Keep as-is: no keys, `markReviewed`.
    /// Skip: no keys, not `markReviewed` (the same proposal will not come back).
    ///
    /// Edits: `acceptedKeys` lists every field the user checked. For each accepted key, an
    /// edit for that field replaces the suggestion's change; without one, the suggestion's
    /// change applies. An edit for a field not in `acceptedKeys` is `Invalid`. Fields:
    /// SetTitle→title, SetDate→date, SetFolder→folder, SetCategory→category,
    /// Add/RemoveTags→tags, Add/RemovePeople→people (other changes have no field).
    pub struct ReviewSuggestionRequest {
        pub suggestion_id: String,
        pub expected_version: u32,
        pub accepted_keys: Vec<FieldKey>,
        /// User-edited values for accepted fields, applied in the same transaction.
        pub edits: Vec<DocumentChange>,
        pub mark_reviewed: bool,
        pub mutation_id: String,
    }

    /// Applies recommended suggestions for processed and analyzed Inbox documents in one
    /// undoable transaction. People are never auto-linked; unverified dates are skipped.
    pub struct ApplyInboxSuggestionsRequest {
        pub mutation_id: String,
        /// Optional subset of Inbox document IDs; absent applies to all ready Inbox documents.
        #[ts(optional)]
        pub document_ids: Option<Vec<String>>,
    }

    /// Exactly what a provider would receive for one document (plan §07 disclosure).
    pub struct SuggestionPayloadPreview {
        pub provider: AiProvider,
        /// The full text sent on stdin: bounded extracted text plus candidate taxonomy IDs.
        pub text: String,
        /// Folders, categories, tags and people offered as candidates.
        pub candidate_count: u32,
    }

    /// A locally installed CLI agent preset as found on this machine.
    pub struct CliAgentInfo {
        pub preset: CliPreset,
        pub found: bool,
        pub path: Option<String>,
        pub version: Option<String>,
    }
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

contract! {
    /// Per-library settings. Fields missing from a stored row take their defaults.
    #[serde(default)]
    pub struct Settings {
        pub ai: AiSettings,
        /// Privacy: show format labels instead of document covers (presenting).
        pub hide_thumbnails: bool,
        /// OCR languages, e.g. `eng`, `tur`. At least one. Only Apple Vision (macOS) uses them;
        /// the Paddle Latin model reads every Latin-script language.
        pub ocr_languages: Vec<String>,
    }

    /// Off by default: suggestions are opt-in.
    #[derive(Default)]
    pub enum AiProvider {
        #[default]
        Off,
        /// Deterministic local rules only.
        Rules,
        /// A local model server (Ollama, LM Studio, llama.cpp, Jan or any OpenAI-compatible
        /// endpoint). Loopback stays on this device; a LAN server needs confirmation.
        Local,
        /// A locally installed CLI agent (usually a cloud model).
        Cli,
    }

    /// Which local model server `AiProvider::Local` talks to. Ollama uses its native API;
    /// the others the OpenAI-compatible `/v1` API.
    #[derive(Default)]
    pub enum LocalAiPreset {
        #[default]
        Ollama,
        LmStudio,
        LlamaCpp,
        Jan,
        Custom,
    }

    /// A local model server found (or not) at its preset's default address.
    pub struct LocalProviderInfo {
        pub preset: LocalAiPreset,
        pub base_url: String,
        pub reachable: bool,
        pub models: Vec<String>,
        pub version: Option<String>,
    }

    /// `listLocalModels`: the models a local server offers. An empty `baseUrl` means the
    /// preset's default address.
    pub struct ListLocalModelsRequest {
        pub preset: LocalAiPreset,
        pub base_url: String,
    }

    pub struct LocalModelsResponse {
        /// The normalized address that was asked.
        pub base_url: String,
        /// True when the server is on this device (`localhost`, `127.0.0.0/8`, `::1`).
        pub is_loopback: bool,
        pub reachable: bool,
        pub models: Vec<String>,
        pub error: Option<String>,
    }

    /// `testLocalModel`: one tiny chat request to check the server and model answer.
    pub struct TestLocalModelRequest {
        pub preset: LocalAiPreset,
        pub base_url: String,
        pub model: String,
    }

    pub struct TestLocalModelResult {
        pub ok: bool,
        pub latency_ms: u64,
        pub is_loopback: bool,
        pub message: String,
    }

    /// `enableLocalProvider`: turns on a local model server. A non-loopback (LAN) server is
    /// stored with consent for exactly that preset and address after confirmation.
    pub struct EnableLocalProviderRequest {
        pub local_preset: LocalAiPreset,
        pub local_base_url: String,
        pub local_model: String,
    }

    #[derive(Default)]
    pub enum CliPreset {
        #[default]
        Claude,
        Codex,
        Agy,
        Gemini,
        Opencode,
        Copilot,
        Custom,
    }

    /// The only way to turn the CLI provider on: the host shows its own confirmation naming
    /// the exact program and arguments, and stores acceptance only when the user confirms.
    /// Declining fails with `conflict`. `updateSettings` never enables it.
    pub struct EnableCliProviderRequest {
        pub cli_preset: CliPreset,
        /// Command template for `custom`; ignored for the presets.
        pub cli_command: String,
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", default)]
#[ts(export)]
pub struct AiSettings {
    pub provider: AiProvider,
    pub cli_preset: CliPreset,
    /// Command template for `custom`; ignored for the presets.
    pub cli_command: String,
    /// When the user accepted the cloud disclosure; `cli` requires it. Set only by
    /// `enableCliProvider`; `updateSettings` ignores the value sent.
    pub disclosure_accepted_at: Option<i64>,
    /// Documents filed here are never sent to a CLI provider.
    pub excluded_category_ids: Vec<String>,
    pub excluded_folder_ids: Vec<String>,
    /// Preferred language for suggested titles: empty or `"auto"` matches the document's
    /// language; otherwise an ISO 639-1 code such as `"en"`, `"tr"`, `"de"`.
    pub title_language: String,
    /// Single fixed ISO 639-1 language code governing Folders, Categories, Tags, and Person Roles.
    /// Defaults to `"en"`. Never `"auto"` or empty.
    #[serde(default = "default_taxonomy_language")]
    pub taxonomy_language: String,
    /// When true, only existing folders/categories are allowed (drops proposed `newFolder` / `newCategory`).
    #[serde(default)]
    pub taxonomy_strict: bool,
    /// Local model server preset used when `provider` is `local`.
    #[serde(default)]
    pub local_preset: LocalAiPreset,
    /// Server address; empty means the preset's default (`http://127.0.0.1:11434` for Ollama).
    #[serde(default)]
    pub local_base_url: String,
    /// Model name as the server lists it, e.g. `qwen2.5:7b`.
    #[serde(default)]
    pub local_model: String,
}

fn default_taxonomy_language() -> String {
    "en".to_owned()
}

impl Default for AiSettings {
    fn default() -> Self {
        Self {
            provider: AiProvider::Off,
            cli_preset: CliPreset::Claude,
            cli_command: String::new(),
            disclosure_accepted_at: None,
            excluded_category_ids: Vec::new(),
            excluded_folder_ids: Vec::new(),
            title_language: String::new(),
            taxonomy_language: default_taxonomy_language(),
            taxonomy_strict: false,
            local_preset: LocalAiPreset::Ollama,
            local_base_url: String::new(),
            local_model: String::new(),
        }
    }
}

impl Default for Settings {
    fn default() -> Self {
        Self { ai: AiSettings::default(), hide_thumbnails: false, ocr_languages: vec!["eng".into(), "tur".into()] }
    }
}

// ---------------------------------------------------------------------------
// Backup, restore and export
// ---------------------------------------------------------------------------

secret_request! {
    /// An encrypted, verified snapshot of the catalog and originals into `destinationDir`.
    BackupRequest { destination_dir; secret passphrase }
}

secret_request! {
    /// Restores into the empty `targetDir`; the current library is never replaced here.
    RestoreRequest { archive_path, target_dir; secret passphrase }
}

contract! {
    pub struct BackupReceipt {
        /// The archive written.
        pub path: String,
        pub bytes: u64,
        pub documents: u32,
        /// Manifest and checksums were read back and matched.
        pub verified: bool,
    }

    pub struct BackupStatus {
        pub last_verified_at: Option<i64>,
        pub destination: Option<String>,
        /// The destination folder is reachable now (false when there is none, or its drive
        /// is unplugged).
        pub destination_available: bool,
        /// No verified backup, or the last one is too old.
        pub stale: bool,
    }

    pub struct RestoreReceipt {
        pub library_dir: String,
        pub documents: u32,
        pub verified: bool,
    }

    pub struct ExportRequest {
        /// `null` exports every document not in the trash.
        pub document_ids: Option<Vec<String>>,
        pub destination_dir: String,
        /// Name files by display title instead of the original filename.
        pub use_titles: bool,
        /// Also write a versioned JSON manifest with checksums and a CSV.
        pub include_manifest: bool,
        pub on_conflict: ExportConflict,
    }

    /// An existing file at the destination is never overwritten.
    pub enum ExportConflict { Skip, Rename }

    pub struct ExportReceipt {
        pub written: u32,
        pub skipped: u32,
        pub manifest_path: Option<String>,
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
        /// Per-document stage lifecycle update for live intake and processing UI.
        DocumentStage(DocumentStageEvent),
        LibraryStatus(LibraryStatus),
        ReceiptProgress(ReceiptProgress),
        /// A mail import's progress: a few per second at most, and once at its start and end.
        MailProgress(MailProgress),
        /// Live progress while creating and verifying an encrypted backup archive.
        BackupProgress(BackupProgress),
        ReceiptNeedsRender(PendingReceiptRender),
    }

    pub enum BackupStage { Preparing, Archiving, Verifying, Finalizing }

    pub struct BackupProgress {
        pub stage: BackupStage,
        pub files_done: u32,
        pub files_total: u32,
        pub bytes_done: u64,
        pub bytes_total: u64,
    }

    pub struct JobProgress {
        pub batch_id: Option<String>,
        pub stage: JobStage,
        pub done: u32,
        pub total: u32,
        pub failed: u32,
    }

    pub enum DocumentStageState { Started, Done, Failed }

    pub struct DocumentStageEvent {
        pub document_id: String,
        pub stage: JobStage,
        pub state: DocumentStageState,
        /// Optional concise metric (e.g. `"3 pages · OCR"` or error message on failure).
        #[ts(optional)]
        pub detail: Option<String>,
        /// Elapsed milliseconds for a completed or failed stage.
        #[ts(optional)]
        pub elapsed_ms: Option<u64>,
        /// Queued or running jobs still remaining for this document's revision.
        pub remaining_jobs: u32,
    }

    pub enum JobStage { Import, Extract, Ocr, Thumbnail, Index, Suggest }
}

// ---------------------------------------------------------------------------
// Mail intake (an app password over IMAP, or Gmail's API)
// ---------------------------------------------------------------------------

contract! {
    /// The Gmail intake: off until the user connects a mailbox with `connectMail`. While
    /// connected, new mail's PDF (and optionally image) attachments are imported into the Inbox.
    pub struct MailStatus {
        pub state: MailState,
        /// The connected mailbox's address.
        pub address: Option<String>,
        /// The OAuth client the mailbox was connected with.
        pub client_id: Option<String>,
        pub last_check_at: Option<i64>,
        /// Why the last check failed or why reconnecting is needed; never token material.
        pub last_error: Option<String>,
        /// Attachments imported as new documents, skipped as duplicates, and failed, all time.
        pub imported: u32,
        pub duplicates: u32,
        pub failed: u32,
        pub options: MailOptions,
        /// How the mailbox is connected; `None` while off.
        pub method: Option<MailMethod>,
        /// The mail server of an app-password connection (`imap.gmail.com`).
        pub server: Option<String>,
    }

    /// `password`: the address and an app password, over IMAP with TLS (the default).
    /// `google`: Gmail's API with the user's own OAuth client, read-only by Google's scope.
    #[derive(Copy, Default)]
    pub enum MailMethod {
        Password,
        #[default]
        Google,
    }

    pub enum MailState {
        Off,
        Connected,
        /// The connection is no longer accepted (app password revoked or wrong; Google token
        /// revoked or expired, client deleted).
        NeedsReconnect,
    }

    /// Which attachments are imported. `setMailOptions` may change these at any time; none of
    /// them turns sync on, changes the account or redirects it.
    #[derive(Default)]
    #[serde(default)]
    pub struct MailOptions {
        /// Also JPEG, PNG and TIFF attachments (inline images and small images never).
        pub include_images: bool,
        /// Only mail from these addresses (`billing@example.com`) or domains (`example.com`);
        /// empty means any sender.
        pub senders: Vec<String>,
        /// Only mail carrying the Gmail label with this name; empty means any.
        pub label: String,
    }

    /// Where a document imported from mail came from. Sender and subject are the message's
    /// untrusted text: render escaped.
    pub struct MailSource {
        pub sender: String,
        pub subject: String,
        pub received_at: Option<i64>,
        pub message_id: String,
    }

    /// `importPastMail`: imports attachments from mail already in the connected mailbox (the
    /// watched folder, or Gmail with its label filter), newest first, by the current options.
    /// Only while connected; it cannot change the account, server, folder or credentials, and
    /// it leaves the cursor for new mail alone.
    pub struct PastMailRequest {
        /// Mail received in the last this many days (1 to 3650); `None` for all of it.
        pub days: Option<u32>,
        /// At most this many documents imported by this run (1 to 5000). Attachments already
        /// imported or already in the library do not count.
        pub cap: u32,
    }

    pub struct PastMailResult {
        /// Attachments imported as new documents, found already in the library, and failed,
        /// by this run.
        pub imported: u32,
        pub duplicates: u32,
        pub failed: u32,
        /// Messages looked at by this run, and messages passed over because Folio had already
        /// handled them (earlier runs or new-mail checks).
        pub messages: u32,
        pub earlier: u32,
        pub stopped: PastMailStop,
        pub status: MailStatus,
    }

    #[derive(Copy)]
    pub enum PastMailStop {
        /// Imported `cap` documents; older mail may hold more.
        Cap,
        /// Looked at all mail in the period.
        End,
        /// Looked at as many messages as one run may; running again continues further back.
        Bound,
        /// The mail server or Google failed or refused; `status.lastError` says why.
        Interrupted,
        /// Stopped with `stopMailImport`; running again continues from there.
        Stopped,
    }

    /// `getMailProgress` and `mailProgress` events: the running mail import, or the last one
    /// since Folio started. A past-mail run always reports; a new-mail check only once it
    /// downloads an attachment.
    pub struct MailProgress {
        /// When the run started (ms since the epoch): tells runs apart.
        pub started_at: i64,
        /// "Import from past mail" (`true`), or a new-mail check (`false`).
        pub past: bool,
        pub running: bool,
        /// Attachments so far: imported, already in the library, failed.
        pub imported: u32,
        pub duplicates: u32,
        pub failed: u32,
        /// Past mail: the most documents this run imports.
        pub cap: Option<u32>,
        /// Emails looked at so far, and the most this run looks at (`None` until the mailbox
        /// has been listed); emails passed over because Folio had handled them before.
        pub messages: u32,
        pub total: Option<u32>,
        pub earlier: u32,
        /// Once a past-mail run has ended: why.
        pub stopped: Option<PastMailStop>,
        /// Once ended: why it ended early, if it did.
        pub error: Option<String>,
    }
}

/// `connectMail`: the only way to turn the intake on. The host asks for confirmation in a
/// native dialog, naming the address and mail server for `password`; for `google` it then
/// opens Google's consent page in the default browser and waits for its answer on a loopback
/// port. Declining either fails with `conflict`.
#[derive(Clone, Default, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ConnectMailRequest {
    /// The user's own Google OAuth client ("Desktop app"), `…apps.googleusercontent.com`.
    pub client_id: String,
    /// That client's secret, if Google issued one; kept in the OS credential store only.
    pub client_secret: String,
    /// Also import attachments received in the last this many days (0 to 90; 0 = only new mail).
    pub backfill_days: u32,
    /// `google` (the fields above) when absent.
    #[serde(default)]
    pub method: MailMethod,
    /// `password`: the mailbox address to sign in with.
    #[serde(default)]
    pub address: String,
    /// `password`: the app password (spaces are ignored); kept in the OS credential store only.
    #[serde(default)]
    pub password: String,
    /// `password`: the mail server for a provider Folio does not know (`imap.example.com`,
    /// port 993); empty otherwise.
    #[serde(default)]
    pub server: String,
}

impl std::fmt::Debug for ConnectMailRequest {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ConnectMailRequest")
            .field("client_id", &self.client_id)
            .field("client_secret", &"<redacted>")
            .field("backfill_days", &self.backfill_days)
            .field("method", &self.method)
            .field("address", &self.address)
            .field("password", &"<redacted>")
            .field("server", &self.server)
            .finish()
    }
}

// ---------------------------------------------------------------------------
// Telegram intake
// ---------------------------------------------------------------------------

contract! {
    /// The Telegram bot intake: off until paired via `connectTelegram` + `/start <code>`.
    /// While connected, documents and receipt photos sent to the bot are imported into the Inbox.
    pub struct TelegramStatus {
        pub state: TelegramState,
        /// Bot handle without `@`, e.g. `my_folio_bot`.
        pub bot_username: Option<String>,
        /// One-time `/start <code>` pairing code shown while `state` is `pairing`.
        pub pair_code: Option<String>,
        /// Paired user display handle (e.g. `@selman`).
        pub paired_user: Option<String>,
        pub last_check_at: Option<i64>,
        /// Why the last poll failed or why reconnecting is needed; never bot token material.
        pub last_error: Option<String>,
        /// All-time counts: `imported` includes `receipts`.
        pub imported: u32,
        pub receipts: u32,
        pub duplicates: u32,
        pub failed: u32,
        pub options: TelegramOptions,
    }

    pub enum TelegramState {
        Off,
        Pairing,
        Connected,
        NeedsReconnect,
    }

    #[derive(Default)]
    pub enum TelegramReceiptMode {
        #[default]
        Auto,
        Always,
        Command,
    }

    /// How incoming Telegram files are handled; none of it turns polling on or changes the bot.
    #[serde(default)]
    pub struct TelegramOptions {
        pub receipt_mode: TelegramReceiptMode,
        pub reply_confirmations: bool,
        pub translate_receipts_to: String,
    }

    /// Provenance for a document that arrived via Telegram. Sender and caption are untrusted text.
    pub struct TelegramSource {
        pub sender: String,
        pub caption: String,
        pub received_at: Option<i64>,
        pub is_receipt: bool,
    }
}

impl Default for TelegramOptions {
    fn default() -> Self {
        Self {
            receipt_mode: TelegramReceiptMode::Auto,
            reply_confirmations: true,
            translate_receipts_to: String::new(),
        }
    }
}

/// `connectTelegram`: verifies a `@BotFather` bot token and generates a one-time pairing code.
#[derive(Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ConnectTelegramRequest {
    pub bot_token: String,
}

impl std::fmt::Debug for ConnectTelegramRequest {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ConnectTelegramRequest")
            .field("bot_token", &"<redacted>")
            .finish()
    }
}
