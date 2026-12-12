import { create } from 'zustand';
import { useApp } from '../app/state';
import { isFolioError, type DocumentClient, type DocumentRecord } from '../client';

/** The one import or recovery dialog open at a time; `ImportHost` renders it. */
export type Flow =
  | { step: 'choose'; folderId: string | null }
  | { step: 'preview'; paths: string[]; folder: boolean; folderId: string | null; note?: string }
  | { step: 'scan'; paths: string[] }
  | { step: 'password'; doc: DocumentRecord };

interface ImportState {
  flow: (Flow & { id: number }) | null;
  /** Batch of the last confirmed import, for Cancel when progress events carry none. */
  batchId: string | null;
}

export const useImport = create<ImportState>()(() => ({ flow: null, batchId: null }));

let seq = 0;
export const openFlow = (flow: Flow) => useImport.setState({ flow: { ...flow, id: ++seq } });
export const closeFlow = () => useImport.setState({ flow: null });

// ponytail: module-level client so plain action functions (topbar, reader) can reach it;
// ImportHost binds it on mount. Pass the client explicitly if a second window ever appears.
let bound: DocumentClient | null = null;
export function bindClient(client: DocumentClient): () => void {
  bound = client;
  return () => {
    if (bound === client) bound = null;
  };
}
export function hostClient(): DocumentClient {
  if (!bound) throw new Error('ImportHost is not mounted');
  return bound;
}

export const toast = (message: string) => useApp.getState().showToast(message);
export const errorText = (what: string, e: unknown) => (isFolioError(e) ? `${what}: ${e.message}` : what);

/** New imports land in the folder on screen, if any. */
function currentFolder(): string | null {
  const scope = useApp.getState().scope;
  return scope.kind === 'folder' ? scope.id : null;
}

/** Native picker, then the preview dialog. Nothing happens when the picker is cancelled. */
export async function pickAndPreview(kind: 'files' | 'folder', folderId = currentFolder(), note?: string): Promise<void> {
  try {
    const paths = await hostClient().pickImportPaths(kind);
    if (paths.length) openFlow({ step: 'preview', paths, folder: kind === 'folder', folderId, note });
  } catch (e) {
    toast(errorText('Could not open the file picker', e));
  }
}

/** Dropped paths (files or folders) go straight to the preview. */
export function previewDropped(paths: string[]): void {
  if (!paths.length) return;
  const open = useImport.getState().flow;
  if (open && open.step !== 'choose' && open.step !== 'preview') {
    toast('Finish or close the open dialog, then drop again');
    return;
  }
  openFlow({ step: 'preview', paths, folder: false, folderId: currentFolder() });
}

/**
 * The one entry point for Scan and Add files (topbar, first-run panel). `files` asks whether to
 * add files or a folder; `folder` skips that question.
 */
export function requestImport(kind: 'files' | 'folder' | 'scan'): void {
  if (kind === 'files') return openFlow({ step: 'choose', folderId: currentFolder() });
  if (kind === 'folder') return void pickAndPreview('folder');
  void (async () => {
    try {
      const paths = await hostClient().pickImportPaths('images');
      if (paths.length) openFlow({ step: 'scan', paths });
    } catch (e) {
      toast(errorText('Could not open the file picker', e));
    }
  })();
}
