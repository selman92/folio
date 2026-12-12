import { useApp } from '../app/state';
import { mutationId, type DocumentChange, type FieldKey, type ReviewSuggestionRequest, type Scope, type Suggestion } from '../client';

export type ReviewMode = 'apply' | 'keep' | 'skip';

/** Checked at first: the proposal's preselection, but never a person (plan §07 step 4). */
export function initialChecks(s: Suggestion): Set<FieldKey> {
  return new Set(s.fields.filter((f) => f.preselected && f.key !== 'people').map((f) => f.key));
}

/**
 * Apply: every checked key; a changed value goes along as an edit, which replaces the
 * suggestion's change for that key (see `ReviewSuggestionRequest`).
 * Keep as-is: no keys, reviewed. Skip: no keys, still in the Inbox.
 */
export function reviewRequest(
  s: Suggestion,
  expectedVersion: number,
  mode: ReviewMode,
  checked: Set<FieldKey>,
  edits: Partial<Record<FieldKey, DocumentChange>>,
): ReviewSuggestionRequest {
  const fields = mode === 'apply' ? s.fields.filter((f) => checked.has(f.key)) : [];
  return {
    suggestionId: s.id,
    expectedVersion,
    acceptedKeys: fields.map((f) => f.key),
    edits: fields.flatMap((f) => edits[f.key] ?? []),
    markReviewed: mode !== 'skip',
    mutationId: mutationId(),
  };
}

/** The Inbox item after `currentId` in list order, wrapping; never one already handled. */
export function nextInboxId(ids: string[], currentId: string, handled: Set<string>): string | null {
  const i = ids.indexOf(currentId);
  const order = [...ids.slice(i + 1), ...ids.slice(0, Math.max(i, 0))];
  return order.find((id) => id !== currentId && !handled.has(id)) ?? null;
}

// --- Review session: advance through the Inbox, then return to where the user came from. ---

interface Context {
  scope: Scope;
  selectedId: string | null;
  page: number;
  readerOpen: boolean;
}

let previous: Context | null = null;
let session: { returnTo: Context | null; handled: Set<string> } | null = null;
let steering = false;

// Remember the last place outside the Inbox; any navigation the user makes ends a review session.
useApp.subscribe((s, p) => {
  if (steering || (s.selectedId === p.selectedId && s.scope === p.scope)) return;
  session = null;
  if (p.scope.kind !== 'inbox') previous = { scope: p.scope, selectedId: p.selectedId, page: p.page, readerOpen: p.readerOpen };
});

/** After a decision on `currentId`: open the next Inbox item, or after the last one go back. */
export function advanceReview(inboxIds: string[], currentId: string) {
  session ??= { returnTo: previous, handled: new Set() };
  session.handled.add(currentId);
  const next = nextInboxId(inboxIds, currentId, session.handled);
  const app = useApp.getState();
  steering = true;
  try {
    if (next) {
      app.open(next);
      return;
    }
    const to = session.returnTo ?? { scope: { kind: 'library' }, selectedId: null, page: 1, readerOpen: false };
    session = null;
    if (JSON.stringify(to.scope) !== JSON.stringify(app.scope)) app.setScope(to.scope);
    app.open(to.selectedId, to.page);
    if (!to.readerOpen) app.closeReader();
  } finally {
    steering = false;
  }
}
