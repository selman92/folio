import type {
  AddNoteRequest,
  ApplyInboxSuggestionsRequest,
  BackupReceipt,
  BackupRequest,
  BackupStatus,
  BulkUpdateRequest,
  Category,
  CategoryInput,
  ChangeReceipt,
  CliAgentInfo,
  DeleteEntityRequest,
  DeleteNoteRequest,
  DocumentIdsRequest,
  DocumentNote,
  DocumentPage,
  DocumentRecord,
  EnableCliProviderRequest,
  EnableLocalProviderRequest,
  ExportReceipt,
  ExportRequest,
  FilterFacets,
  FilterFacetsRequest,
  Filters,
  Folder,
  FolderInput,
  FolioError,
  FolioEvent,
  GetPageRequest,
  HomeSummary,
  ImportBatchReceipt,
  ImportBatchRequest,
  ImportPreview,
  ImportPreviewRequest,
  ImportReceiptRequest,
  ImportScanRequest,
  JobFailure,
  LibraryStatus,
  ListDocumentsRequest,
  ListLocalModelsRequest,
  LocalModelsResponse,
  LocalProviderInfo,
  NoteOutcome,
  PageView,
  ParseReceiptRequest,
  ParsedReceipt,
  Person,
  PersonInput,
  PrioritizeRequest,
  RestoreReceipt,
  RestoreRequest,
  RetryFailedRequest,
  ReviewSuggestionRequest,
  SavedView,
  SavedViewInput,
  SearchRequest,
  SearchResponse,
  SetWatchFolderRequest,
  Settings,
  SidebarSummary,
  Suggestion,
  SuggestionPayloadPreview,
  Tag,
  TagInput,
  TestLocalModelRequest,
  TestLocalModelResult,
  UndoReport,
  UnlockRequest,
  UpdateDocumentRequest,
  UpdateNoteRequest,
  UpdateOutcome,
  WatchFolderStatus,
} from './generated';
import type {
  ConnectMailRequest,
  ConnectTelegramRequest,
  FinalizeReceiptRenderRequest,
  MailOptions,
  MailProgress,
  MailSource,
  MailStatus,
  PastMailRequest,
  PastMailResult,
  PendingReceiptRender,
  PhoneCaptureSession,
  TelegramOptions,
  TelegramSource,
  TelegramStatus,
} from './generated';

/** What the import pickers choose: files, one folder, images for a scan, or receipt images/PDFs. */
export type PickKind = 'files' | 'folder' | 'images' | 'receipt';

/** A native file-dialog filter, e.g. `{ name: 'Folio backup', extensions: ['folio'] }`. */
export interface FileFilter {
  name: string;
  extensions: string[];
}

/** Files dragged over the window (`enter`), dropped (`drop`) or taken away (`leave`). */
export type FileDropEvent = { type: 'enter'; paths: string[] } | { type: 'drop'; paths: string[] } | { type: 'leave' };

/**
 * Everything the UI can ask of the library. Mirrors folio-core's contract; methods reject
 * with a `FolioError` (`{ class, message }`). Views never touch the transport.
 */
export interface DocumentClient {
  // Queries
  listDocuments(req: ListDocumentsRequest): Promise<DocumentPage>;
  search(req: SearchRequest): Promise<SearchResponse>;
  getFilterFacets(req: FilterFacetsRequest): Promise<FilterFacets>;
  getDocument(documentId: string): Promise<DocumentRecord>;
  getPage(req: GetPageRequest): Promise<PageView>;
  getSidebar(): Promise<SidebarSummary>;
  getLibraryStatus(): Promise<LibraryStatus>;
  getHomeSummary(): Promise<HomeSummary>;
  getSuggestion(documentId: string): Promise<Suggestion | null>;
  previewImport(req: ImportPreviewRequest): Promise<ImportPreview>;

  // Document mutations
  updateDocument(req: UpdateDocumentRequest): Promise<UpdateOutcome>;
  bulkUpdate(req: BulkUpdateRequest): Promise<ChangeReceipt>;
  trashDocuments(req: DocumentIdsRequest): Promise<ChangeReceipt>;
  restoreDocuments(req: DocumentIdsRequest): Promise<ChangeReceipt>;
  /** Permanent; not undoable. */
  purgeDocuments(req: DocumentIdsRequest): Promise<ChangeReceipt>;
  /** `skipped` lists fields a later edit changed, which undo left alone. */
  undo(undoId: string): Promise<UndoReport>;
  /** See `ReviewSuggestionRequest` for how edits combine with accepted keys. */
  reviewSuggestion(req: ReviewSuggestionRequest): Promise<UpdateOutcome>;
  /** Applies recommended suggestions for all processed & analyzed Inbox files in one undoable batch. */
  applyInboxSuggestions(req: ApplyInboxSuggestionsRequest): Promise<ChangeReceipt>;
  /** Re-extracts a locked PDF. A wrong password rejects with `needsPassword`; nothing is kept. */
  unlockDocument(req: UnlockRequest): Promise<DocumentRecord>;

