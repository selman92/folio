import { useQueryClient } from '@tanstack/react-query';
import { useRef, useState, type ReactNode } from 'react';
import { useApp } from '../app/state';
import { isFolioError, mutationId, queryKeys, useClient, useNotes, type DocumentNote } from '../client';
import { Highlight, Icon, Kbd, MOD_KEY } from '../ui';
import { formatNoteTimestamp } from '../ui/format';

/** The core's `text::fold`, one code point at a time: Turkish i, accents dropped, lowercase. */
const fold = (s: string) =>
  Array.from(s, (c) => ('İIı'.includes(c) ? 'i' : c.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase())).join('');

/** The core's `text::tokens`: runs of letters, digits and marks, at their UTF-16 offsets. */
const words = (s: string) =>
  [...s.matchAll(/[\p{Alphabetic}\p{N}\p{M}]+/gu)]
    .map((m) => ({ start: m.index, end: m.index + m[0].length, folded: fold(m[0]) }))
    .filter((w) => w.folded);

/**
 * Where the search text matches a note: zero-based half-open UTF-16 ranges into `body`, sorted
 * and merged. As the core's `parse` + `text::find`: `"…"` is a phrase, any other run of
 * non-space characters is one term whose words are adjacent, and the word still being typed
 * (three characters or more) also matches longer words.
 * ponytail: the core's identifier spellings (`INV20260031` finding `INV-2026/0031`) are not
 * mirrored, so such a hit shows the note without a highlight; ask the core for offsets if it matters.
 */
export function findNoteMatches(body: string, query: string): [number, number][] {
  const terms = [...query.matchAll(/"([^"]*)"|[^\s"]+/g)]
    .map((m) => ({ tokens: words(m[1] ?? m[0]).map((w) => w.folded), quoted: m[1] !== undefined }))
    .filter((t) => t.tokens.length > 0);
  const last = terms[terms.length - 1];
  if (!last) return [];
  const prefix = !last.quoted && !/[\s"]$/.test(query) && Array.from(last.tokens[last.tokens.length - 1]).length >= 3;

  const toks = words(body);
  const found: [number, number][] = [];
  for (const term of terms) {
    const k = term.tokens.length;
    for (let i = 0; i + k <= toks.length; i++) {
      const hit = term.tokens.every((want, j) =>
        prefix && term === last && j === k - 1 ? toks[i + j].folded.startsWith(want) : toks[i + j].folded === want);
      if (hit) found.push([toks[i].start, toks[i + k - 1].end]);
    }
  }
  found.sort((a, b) => a[0] - b[0]);
  const merged: [number, number][] = [];
  for (const r of found) {
    const prev = merged[merged.length - 1];
    if (prev && r[0] <= prev[1]) prev[1] = Math.max(prev[1], r[1]);
    else merged.push(r);
  }
  return merged;
}

/** The core's note order: `created_at DESC, id DESC`. */
const newestFirst = (notes: DocumentNote[]) => [...notes].sort((a, b) => b.createdAt - a.createdAt || (a.id < b.id ? 1 : -1));

const isSubmit = (e: { metaKey: boolean; ctrlKey: boolean; key: string }) => (e.metaKey || e.ctrlKey) && e.key === 'Enter';

const fail = (e: unknown, what: 'save' | 'delete') =>
  useApp.getState().showToast(isFolioError(e) ? `Could not ${what} note: ${e.message}` : `Could not ${what} note`);

/** Hint and buttons under a note textarea. Clicks here never take focus from the textarea. */
function NoteBar({ hint, action, disabled, onAction, onCancel }: {
  hint: ReactNode; action: string; disabled: boolean; onAction: () => void; onCancel?: () => void;
}) {
  return (
    <div className="insp-note-bar" onMouseDown={(e) => e.preventDefault()}>
      <span className="insp-note-hint">{hint}</span>
      <span className="insp-note-bar-btns">
        {onCancel && <button type="button" className="insp-note-cancel" onClick={onCancel}>Cancel</button>}
        <button type="button" className="insp-note-save" disabled={disabled} onClick={onAction}>{action}</button>
      </span>
    </div>
  );
}

