import { useApp } from '../app/state';
import { isFolioError, mutationId, type ChangeReceipt, type DocumentChange, type DocumentClient, type DocumentRecord } from '../client';
import { removeQuickDocuments } from '../import/quickImport';
import { clearSuggestJob } from '../inspector/suggestProgress';
import { viewFilters } from './filters';

export const files = (n: number) => `${n} document${n === 1 ? '' : 's'}`;

/** The ids in the order the library shows them, so a trashed document hands selection to its neighbour. */
export const viewOrder: { ids: string[] } = { ids: [] };

const toast = (message: string, undoId?: string | null) => useApp.getState().showToast(message, undoId ?? undefined);
const failed = (e: unknown) => toast(isFolioError(e) ? `Could not change documents: ${e.message}` : 'Could not change documents');

/** Runs a multi-document change and reports "N documents …" with one Undo. */
async function receipt(run: Promise<ChangeReceipt>, describe: (n: string) => string): Promise<ChangeReceipt | null> {
  try {
    const r = await run;
    toast(describe(files(r.affected)), r.undoId);
    return r;
  } catch (e) {
    failed(e);
    return null;
  }
}

export function bulkChange(client: DocumentClient, ids: string[], changes: DocumentChange[], describe: (n: string) => string) {
  return receipt(client.bulkUpdate({ documentIds: ids, changes, mutationId: mutationId() }), describe);
}

/** Trash (or restore, inside the trash); the reader moves on to the neighbour of a document that left the view. */
export async function trashOrRestore(client: DocumentClient, ids: string[], restore: boolean) {
  const req = { documentIds: ids, mutationId: mutationId() };
  const order = viewOrder.ids; // before the change refetches the view
  const r = await receipt(
    restore ? client.restoreDocuments(req) : client.trashDocuments(req),
    (n) => (restore ? `${n} restored` : `${n} moved to Trash`),
  );
  if (!r) return;
  if (!restore) {
    removeQuickDocuments(ids);
    for (const id of ids) clearSuggestJob(id);
  }
  const s = useApp.getState();
  s.setSelection(s.selection.filter((id) => !ids.includes(id)));
  if (s.selectedId && ids.includes(s.selectedId)) {
    // The next document that stays (or the previous one at the end), not the view's first.
    const at = order.indexOf(s.selectedId);
    const next = at < 0 ? undefined : (order.slice(at + 1).find((id) => !ids.includes(id)) ?? order.slice(0, at).reverse().find((id) => !ids.includes(id)));
    if (next) useApp.setState({ selectedId: next, page: 1 });
    else s.open(null);
  }
  focusList();
}

/**
 * The batch bar or inspector that had focus goes away with the documents it acted on: keyboard
 * users continue in the list (its tab stop) rather than wherever the focus rescue lands.
 */
export function focusList() {
  if (document.activeElement?.closest('.lib-scroll')) return; // the list keeps its own place
  document.querySelector<HTMLElement>('.lib-scroll [data-focus][tabindex="0"]')?.focus({ preventScroll: true });
}

/** Copies the documents' originals to a folder the user picks. Nothing is overwritten. */
export async function exportDocuments(client: DocumentClient, ids: string[]) {
  try {
    const destinationDir = await client.pickDirectory();
    if (!destinationDir) return;
    const r = await client.exportDocuments({ documentIds: ids, destinationDir, useTitles: true, includeManifest: false, onConflict: 'rename' });
    toast(`Exported ${files(r.written)} to ${destinationDir}`);
  } catch (e) {
    toast(isFolioError(e) ? `Could not export: ${e.message}` : 'Could not export');
  }
}

/** Deletes trashed documents and their stored files for good. There is no undo. */
export async function purge(client: DocumentClient, ids: string[]) {
  try {
    const r = await client.purgeDocuments({ documentIds: ids, mutationId: mutationId() });
    toast(`${files(r.affected)} deleted permanently`);
    removeQuickDocuments(ids);
    for (const id of ids) clearSuggestJob(id);
    const s = useApp.getState();
    s.setSelection(s.selection.filter((id) => !ids.includes(id)));
    if (s.selectedId && ids.includes(s.selectedId)) s.open(null);
  } catch (e) {
    failed(e);
  }
}

export async function toggleStar(client: DocumentClient, doc: DocumentRecord) {
  const starred = !doc.starred;
  try {
    const r = await client.updateDocument({
      documentId: doc.id,
      expectedVersion: doc.version,
      changes: [{ op: 'setStarred', starred }],
      mutationId: mutationId(),
    });
    if (r.status === 'conflict') toast(`“${doc.title}” changed elsewhere. Try again`);
    else toast(starred ? `Starred “${doc.title}”` : `Removed star from “${doc.title}”`, r.undoId);
  } catch (e) {
    failed(e);
  }
}

/** Saves the current constraints (plus a folder or person scope) as a view and shows it. */
export async function saveCurrentView(client: DocumentClient, name: string) {
  const { scope, filters, setScope } = useApp.getState();
  try {
    const v = await client.saveSavedView({ name, filters: viewFilters(scope, filters) });
    toast(`Saved view “${v.name}”`);
    setScope({ kind: 'savedView', id: v.id });
  } catch (e) {
    toast(isFolioError(e) ? `Could not save view: ${e.message}` : 'Could not save view');
  }
}

/**
 * Applies all ready recommended AI suggestions in Inbox in one undoable batch,
 * leaving unprocessed/unanalyzed documents and People links untouched.
 */
export async function applyAllInboxSuggestions(client: DocumentClient): Promise<ChangeReceipt | null> {
  try {
    const r = await client.applyInboxSuggestions({ mutationId: mutationId() });
    if (r.affected === 0) {
      toast('No suggestions to apply');
      return r;
    }
    toast(`Applied suggestions to ${files(r.affected)}`, r.undoId);
    const s = useApp.getState();
    const applied = new Set(r.documentIds);
    if (s.selection.length) s.setSelection(s.selection.filter((id) => !applied.has(id)));
    if (s.selectedId && applied.has(s.selectedId)) s.open(null);
    focusList();
    return r;
  } catch (e) {
    toast(isFolioError(e) ? `Could not apply suggestions: ${e.message}` : 'Could not apply suggestions');
    return null;
  }
}