  // Notes: searchable and undoable, but never bump the document's `version`.
  /** Newest first. */
  listNotes(documentId: string): Promise<DocumentNote[]>;
  addNote(req: AddNoteRequest): Promise<NoteOutcome>;
  updateNote(req: UpdateNoteRequest): Promise<NoteOutcome>;
  deleteNote(req: DeleteNoteRequest): Promise<ChangeReceipt>;

  // Import and processing
  importBatch(req: ImportBatchRequest): Promise<ImportBatchReceipt>;
  /** Picked images become one multi-page document. */
  importScan(req: ImportScanRequest): Promise<ImportBatchReceipt>;
  /** OCRs and parses receipt image(s)/PDF into structured items for preview before saving. */
  parseReceipt(req: ParseReceiptRequest): Promise<ParsedReceipt>;
  /** Cached structured receipt parse for an existing document, if any. */
  getDocumentReceipt(documentId: string): Promise<ParsedReceipt | null>;
  /** Parses an existing document's extracted text into structured receipt items (AI CLI when enabled, else local rules) and caches it. */
  parseDocumentReceipt(documentId: string): Promise<ParsedReceipt>;
  /** Saves a generated receipt PNG as the document and preserves original photo(s) as source. */
  importReceipt(req: ImportReceiptRequest): Promise<ImportBatchReceipt>;
  /** Lists headlessly imported receipts waiting for the desktop UI to render their PNG. */
  listPendingReceiptRenders(): Promise<PendingReceiptRender[]>;
  /** Promotes a rendered receipt PNG to Revision 2, keeping original photo(s) as predecessor. */
  finalizeReceiptRender(req: FinalizeReceiptRenderRequest): Promise<void>;
  /** Stages a pasted clipboard image into a temporary file granted for immediate import. */
  stageClipboardImage(req: { dataBase64: string; mediaType: string; filename?: string }): Promise<string>;
  /**
   * Starts an upload-only HTTPS link on this computer's network for a phone to send photos
   * into the Inbox; starting again replaces the running one (new link).
   */
  startPhoneCapture(): Promise<PhoneCaptureSession>;
  /** Stops listening; the link stops working. */
  stopPhoneCapture(): Promise<void>;
  /** Documents received since the last start. */
  phoneCaptureStatus(): Promise<number>;
  /** Cancels only work still pending; imported files stay. */
  cancelImport(batchId: string): Promise<void>;
  setProcessingPaused(paused: boolean): Promise<void>;
  /** Resolves to the number of jobs queued again. */
  retryFailed(req: RetryFailedRequest): Promise<number>;
  listFailures(): Promise<JobFailure[]>;
  /** Runs queued work for the page on screen first. Resolves to the number of jobs moved. */
  prioritize(req: PrioritizeRequest): Promise<number>;
  getWatchFolder(): Promise<WatchFolderStatus | null>;
  setWatchFolder(req: SetWatchFolderRequest): Promise<WatchFolderStatus | null>;

  // Export, backup, settings, suggestions
  exportDocuments(req: ExportRequest): Promise<ExportReceipt>;
  backupNow(req: BackupRequest): Promise<BackupReceipt>;
  getBackupStatus(): Promise<BackupStatus>;
  restoreBackup(req: RestoreRequest): Promise<RestoreReceipt>;
  getSettings(): Promise<Settings>;
  /**
   * Replaces the whole settings document; resolves to what was stored. Never enables the CLI
   * provider: turning it on, or changing its preset or command, is stored as provider `off`
   * with acceptance cleared, and `disclosureAcceptedAt` is always the stored value.
   */
  updateSettings(settings: Settings): Promise<Settings>;
  /**
   * The only way to turn the CLI provider on. The host shows its own confirmation naming the
   * exact program and arguments; resolves to the stored settings on yes, fails with
   * `conflict` when declined, `invalid` for a refused command, `notFound` when not installed.
   */
  enableCliProvider(req: EnableCliProviderRequest): Promise<Settings>;
  /** Queues suggestion generation for one document. */
  requestSuggestion(documentId: string): Promise<void>;
  /** Exactly what the configured provider would be sent for this document. */
  previewSuggestionPayload(documentId: string): Promise<SuggestionPayloadPreview>;
  detectCliAgents(): Promise<CliAgentInfo[]>;
  /** Probes the local model servers' default addresses (Ollama, LM Studio, llama.cpp, Jan). */
  detectLocalProviders(): Promise<LocalProviderInfo[]>;
  /** The models one local server offers; `invalid` for a malformed or empty address. */
  listLocalModels(req: ListLocalModelsRequest): Promise<LocalModelsResponse>;
  /** One tiny chat request to check the server and model answer with JSON. */
  testLocalModel(req: TestLocalModelRequest): Promise<TestLocalModelResult>;
  /**
   * Turns the local model provider on. A loopback server needs no consent; a network one is
   * stored with acceptance for exactly that preset and address (the UI confirms first).
   */
  enableLocalProvider(req: EnableLocalProviderRequest): Promise<Settings>;

