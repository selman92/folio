import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useApp } from '../app/state';
import { ClientProvider, createMockClient, type DocumentClient, type DocumentNote } from '../client';
import { formatNoteTimestamp } from '../ui/format';
import { Inspector } from './Inspector';
import { findNoteMatches, NotesSection } from './NotesSection';

const EFT = 'Paid via EFT ref #99412 on Dec 4';
const VAT = 'Accountant asked to keep original invoice for Q4 VAT return.';
const initial = useApp.getState();

afterEach(() => {
  cleanup();
  useApp.setState(initial, true);
});

function setup(opts: { id?: string; readOnly?: boolean; patch?: (c: DocumentClient) => void } = {}) {
  const client = createMockClient();
  opts.patch?.(client);
  render(
    <ClientProvider client={client}>
      <NotesSection documentId={opts.id ?? 'd_invoice'} noteCount={0} readOnly={opts.readOnly} />
    </ClientProvider>,
  );
  return client;
}

const q = <T extends Element>(selector: string) => [...document.querySelectorAll<T>(selector)];
const bodies = () => q('.insp-note-body').map((p) => p.textContent);
const marks = () => q('mark').map((m) => m.textContent);
const count = () => document.querySelector('.insp-note-count')?.textContent ?? null;
const loaded = (expected: string[] = [EFT, VAT]) => waitFor(() => expect(bodies()).toEqual(expected));
const composer = () => screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Add a note' });
const editor = () => screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Edit note text' });
const noEditor = () => expect(screen.queryByRole('textbox', { name: 'Edit note text' })).toBeNull();
const button = (name: string) => screen.getByRole<HTMLButtonElement>('button', { name });
const toast = () => useApp.getState().toast;
const draft = (value: string) => {
  fireEvent.focus(composer());
  fireEvent.change(composer(), { target: { value } });
};
const note = (body: string, patch: Partial<DocumentNote> = {}): DocumentNote => (
  { id: 'n_test', documentId: 'd_invoice', body, createdAt: 1_000, updatedAt: 1_000, ...patch }
);

describe('formatNoteTimestamp', () => {
  it('is local and 24-hour, with the year only when it is not this one', () => {
    const year = new Date().getFullYear();
    expect(formatNoteTimestamp(new Date(year, 11, 4, 14, 32).getTime())).toBe('Dec 4 · 14:32');
    expect(formatNoteTimestamp(new Date(year, 0, 9, 7, 5).getTime())).toBe('Jan 9 · 07:05');
    expect(formatNoteTimestamp(new Date(year - 1, 11, 4, 0, 0).getTime())).toBe(`Dec 4, ${year - 1} · 00:00`);
  });
});

