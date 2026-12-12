import { useApp } from '../app/state';
import type { DocumentRecord } from '../client';

/**
 * Actions that need backend work not yet available. Each one is the single place the
 * integration track replaces; until then it says so in a toast.
 */
const notYet = (what: string) => useApp.getState().showToast(`${what} is not connected yet`);

export function enterPassword(doc: DocumentRecord) {
  notYet(`Unlocking "${doc.title}"`);
}

export function openOriginal(doc: DocumentRecord) {
  notYet(`Opening ${doc.originalFilename} in its own app`);
}

export function retryPreview(doc: DocumentRecord) {
  notYet(`Redrawing "${doc.title}"`);
}

export function indexFirst(doc: DocumentRecord) {
  notYet(`Indexing "${doc.title}" first`);
}

export function retryText(doc: DocumentRecord) {
  notYet(`Reading the text of "${doc.title}" again`);
}

export function replaceScan(doc: DocumentRecord) {
  notYet(`Replacing the scan of "${doc.title}"`);
}

export function locateOriginal(doc: DocumentRecord) {
  notYet(`Locating ${doc.originalFilename}`);
}

export function exportDocument(doc: DocumentRecord) {
  notYet(`Exporting "${doc.title}"`);
}
