import { create } from 'zustand';
import { useApp } from '../app/state';
import { isFolioError, type DocumentClient, type DocumentRecord } from '../client';
import { MOD_KEY } from '../ui/Kbd';
import { QUICK_IMPORT_LIMIT, runQuickImport } from './quickImport';

/** The one import or recovery dialog open at a time; `ImportHost` renders it. */
export type Flow =
  | { step: 'preview'; paths: string[]; folder: boolean; folderId: string | null; note?: string }
  | { step: 'scan'; paths: string[] }
  | { step: 'receipt'; paths: string[]; folderId: string | null }
  | { step: 'phone' }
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

/** Native picker for the Inbox quick-drop strip: small file picks import inline without the dialog. */
export async function pickQuickImport(folderId = currentFolder()): Promise<void> {
  try {
    const paths = await hostClient().pickImportPaths('files');
    if (!paths.length) return;
    if (paths.length > QUICK_IMPORT_LIMIT) {
      openFlow({ step: 'preview', paths, folder: false, folderId });
      return;
    }
    void runQuickImport(paths, folderId);
  } catch (e) {
    toast(errorText('Could not open the file picker', e));
  }
}

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        const comma = reader.result.indexOf(',');
        resolve(comma >= 0 ? reader.result.slice(comma + 1) : reader.result);
      } else {
        reject(new Error('Could not read clipboard image'));
      }
    };
    reader.onerror = () => reject(reader.error ?? new Error('Could not read clipboard image'));
    reader.readAsDataURL(blob);
  });
}

/** Stages pasted clipboard image blob(s) and immediately imports, OCRs, and processes them in Inbox. */
export async function importClipboardImages(files: Blob[], folderId: string | null = null): Promise<void> {
  const images = files.filter((f) => f.type.startsWith('image/')).slice(0, QUICK_IMPORT_LIMIT);
  if (!images.length) return;
  try {
    const client = hostClient();
    const staged: string[] = [];
    for (const img of images) {
      const dataBase64 = await blobToBase64(img);
      const filename = 'name' in img && typeof (img as File).name === 'string' ? (img as File).name : undefined;
      const path = await client.stageClipboardImage({
        dataBase64,
        mediaType: img.type || 'image/png',
        filename,
      });
      staged.push(path);
    }
    if (staged.length) {
      await runQuickImport(staged, folderId);
    }
  } catch (e) {
    toast(errorText('Could not paste image', e));
  }
}

const PASTE_HINT = `Press ${MOD_KEY}${MOD_KEY === '⌘' ? '' : '+'}V to paste an image`;

/** Reads image(s) from the system clipboard via Async Clipboard API and imports them into Inbox. */
export async function pasteFromClipboard(folderId: string | null = null): Promise<void> {
  if (!navigator.clipboard?.read) {
    toast(PASTE_HINT);
    return;
  }
  try {
    const items = await navigator.clipboard.read();
    const blobs: Blob[] = [];
    for (const item of items) {
      const imgType =
        item.types.find((t) => t === 'image/png') ??
        item.types.find((t) => t === 'image/jpeg' || t === 'image/webp') ??
        item.types.find((t) => t.startsWith('image/'));
      if (imgType) {
        blobs.push(await item.getType(imgType));
      }
    }
    if (!blobs.length) {
      toast('No image found on the clipboard');
      return;
    }
    await importClipboardImages(blobs, folderId);
  } catch {
    toast(PASTE_HINT);
  }
}

/**
 * Dropped paths (files or folders):
 * - Option A: loose files (<= QUICK_IMPORT_LIMIT) dropped in Inbox or a folder quick-import inline.
 * - Folders, larger batches, other scopes, or Shift+drop open PreviewDialog for batch options.
 */
export function previewDropped(paths: string[], options?: { forceDialog?: boolean }): void {
  if (!paths.length) return;
  const open = useImport.getState().flow;
  if (open && open.step !== 'preview') {
    toast('Finish or close the open dialog, then drop again');
    return;
  }
  const scope = useApp.getState().scope;
  const canQuick =
    !options?.forceDialog &&
    !open &&
    (scope.kind === 'inbox' || scope.kind === 'folder') &&
    paths.length <= QUICK_IMPORT_LIMIT;
  if (canQuick) {
    void runQuickImport(paths, scope.kind === 'folder' ? scope.id : null);
    return;
  }
  openFlow({ step: 'preview', paths, folder: false, folderId: currentFolder() });
}

/**
 * The one entry point for Scan and Add files (topbar menu, first-run panel): `files` and `folder`
 * open their native picker, then the preview; `phone` opens From phone.
 */
export function requestImport(kind: 'files' | 'folder' | 'scan' | 'receipt' | 'phone'): void {
  if (kind === 'files' || kind === 'folder') return void pickAndPreview(kind);
  if (kind === 'phone') return openFlow({ step: 'phone' });
  void (async () => {
    try {
      const paths = await hostClient().pickImportPaths(kind === 'receipt' ? 'receipt' : 'images');
      if (!paths.length) return;
      if (kind === 'receipt') openFlow({ step: 'receipt', paths, folderId: currentFolder() });
      else openFlow({ step: 'scan', paths });
    } catch (e) {
      toast(errorText('Could not open the file picker', e));
    }
  })();
}
