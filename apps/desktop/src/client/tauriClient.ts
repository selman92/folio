import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import type { DocumentClient, FileDropEvent } from './DocumentClient';
import type { FolioEvent } from './generated';

/** Must match folio_core::contract::EVENT_NAME. */
const EVENT_NAME = 'folio:event';
/** Drops, emitted by the host after it granted the dropped paths. */
const DROP_EVENT = 'folio:file-drop';

/** True inside the desktop app's webview, false in a plain browser. */
export function isTauri(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

/**
 * Calls Tauri commands named after the core functions (snake_case). Every command takes a
 * single argument named `req` (or `documentId`, `undoId`, `batchId`, `paused`, `settings`,
 * `kind`, `filters`, `libraryDir`). Paths are only accepted if a picker or drop granted them.
 */
export function createTauriClient(): DocumentClient {
  const call = <T>(command: string, args?: Record<string, unknown>) => invoke<T>(command, args);
  return {
    listDocuments: (req) => call('list_documents', { req }),
    search: (req) => call('search', { req }),
    getFilterFacets: (req) => call('get_filter_facets', { req }),
    getDocument: (documentId) => call('get_document', { documentId }),
    getPage: (req) => call('get_page', { req }),
    getSidebar: () => call('sidebar'),
    getLibraryStatus: () => call('library_status'),
    getHomeSummary: () => call('get_home_summary'),
    getSuggestion: (documentId) => call('get_suggestion', { documentId }),
    previewImport: (req) => call('import_preview', { req }),
    updateDocument: (req) => call('update_document', { req }),
    bulkUpdate: (req) => call('bulk_update', { req }),
    trashDocuments: (req) => call('trash_documents', { req }),
    restoreDocuments: (req) => call('restore_documents', { req }),
    purgeDocuments: (req) => call('purge_documents', { req }),
    undo: (undoId) => call('undo', { undoId }),
    reviewSuggestion: (req) => call('review_suggestion', { req }),
    applyInboxSuggestions: (req) => call('apply_inbox_suggestions', { req }),
    unlockDocument: (req) => call('unlock_document', { req }),
    listNotes: (documentId) => call('list_notes', { documentId }),
    addNote: (req) => call('add_note', { req }),
    updateNote: (req) => call('update_note', { req }),
    deleteNote: (req) => call('delete_note', { req }),
    importBatch: (req) => call('import_batch', { req }),
    importScan: (req) => call('import_scan', { req }),
    parseReceipt: (req) => call('parse_receipt', { req }),
    getDocumentReceipt: (documentId) => call('get_document_receipt', { documentId }),
    parseDocumentReceipt: (documentId) => call('parse_document_receipt', { documentId }),
    importReceipt: (req) => call('import_receipt', { req }),
    listPendingReceiptRenders: () => call('list_pending_receipt_renders'),
    finalizeReceiptRender: (req) => call('finalize_receipt_render', { req }),
    stageClipboardImage: (req) =>
      call('stage_clipboard_image', {
        dataBase64: req.dataBase64,
        mediaType: req.mediaType,
        filename: req.filename ?? null,
      }),
    startPhoneCapture: () => call('start_phone_capture'),
    stopPhoneCapture: () => call('stop_phone_capture'),
    phoneCaptureStatus: () => call('phone_capture_status'),
    cancelImport: (batchId) => call('cancel_import', { batchId }),
    setProcessingPaused: (paused) => call('set_processing_paused', { paused }),
    retryFailed: (req) => call('retry_failed', { req }),
    listFailures: () => call('list_failures'),
    prioritize: (req) => call('prioritize', { req }),
    getWatchFolder: () => call('get_watch_folder'),
    setWatchFolder: (req) => call('set_watch_folder', { req }),
    exportDocuments: (req) => call('export_documents', { req }),
    backupNow: (req) => call('backup_now', { req }),
    getBackupStatus: () => call('backup_status'),
    restoreBackup: (req) => call('restore_backup', { req }),
    getSettings: () => call('get_settings'),
    updateSettings: (settings) => call('update_settings', { settings }),
    enableCliProvider: (req) => call('enable_cli_provider', { req }),
    requestSuggestion: (documentId) => call('request_suggestion', { documentId }),
    previewSuggestionPayload: (documentId) => call('preview_suggestion_payload', { documentId }),
    detectCliAgents: () => call('detect_cli_agents'),
    detectLocalProviders: () => call('detect_local_providers'),
    listLocalModels: (req) => call('list_local_models', { req }),
    testLocalModel: (req) => call('test_local_model', { req }),
    enableLocalProvider: (req) => call('enable_local_provider', { req }),
    pickImportPaths: (kind) => call('pick_import_paths', { kind }),
    pickDirectory: () => call('pick_directory'),
    pickFile: (filters) => call('pick_file', { filters }),
    openOriginal: (documentId) => call('open_original', { documentId }),
    openSourceScan: (documentId) => call('open_source_scan', { documentId }),
    revealLibraryFolder: () => call('reveal_library_folder'),
    openLibrary: (libraryDir) => call('open_library', { libraryDir }),
    saveFolder: (req) => call('save_folder', { req }),
    saveCategory: (req) => call('save_category', { req }),
    saveTag: (req) => call('save_tag', { req }),
    savePerson: (req) => call('save_person', { req }),
    saveSavedView: (req) => call('save_saved_view', { req }),
    deleteEntity: (req) => call('delete_entity', { req }),
    onFileDrop: (listener) => unlistenLater(listen<FileDropEvent>(DROP_EVENT, (e) => listener(e.payload))),
    subscribe: (listener) => unlistenLater(listen<FolioEvent>(EVENT_NAME, (e) => listener(e.payload))),
    // Mail intake
    getMailStatus: () => call('get_mail_status'),
    connectMail: (req) => call('connect_mail', { req }),
    disconnectMail: () => call('disconnect_mail'),
    setMailOptions: (options) => call('set_mail_options', { options }),
    checkMailNow: () => call('check_mail_now'),
    importPastMail: (req) => call('import_past_mail', { req }),
    getMailProgress: () => call('get_mail_progress'),
    stopMailImport: () => call('stop_mail_import'),
    getMailSource: (documentId) => call('get_mail_source', { documentId }),
    // Telegram intake
    getTelegramStatus: () => call('get_telegram_status'),
    connectTelegram: (req) => call('connect_telegram', { req }),
    disconnectTelegram: () => call('disconnect_telegram'),
    setTelegramOptions: (options) => call('set_telegram_options', { options }),
    checkTelegramNow: () => call('check_telegram_now'),
    getTelegramSource: (documentId) => call('get_telegram_source', { documentId }),
  };
}

/** A synchronous unsubscribe for an async Tauri listener, safe to call before it resolves. */
function unlistenLater(pending: Promise<() => void>): () => void {
  let unlisten: (() => void) | undefined;
  let closed = false;
  void pending.then((fn) => {
    if (closed) fn();
    else unlisten = fn;
  });
  return () => {
    closed = true;
    unlisten?.();
  };
}
