import type {
  BulkUpdateRequest,
  Category,
  CategoryInput,
  ChangeReceipt,
  DeleteEntityRequest,
  DocumentIdsRequest,
  DocumentPage,
  DocumentRecord,
  Filters,
  Folder,
  FolderInput,
  FolioError,
  FolioEvent,
  GetPageRequest,
  ImportBatchReceipt,
  ImportBatchRequest,
  ImportPreview,
  ImportPreviewRequest,
  LibraryStatus,
  ListDocumentsRequest,
  PageView,
  Person,
  PersonInput,
  ReviewSuggestionRequest,
  SavedView,
  SavedViewInput,
  SearchRequest,
  SearchResponse,
  SidebarSummary,
  Suggestion,
  Tag,
  TagInput,
  UpdateDocumentRequest,
  UpdateOutcome,
} from './generated';

/**
 * Everything the UI can ask of the library. Mirrors folio-core's contract; methods reject
 * with a `FolioError` (`{ class, message }`). Views never touch the transport.
 */
export interface DocumentClient {
  // Queries
  listDocuments(req: ListDocumentsRequest): Promise<DocumentPage>;
  search(req: SearchRequest): Promise<SearchResponse>;
  getDocument(documentId: string): Promise<DocumentRecord>;
  getPage(req: GetPageRequest): Promise<PageView>;
  getSidebar(): Promise<SidebarSummary>;
  getLibraryStatus(): Promise<LibraryStatus>;
  getSuggestion(documentId: string): Promise<Suggestion | null>;
  previewImport(req: ImportPreviewRequest): Promise<ImportPreview>;

  // Document mutations
  updateDocument(req: UpdateDocumentRequest): Promise<UpdateOutcome>;
  bulkUpdate(req: BulkUpdateRequest): Promise<ChangeReceipt>;
  trashDocuments(req: DocumentIdsRequest): Promise<ChangeReceipt>;
  restoreDocuments(req: DocumentIdsRequest): Promise<ChangeReceipt>;
  /** Permanent; not undoable. */
  purgeDocuments(req: DocumentIdsRequest): Promise<ChangeReceipt>;
  undo(undoId: string): Promise<ChangeReceipt>;
  reviewSuggestion(req: ReviewSuggestionRequest): Promise<UpdateOutcome>;
  importBatch(req: ImportBatchRequest): Promise<ImportBatchReceipt>;

  // Catalog (create when `id` is absent)
  saveFolder(input: FolderInput): Promise<Folder>;
  saveCategory(input: CategoryInput): Promise<Category>;
  saveTag(input: TagInput): Promise<Tag>;
  savePerson(input: PersonInput): Promise<Person>;
  saveSavedView(input: SavedViewInput): Promise<SavedView>;
  deleteEntity(req: DeleteEntityRequest): Promise<ChangeReceipt>;

  /** Pushes core events; returns the unsubscribe function. */
  subscribe(listener: (event: FolioEvent) => void): () => void;
}

export function emptyFilters(): Filters {
  return {
    folderIds: [],
    categoryIds: [],
    tagIds: [],
    personIds: [],
    matchAllTags: false,
    matchAllPeople: false,
    dateFrom: null,
    dateTo: null,
  };
}

export function isFolioError(e: unknown): e is FolioError {
  return typeof e === 'object' && e !== null && 'class' in e && 'message' in e;
}

/** Client-generated idempotency key for one mutation. */
export function mutationId(): string {
  return crypto.randomUUID();
}
