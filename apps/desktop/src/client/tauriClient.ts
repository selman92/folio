import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import type { DocumentClient } from './DocumentClient';
import type { FolioEvent } from './generated';

/** Must match folio_core::contract::EVENT_NAME. */
const EVENT_NAME = 'folio:event';

/**
 * Calls Tauri commands named after the core functions (snake_case). Every command takes a
 * single argument named `req` (or `documentId` / `undoId`). Only `library_status` exists
 * until the Wave 2 integration registers the rest.
 */
export function createTauriClient(): DocumentClient {
  const call = <T>(command: string, args?: Record<string, unknown>) => invoke<T>(command, args);
  return {
    listDocuments: (req) => call('list_documents', { req }),
    search: (req) => call('search', { req }),
    getDocument: (documentId) => call('get_document', { documentId }),
    getPage: (req) => call('get_page', { req }),
    getSidebar: () => call('sidebar'),
    getLibraryStatus: () => call('library_status'),
    getSuggestion: (documentId) => call('get_suggestion', { documentId }),
    previewImport: (req) => call('import_preview', { req }),
    updateDocument: (req) => call('update_document', { req }),
    bulkUpdate: (req) => call('bulk_update', { req }),
    trashDocuments: (req) => call('trash_documents', { req }),
    restoreDocuments: (req) => call('restore_documents', { req }),
    purgeDocuments: (req) => call('purge_documents', { req }),
    undo: (undoId) => call('undo', { undoId }),
    reviewSuggestion: (req) => call('review_suggestion', { req }),
    importBatch: (req) => call('import_batch', { req }),
    saveFolder: (req) => call('save_folder', { req }),
    saveCategory: (req) => call('save_category', { req }),
    saveTag: (req) => call('save_tag', { req }),
    savePerson: (req) => call('save_person', { req }),
    saveSavedView: (req) => call('save_saved_view', { req }),
    deleteEntity: (req) => call('delete_entity', { req }),
    subscribe(listener) {
      let unlisten: (() => void) | undefined;
      let closed = false;
      void listen<FolioEvent>(EVENT_NAME, (e) => listener(e.payload)).then((fn) => {
        if (closed) fn();
        else unlisten = fn;
      });
      return () => {
        closed = true;
        unlisten?.();
      };
    },
  };
}