  // Catalog (create when `id` is absent)
  saveFolder(input: FolderInput): Promise<Folder>;
  saveCategory(input: CategoryInput): Promise<Category>;
  saveTag(input: TagInput): Promise<Tag>;
  savePerson(input: PersonInput): Promise<Person>;
  saveSavedView(input: SavedViewInput): Promise<SavedView>;
  deleteEntity(req: DeleteEntityRequest): Promise<ChangeReceipt>;

  // Host only: native pickers, drops and the OS shell. Paths never leave this machine.
  /** Resolves to the chosen paths, empty when cancelled. */
  pickImportPaths(kind: PickKind): Promise<string[]>;
  pickDirectory(): Promise<string | null>;
  pickFile(filters: FileFilter[]): Promise<string | null>;
  /** Opens the original in its default app. */
  openOriginal(documentId: string): Promise<void>;
  /** Opens the preserved original scan photo of a generated receipt in its default app. */
  openSourceScan(documentId: string): Promise<void>;
  revealLibraryFolder(): Promise<void>;
  /** Switches the app to the library in libraryDir (a picked folder or a restore target). */
  openLibrary(libraryDir: string): Promise<LibraryStatus>;
  /** Returns the unsubscribe function. */
  onFileDrop(listener: (event: FileDropEvent) => void): () => void;

  // Mail intake (an app password over IMAP, or Gmail's API). Only `connectMail`, behind the
  // host's own confirmation (and Google's consent page on that route), turns it on; the webview
  // never sees a stored password or token, or talks to a mail server.
  getMailStatus(): Promise<MailStatus>;
  /** Resolves once connected; `conflict` when declined in the host's dialog or on Google's page. */
  connectMail(req: ConnectMailRequest): Promise<MailStatus>;
  disconnectMail(): Promise<MailStatus>;
  setMailOptions(options: MailOptions): Promise<MailStatus>;
  checkMailNow(): Promise<MailStatus>;
  /** Attachments from mail already in the mailbox, newest first, up to `cap` documents. */
  importPastMail(req: PastMailRequest): Promise<PastMailResult>;
  /** The running mail import, or the last one since Folio started; `mailProgress` events follow it. */
  getMailProgress(): Promise<MailProgress | null>;
  /** Stops a running past-mail import before its next message; nothing otherwise. */
  stopMailImport(): Promise<void>;
  /** The message a document arrived in, or null when it did not come by mail. */
  getMailSource(documentId: string): Promise<MailSource | null>;

  // Telegram intake. Only `connectTelegram` + pairing `/start <code>` enables polling.
  getTelegramStatus(): Promise<TelegramStatus>;
  connectTelegram(req: ConnectTelegramRequest): Promise<TelegramStatus>;
  disconnectTelegram(): Promise<TelegramStatus>;
  setTelegramOptions(options: TelegramOptions): Promise<TelegramStatus>;
  checkTelegramNow(): Promise<TelegramStatus>;
  /** Provenance for a document imported via Telegram, or null. */
  getTelegramSource(documentId: string): Promise<TelegramSource | null>;

  /** Pushes core events; returns the unsubscribe function. */
  subscribe(listener: (event: FolioEvent) => void): () => void;
}

export function emptyFilters(): Filters {
  return {
    folderIds: [],
    categoryIds: [],
    tagIds: [],
    personIds: [],
    excludeFolderIds: [],
    excludeCategoryIds: [],
    excludeTagIds: [],
    excludePersonIds: [],
    matchAllTags: false,
    matchAllPeople: false,
    dateFrom: null,
    dateTo: null,
    unfiledOnly: false,
    uncategorizedOnly: false,
    undatedOnly: false,
    hasNotes: false,
    starredOnly: false,
  };
}

export function isFolioError(e: unknown): e is FolioError {
  return typeof e === 'object' && e !== null && 'class' in e && 'message' in e;
}

/** Client-generated idempotency key for one mutation. */
export function mutationId(): string {
  return crypto.randomUUID();
}