describe('findNoteMatches', () => {
  it('matches whole words, case- and accent-insensitively, as UTF-16 ranges into the note', () => {
    expect(findNoteMatches(EFT, 'EFT 99412')).toEqual([[9, 12], [18, 23]]);
    expect(findNoteMatches(EFT, 'eft')).toEqual([[9, 12]]);
    expect(findNoteMatches(EFT, 'ef ')).toEqual([]); // a finished word is not a prefix
    expect(findNoteMatches(VAT, 'EFT 99412')).toEqual([]);
    expect(findNoteMatches('Flight to Zürich', 'zurich')).toEqual([[10, 16]]);
    // An astral character before the match counts as two units.
    expect(findNoteMatches('📎 Ödeme EFT', 'odeme')).toEqual([[3, 8]]);
  });

  it('folds Turkish İ, I and ı to i, composed or decomposed', () => {
    expect(findNoteMatches('Işık kliniği', 'isik')).toEqual([[0, 4]]);
    expect(findNoteMatches('Işık kliniği', 'KLİNİĞİ')).toEqual([[5, 12]]);
    expect(findNoteMatches('ışık', 'ISIK')).toEqual([[0, 4]]);
    // "İstanbul şube" with combining marks: the marks stay inside the highlighted word.
    const decomposed = 'İstanbul şube';
    expect(findNoteMatches(decomposed, 'istanbul şube')).toEqual([[0, 9], [10, 15]]);
    expect(decomposed.slice(0, 9)).toBe('İstanbul');
  });

  it('treats quotes as a phrase and a punctuated run as adjacent words', () => {
    expect(findNoteMatches(EFT, '"via eft"')).toEqual([[5, 12]]);
    expect(findNoteMatches(EFT, '"eft via"')).toEqual([]);
    expect(findNoteMatches('Ref INV-2026/0031 paid', 'inv-2026')).toEqual([[4, 12]]);
    expect(findNoteMatches('Ref INV-2026/0031 paid', '2026-inv')).toEqual([]);
    expect(findNoteMatches('tax return filed', '"tax return" return')).toEqual([[0, 10]]); // merged
  });

  it('lets only the word still being typed match longer words, from three characters', () => {
    expect(findNoteMatches('Reimbursement approved', 'reim')).toEqual([[0, 13]]);
    expect(findNoteMatches('Reimbursement approved', 're')).toEqual([]);
    expect(findNoteMatches('Reimbursement approved', 'reim ')).toEqual([]);
    expect(findNoteMatches('Reimbursement approved', '"reim"')).toEqual([]);
    expect(findNoteMatches('Reimbursement approved', 'reim approved')).toEqual([[14, 22]]);
  });

  it('finds nothing for an empty or punctuation-only search', () => {
    for (const query of ['', '   ', '"', '# - /', '""']) expect(findNoteMatches(EFT, query)).toEqual([]);
  });
});