/** A document's notes with quick add, inline edit and delete; every change toasts with Undo. */
export function NotesSection({ documentId, noteCount, readOnly = false }: { documentId: string; noteCount: number; readOnly?: boolean }) {
  const client = useClient();
  const qc = useQueryClient();
  const query = useApp((s) => s.query);
  const { data: notes, isError } = useNotes(documentId);
  const input = useRef<HTMLTextAreaElement>(null);
  const deleting = useRef(new Set<string>());
  const [draft, setDraft] = useState('');
  const [focused, setFocused] = useState(false);
  const [adding, setAdding] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState('');
  const [savingEdit, setSavingEdit] = useState(false);

  const count = notes?.length ?? noteCount;
  const composerOpen = focused || draft.length > 0;

  /** Shows the change at once; the count pill and note hits elsewhere refetch. */
  const applied = (update: (prev: DocumentNote[]) => DocumentNote[], message: string, undoId?: string) => {
    qc.setQueryData<DocumentNote[]>(queryKeys.notes(documentId), (prev) => prev && update(prev));
    void qc.invalidateQueries({ queryKey: queryKeys.document(documentId) });
    void qc.invalidateQueries({ queryKey: ['search'] });
    void qc.invalidateQueries({ queryKey: ['documents'] });
    useApp.getState().showToast(message, undoId);
  };

  const submitAdd = async () => {
    const body = draft;
    if (!body.trim() || adding) return;
    setAdding(true);
    try {
      const res = await client.addNote({ documentId, body, mutationId: mutationId() });
      setDraft((now) => (now === body ? '' : now)); // keep anything typed while it saved
      applied((prev) => newestFirst([res.note, ...prev.filter((n) => n.id !== res.note.id)]), 'Note added', res.undoId);
    } catch (e) {
      fail(e, 'save'); // the draft stays
    } finally {
      setAdding(false);
    }
  };

  const startEdit = (note: DocumentNote) => {
    setEditingId(note.id);
    setEditDraft(note.body);
  };

  const saveEdit = async (note: DocumentNote) => {
    if (!editDraft.trim() || savingEdit) return;
    if (editDraft.trim() === note.body) return setEditingId(null);
    setSavingEdit(true);
    try {
      const res = await client.updateNote({ noteId: note.id, body: editDraft, mutationId: mutationId() });
      setEditingId(null);
      applied((prev) => prev.map((n) => (n.id === res.note.id ? res.note : n)), 'Note updated', res.undoId);
    } catch (e) {
      fail(e, 'save'); // the editor stays open with the text
    } finally {
      setSavingEdit(false);
    }
  };

  const remove = async (note: DocumentNote) => {
    if (deleting.current.has(note.id)) return;
    deleting.current.add(note.id);
    try {
      const receipt = await client.deleteNote({ noteId: note.id, mutationId: mutationId() });
      applied((prev) => prev.filter((n) => n.id !== note.id), 'Note deleted', receipt.undoId ?? undefined);
    } catch (e) {
      fail(e, 'delete');
    } finally {
      deleting.current.delete(note.id);
    }
  };

  return (
    <section className="insp-group" aria-label="Notes">
      <h3 className="insp-label insp-notes-head">
        Notes {count > 0 && <span className="insp-note-count mono">{count}</span>}
      </h3>

      {!readOnly && (
        <div className={`insp-note-composer${composerOpen ? ' is-active' : ''}`}>
          <textarea
            ref={input}
            className="insp-note-input"
            rows={2}
            placeholder="Add a note…"
            aria-label="Add a note"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onFocus={() => setFocused(true)}
            onBlur={() => setFocused(false)}
            onKeyDown={(e) => {
              if (isSubmit(e)) {
                e.preventDefault();
                void submitAdd();
              } else if (e.key === 'Escape') {
                e.stopPropagation();
                e.currentTarget.blur();
              }
            }}
          />
          {composerOpen && (
            <NoteBar
              hint={<><Kbd>{MOD_KEY}</Kbd><Kbd>↵</Kbd><span>to add</span></>}
              action="Add"
              disabled={!draft.trim() || adding}
              onAction={() => void submitAdd()}
              onCancel={draft.length > 0 ? () => {
                setDraft('');
                input.current?.blur();
              } : undefined}
            />
          )}
        </div>
      )}

      {isError && <p className="insp-hint">Could not load notes</p>}
      {readOnly && notes?.length === 0 && <p className="insp-hint">No notes</p>}

      {notes && notes.length > 0 && (
        <ul className="insp-notes-list">
          {notes.map((note) => {
            if (!readOnly && editingId === note.id) {
              return (
                <li key={note.id} className="insp-note is-editing">
                  <textarea
                    className="insp-note-input"
                    rows={2}
                    aria-label="Edit note text"
                    autoFocus
                    value={editDraft}
                    onChange={(e) => setEditDraft(e.target.value)}
                    onFocus={(e) => e.currentTarget.setSelectionRange(e.currentTarget.value.length, e.currentTarget.value.length)}
                    onKeyDown={(e) => {
                      if (isSubmit(e)) {
                        e.preventDefault();
                        void saveEdit(note);
                      } else if (e.key === 'Escape') {
                        e.stopPropagation();
                        setEditingId(null);
                      }
                    }}
                  />
                  <NoteBar
                    hint={<><Kbd>Esc</Kbd><span>to cancel</span></>}
                    action="Save"
                    disabled={!editDraft.trim() || savingEdit}
                    onAction={() => void saveEdit(note)}
                    onCancel={() => setEditingId(null)}
                  />
                </li>
              );
            }
            const offsets = findNoteMatches(note.body, query);
            return (
              <li key={note.id} className={`insp-note${offsets.length > 0 ? ' is-match' : ''}`}>
                <div className="insp-note-meta">
                  <time
                    className="insp-note-time mono"
                    dateTime={new Date(note.createdAt).toISOString()}
                    title={new Date(note.createdAt).toLocaleString()}
                  >
                    {formatNoteTimestamp(note.createdAt)}{note.updatedAt > note.createdAt ? ' · edited' : ''}
                  </time>
                  {!readOnly && (
                    <span className="insp-note-actions">
                      <button type="button" className="insp-note-act" aria-label="Edit note" title="Edit note" onClick={() => startEdit(note)}>
                        <Icon name="edit" size={12} />
                      </button>
                      <button type="button" className="insp-note-act is-danger" aria-label="Delete note" title="Delete note" onClick={() => void remove(note)}>
                        <Icon name="trash" size={12} />
                      </button>
                    </span>
                  )}
                </div>
                <p className="insp-note-body" onDoubleClick={readOnly ? undefined : () => startEdit(note)}>
                  <Highlight text={note.body} offsets={offsets} />
                </p>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
