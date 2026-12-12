import { useApp } from '../app/state';
import type { DocumentRecord } from '../client';
import { errorText, hostClient, openFlow, pickAndPreview, toast } from '../import/actions';

/** Next actions for the reader's recovery states (plan §02 "Recover"). */

/** Waiting for password: the dialog unlocks it; the password lives only in that dialog. */
export function enterPassword(doc: DocumentRecord) {
  openFlow({ step: 'password', doc });
}

export async function openOriginal(doc: DocumentRecord) {
  try {
    await hostClient().openOriginal(doc.id);
  } catch (e) {
    toast(errorText(`Could not open ${doc.originalFilename}`, e));
  }
}

async function retry(doc: DocumentRecord, doing: string) {
  try {
    const n = await hostClient().retryFailed({ documentIds: [doc.id] });
    toast(n ? `${doing} for "${doc.title}"` : `Nothing is waiting to be retried for "${doc.title}"`);
  } catch (e) {
    toast(errorText(`Could not retry "${doc.title}"`, e));
  }
}

export const retryPreview = (doc: DocumentRecord) => retry(doc, 'Drawing the preview again');
/** OCR unavailable or failed pages. */
export const retryText = (doc: DocumentRecord) => retry(doc, 'Reading the text again');

/** Text still indexing: queue this document's page on screen ahead of the rest. */
export async function indexFirst(doc: DocumentRecord) {
  try {
    await hostClient().prioritize({ revisionId: doc.revisionId, page: useApp.getState().page });
    toast(`Indexing "${doc.title}" first`);
  } catch (e) {
    toast(errorText(`Could not move "${doc.title}" ahead`, e));
  }
}

// ponytail: replacing and relinking both re-import beside the old record; the contract has no
// "new revision of" or "relink original" operation yet (requested from the orchestrator).
export function replaceScan(doc: DocumentRecord) {
  void pickAndPreview('files', doc.folderId, `Choose a clearer copy of "${doc.title}". It is added as a new document beside the old one, which stays until you move it to Trash.`);
}

export function locateOriginal(doc: DocumentRecord) {
  void pickAndPreview('files', doc.folderId, `Choose ${doc.originalFilename} where it is now. Folio copies it in as a new document; the old record keeps its filing and text.`);
}

/** Export lives in Settings (track K). */
export function exportDocument(_doc: DocumentRecord) {
  useApp.getState().openSettings('backup');
}