describe('NotesSection', () => {
  it('renders the seeded notes newest first with their count and timestamps', async () => {
    const client = setup();
    await loaded();
    expect(count()).toBe('2');
    const notes = await client.listNotes('d_invoice');
    expect(q('.insp-note-time').map((t) => t.textContent)).toEqual(notes.map((n) => formatNoteTimestamp(n.createdAt)));
    expect(q('.insp-note-time')[0].getAttribute('datetime')).toBe(new Date(notes[0].createdAt).toISOString());
    expect(marks()).toEqual([]);
    expect(document.querySelector('.is-match')).toBeNull();
  });

  it('marks an edited note and falls back to the record count until the notes load', async () => {
    const client = createMockClient();
    let release!: (notes: DocumentNote[]) => void;
    client.listNotes = () => new Promise((resolve) => (release = resolve));
    render(<ClientProvider client={client}><NotesSection documentId="d_invoice" noteCount={5} /></ClientProvider>);
    expect(count()).toBe('5');
    await act(async () => release([note('Paid in cash', { updatedAt: 2_000 })]));
    await loaded(['Paid in cash']);
    expect(count()).toBe('1');
    expect(document.querySelector('.insp-note-time')?.textContent).toBe(`${formatNoteTimestamp(1_000)} · edited`);
  });

  it('shows the action bar only while composing, and Cancel clears the draft', async () => {
    setup();
    await loaded();
    expect(screen.queryByRole('button', { name: 'Add' })).toBeNull();
    expect(document.querySelector('.insp-note-composer')?.classList.contains('is-active')).toBe(false);

    fireEvent.focus(composer());
    expect(button('Add').disabled).toBe(true);
    expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull();
    expect(document.querySelector('.insp-note-composer')?.classList.contains('is-active')).toBe(true);
    expect(document.querySelector('.insp-note-hint')?.textContent).toMatch(/^(Ctrl|⌘)↵to add$/);

    fireEvent.change(composer(), { target: { value: 'Draft' } });
    fireEvent.blur(composer());
    expect(button('Add').disabled).toBe(false); // a draft keeps the bar open without focus
    fireEvent.click(button('Cancel'));
    expect(composer().value).toBe('');
    expect(screen.queryByRole('button', { name: 'Add' })).toBeNull();
  });

  it('adds with the Add button, toasts with Undo and clears the draft', async () => {
    const client = setup();
    const add = vi.spyOn(client, 'addNote');
    await loaded();
    draft('Confirmed receipt #4410 with accounting');
    fireEvent.click(button('Add'));
    await waitFor(() => expect(toast()).toMatchObject({ message: 'Note added', undoId: expect.any(String) }));
    expect(add).toHaveBeenCalledExactlyOnceWith({ documentId: 'd_invoice', body: 'Confirmed receipt #4410 with accounting', mutationId: expect.any(String) });
    expect(bodies()).toHaveLength(3);
    expect(bodies()).toContain('Confirmed receipt #4410 with accounting');
    expect(count()).toBe('3');
    expect(composer().value).toBe('');
    expect((await client.getDocument('d_invoice')).noteCount).toBe(3);
  });

  it('adds with Ctrl+Enter or ⌘+Enter; plain Enter and blank text do not submit', async () => {
    const client = setup();
    const add = vi.spyOn(client, 'addNote');
    await loaded();

    draft('  \n\t ');
    expect(button('Add').disabled).toBe(true);
    fireEvent.keyDown(composer(), { key: 'Enter', ctrlKey: true });
    fireEvent.click(button('Add'));

    draft('Line one');
    expect(button('Add').disabled).toBe(false);
    fireEvent.keyDown(composer(), { key: 'Enter' });
    fireEvent.keyDown(composer(), { key: 'Enter', shiftKey: true });
    await new Promise((r) => setTimeout(r, 20));
    expect(add).not.toHaveBeenCalled();
    expect(composer().value).toBe('Line one');

    fireEvent.keyDown(composer(), { key: 'Enter', ctrlKey: true });
    await waitFor(() => expect(bodies()).toContain('Line one'));
    expect(toast()).toMatchObject({ message: 'Note added', undoId: expect.any(String) });

    draft('Line two\nwith a break');
    fireEvent.keyDown(composer(), { key: 'Enter', metaKey: true });
    await waitFor(() => expect(bodies()).toContain('Line two\nwith a break'));
    expect(add).toHaveBeenCalledTimes(2);
  });

  it('does not add twice while a save is in flight', async () => {
    const client = setup();
    const real = client.addNote.bind(client);
    let release!: () => void;
    const add = vi.spyOn(client, 'addNote').mockImplementation(async (req) => {
      await new Promise<void>((r) => (release = r));
      return real(req);
    });
    await loaded();
    draft('Once');
    fireEvent.keyDown(composer(), { key: 'Enter', ctrlKey: true });
    await waitFor(() => expect(button('Add').disabled).toBe(true));
    fireEvent.keyDown(composer(), { key: 'Enter', ctrlKey: true });
    await act(async () => release());
    await waitFor(() => expect(bodies()).toContain('Once'));
    expect(add).toHaveBeenCalledTimes(1);
  });

  it('keeps the typed draft when saving fails', async () => {
    const client = setup();
    const add = vi.spyOn(client, 'addNote');
    await loaded();

    add.mockRejectedValueOnce({ class: 'invalid', message: 'note is too long (maximum 16 KB)' });
    draft('Do not lose me');
    fireEvent.click(button('Add'));
    await waitFor(() => expect(toast()?.message).toBe('Could not save note: note is too long (maximum 16 KB)'));
    expect(toast()?.undoId).toBeUndefined();
    expect(composer().value).toBe('Do not lose me');
    expect(bodies()).toEqual([EFT, VAT]);

    add.mockRejectedValueOnce(new TypeError('ipc closed'));
    await waitFor(() => expect(button('Add').disabled).toBe(false));
    fireEvent.click(button('Add'));
    await waitFor(() => expect(toast()?.message).toBe('Could not save note'));
    expect(composer().value).toBe('Do not lose me');

    // The same draft goes through once saving works again.
    await waitFor(() => expect(button('Add').disabled).toBe(false));
    fireEvent.click(button('Add'));
    await waitFor(() => expect(bodies()).toContain('Do not lose me'));
    expect(composer().value).toBe('');
  });

  it('Escape leaves the composer without submitting, losing the draft, or reaching the app shortcuts', async () => {
    const client = setup();
    const add = vi.spyOn(client, 'addNote');
    const onWindow = vi.fn();
    window.addEventListener('keydown', onWindow);
    await loaded();
    composer().focus();
    fireEvent.change(composer(), { target: { value: 'Half a thought' } });
    fireEvent.keyDown(composer(), { key: 'Escape' });
    window.removeEventListener('keydown', onWindow);
    expect(document.activeElement).not.toBe(composer());
    expect(onWindow).not.toHaveBeenCalled();
    expect(add).not.toHaveBeenCalled();
    expect(composer().value).toBe('Half a thought');
  });

  it('edits inline: Escape cancels and unchanged text closes, both without saving', async () => {
    const client = setup();
    const update = vi.spyOn(client, 'updateNote');
    const onWindow = vi.fn();
    await loaded();

    fireEvent.click(screen.getAllByRole('button', { name: 'Edit note' })[0]);
    expect(editor().value).toBe(EFT);
    expect(document.activeElement).toBe(editor());
    expect(editor().closest('li')?.className).toBe('insp-note is-editing');
    expect(bodies()).toEqual([VAT]); // the other note stays readable
    expect(button('Save').disabled).toBe(false);
    fireEvent.change(editor(), { target: { value: '   ' } });
    expect(button('Save').disabled).toBe(true);
    fireEvent.keyDown(editor(), { key: 'Enter', ctrlKey: true }); // blank: nothing to save

    fireEvent.change(editor(), { target: { value: 'Thrown away' } });
    window.addEventListener('keydown', onWindow);
    fireEvent.keyDown(editor(), { key: 'Escape' });
    window.removeEventListener('keydown', onWindow);
    noEditor();
    expect(onWindow).not.toHaveBeenCalled();
    expect(bodies()).toEqual([EFT, VAT]);

    // Unchanged apart from outer whitespace: Save, Ctrl+Enter and Cancel all just close.
    fireEvent.doubleClick(screen.getByText(EFT));
    expect(editor().value).toBe(EFT);
    fireEvent.change(editor(), { target: { value: `  ${EFT}\n` } });
    fireEvent.click(button('Save'));
    noEditor();

    fireEvent.click(screen.getAllByRole('button', { name: 'Edit note' })[1]);
    expect(editor().value).toBe(VAT);
    fireEvent.keyDown(editor(), { key: 'Enter', ctrlKey: true });
    noEditor();

    fireEvent.click(screen.getAllByRole('button', { name: 'Edit note' })[0]);
    fireEvent.change(editor(), { target: { value: 'Thrown away too' } });
    fireEvent.click(button('Cancel'));
    noEditor();

    await new Promise((r) => setTimeout(r, 20));
    expect(update).not.toHaveBeenCalled();
    expect(bodies()).toEqual([EFT, VAT]);
    expect(toast()).toBeNull();
  });

  it('saves an edit with Ctrl+Enter or Save and toasts with Undo', async () => {
    const client = setup();
    const update = vi.spyOn(client, 'updateNote');
    await loaded();
    const [first, second] = await client.listNotes('d_invoice');

    fireEvent.click(screen.getAllByRole('button', { name: 'Edit note' })[0]);
    fireEvent.change(editor(), { target: { value: 'Paid via EFT ref #99412 on Dec 5' } });
    fireEvent.keyDown(editor(), { key: 'Enter' }); // a line break, not a save
    expect(update).not.toHaveBeenCalled();
    fireEvent.keyDown(editor(), { key: 'Enter', ctrlKey: true });
    await waitFor(() => expect(toast()).toMatchObject({ message: 'Note updated', undoId: expect.any(String) }));
    expect(update).toHaveBeenCalledExactlyOnceWith({ noteId: first.id, body: 'Paid via EFT ref #99412 on Dec 5', mutationId: expect.any(String) });
    noEditor();
    expect(bodies()).toEqual(['Paid via EFT ref #99412 on Dec 5', VAT]);
    const firstUndo = toast()!.undoId;

    fireEvent.click(screen.getAllByRole('button', { name: 'Edit note' })[1]);
    fireEvent.change(editor(), { target: { value: 'Keep the original for the VAT return.' } });
    fireEvent.click(button('Save'));
    await waitFor(() => expect(update).toHaveBeenCalledTimes(2));
    expect(update.mock.calls[1][0]).toMatchObject({ noteId: second.id, body: 'Keep the original for the VAT return.' });
    await waitFor(() => expect(bodies()).toEqual(['Paid via EFT ref #99412 on Dec 5', 'Keep the original for the VAT return.']));
    expect(toast()?.undoId).toEqual(expect.any(String));
    expect(toast()?.undoId).not.toBe(firstUndo);
    expect(count()).toBe('2');
  });

  it('keeps the editor open with its text when saving an edit fails', async () => {
    const client = setup();
    vi.spyOn(client, 'updateNote').mockRejectedValueOnce({ class: 'notFound', message: 'note n_invoice_1' });
    await loaded();
    fireEvent.click(screen.getAllByRole('button', { name: 'Edit note' })[0]);
    fireEvent.change(editor(), { target: { value: 'Rewritten' } });
    fireEvent.click(button('Save'));
    await waitFor(() => expect(toast()?.message).toBe('Could not save note: note n_invoice_1'));
    expect(editor().value).toBe('Rewritten');
    await waitFor(() => expect(button('Save').disabled).toBe(false));
  });

  it('deletes a note with an Undo toast, and undoing brings it back', async () => {
    const client = setup();
    const del = vi.spyOn(client, 'deleteNote');
    await loaded();
    const [first] = await client.listNotes('d_invoice');

    fireEvent.click(screen.getAllByRole('button', { name: 'Delete note' })[0]);
    await waitFor(() => expect(toast()).toMatchObject({ message: 'Note deleted', undoId: expect.any(String) }));
    expect(del).toHaveBeenCalledExactlyOnceWith({ noteId: first.id, mutationId: expect.any(String) });
    expect(bodies()).toEqual([VAT]);
    expect(count()).toBe('1');
    expect((await client.getDocument('d_invoice')).noteCount).toBe(1);

    await act(async () => void (await client.undo(toast()!.undoId!)));
    await waitFor(() => expect(bodies()).toEqual([EFT, VAT]), { timeout: 3000 });
    expect(count()).toBe('2');
    expect(await client.listNotes('d_invoice')).toEqual(expect.arrayContaining([first]));
    expect((await client.getDocument('d_invoice')).noteCount).toBe(2);
  });

  it('says so when a delete fails and leaves the note', async () => {
    const client = setup();
    vi.spyOn(client, 'deleteNote').mockRejectedValueOnce({ class: 'io', message: 'disk is read-only' });
    await loaded();
    fireEvent.click(screen.getAllByRole('button', { name: 'Delete note' })[1]);
    await waitFor(() => expect(toast()?.message).toBe('Could not delete note: disk is read-only'));
    expect(toast()?.undoId).toBeUndefined();
    expect(bodies()).toEqual([EFT, VAT]);
  });

  it('highlights the active search in the matching note only', async () => {
    act(() => useApp.setState({ query: 'EFT 99412' }));
    setup();
    await loaded();
    expect(marks()).toEqual(['EFT', '99412']);
    const [eft, vat] = q('.insp-note');
    expect(eft.className).toBe('insp-note is-match');
    expect(vat.className).toBe('insp-note');
    expect(eft.querySelector('.insp-note-body')?.innerHTML).toBe('Paid via <mark>EFT</mark> ref #<mark>99412</mark> on Dec 4');

    act(() => useApp.getState().setQuery('accountant'));
    expect(marks()).toEqual(['Accountant']);
    expect(q('.insp-note').map((li) => li.classList.contains('is-match'))).toEqual([false, true]);

    act(() => useApp.getState().setQuery(''));
    expect(marks()).toEqual([]);
    expect(document.querySelector('.is-match')).toBeNull();
  });

  it('highlights Turkish text whatever the case or diacritics of the search', async () => {
    act(() => useApp.setState({ query: 'isik' }));
    setup({ patch: (c) => (c.listNotes = async () => [note('Işık kliniği randevusu'), note('IŞIK Dental', { id: 'n_test_2', createdAt: 900 })]) });
    await loaded(['Işık kliniği randevusu', 'IŞIK Dental']);
    expect(marks()).toEqual(['Işık', 'IŞIK']);
    expect(q('.is-match')).toHaveLength(2);

    act(() => useApp.getState().setQuery('KLİNİĞİ'));
    expect(marks()).toEqual(['kliniği']);
    expect(q('.is-match')).toHaveLength(1);
  });

  it('renders note text as text, never as markup', async () => {
    act(() => useApp.setState({ query: 'img' }));
    const body = '<img src=x onerror="alert(1)"> & <b>bold</b>';
    setup({ patch: (c) => (c.listNotes = async () => [note(body)]) });
    await loaded([body]);
    expect(document.querySelector('.insp-note-body img, .insp-note-body b')).toBeNull();
    expect(marks()).toEqual(['img']);
  });

  it('shows a trashed document\'s notes read-only', async () => {
    const client = setup({ readOnly: true });
    const update = vi.spyOn(client, 'updateNote');
    await loaded();
    expect(count()).toBe('2');
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByPlaceholderText('Add a note…')).toBeNull();
    expect(screen.queryByRole('button')).toBeNull();
    expect(document.querySelector('.insp-note-actions')).toBeNull();
    fireEvent.doubleClick(screen.getByText(EFT));
    noEditor();
    expect(update).not.toHaveBeenCalled();
    expect(screen.queryByText('No notes')).toBeNull();
  });

  it('with no notes shows just the composer, or "No notes" when read-only', async () => {
    const client = setup({ id: 'd_flight' });
    const list = vi.spyOn(client, 'listNotes');
    await waitFor(() => expect(composer()).toBeTruthy());
    await new Promise((r) => setTimeout(r, 20));
    expect(count()).toBeNull();
    expect(document.querySelector('.insp-notes-list')).toBeNull();
    expect(screen.queryByText('No notes')).toBeNull();
    expect(list).not.toHaveBeenCalledWith('d_invoice');

    cleanup();
    setup({ id: 'd_flight', readOnly: true });
    expect(await screen.findByText('No notes')).toBeTruthy();
    expect(screen.queryByRole('textbox')).toBeNull();
  });

  it('says so when the notes cannot be loaded', async () => {
    setup({ patch: (c) => (c.listNotes = async () => Promise.reject({ class: 'io', message: 'unreadable' })) });
    expect(await screen.findByText('Could not load notes')).toBeTruthy();
    expect(composer()).toBeTruthy();
  });
});

describe('Inspector notes', () => {
  function inspect(client: DocumentClient, id: string) {
    act(() => useApp.setState({ selectedId: id }));
    render(<ClientProvider client={client}><Inspector /></ClientProvider>);
  }

  it('places Notes after Tags and above Storage & integrity', async () => {
    inspect(createMockClient(), 'd_invoice');
    await loaded();
    const labels = screen.getAllByRole('region').map((r) => r.getAttribute('aria-label'));
    const at = labels.indexOf('Tags');
    expect(labels.slice(at, at + 3)).toEqual(['Tags', 'Notes', 'Storage and integrity']);
    expect(count()).toBe('2');
    expect(composer()).toBeTruthy();
  });

  it('starts a clean composer and editor for another document', async () => {
    inspect(createMockClient(), 'd_invoice');
    await loaded();
    draft('About the invoice');
    fireEvent.click(screen.getAllByRole('button', { name: 'Edit note' })[0]);
    expect(editor().value).toBe(EFT);

    act(() => useApp.setState({ selectedId: 'd_lease' }));
    await loaded(['Landlord verbally agreed to waive late fee for Jan 2027']);
    expect(composer().value).toBe('');
    noEditor();
    expect(count()).toBe('1');
  });

  it('shows the notes of a trashed document without the composer or note actions', async () => {
    const client = createMockClient();
    await client.trashDocuments({ documentIds: ['d_invoice'], mutationId: 'm_test_trash' });
    inspect(client, 'd_invoice');
    await loaded();
    expect(screen.getByRole('button', { name: 'Restore' })).toBeTruthy();
    expect(screen.queryByRole('textbox', { name: 'Add a note' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Edit note' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Delete note' })).toBeNull();
  });
});
