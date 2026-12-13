import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useApp } from '../app/state';
import { ClientProvider, createMockClient, type DocumentClient } from '../client';
import { useReader } from '../reader/readerState';
import { Inspector } from './Inspector';

const initial = useApp.getState();

afterEach(() => {
  cleanup();
  useApp.setState(initial, true);
  useReader.setState({ views: {}, evidence: null });
});

function setup(id: string, patch?: (c: DocumentClient) => void) {
  const client = createMockClient();
  patch?.(client);
  act(() => useApp.setState({ selectedId: id }));
  render(
    <ClientProvider client={client}>
      <Inspector />
    </ClientProvider>,
  );
  return client;
}

const checkbox = (name: RegExp) => screen.getByRole<HTMLInputElement>('checkbox', { name });

describe('Inbox review', () => {
  it('applies the preselected fields, never the person, then toasts with Undo and advances', async () => {
    const client = setup('d_img4821');
    const review = vi.spyOn(client, 'reviewSuggestion');
    await screen.findByText('Suggested filing');
    expect(checkbox(/^Rename to/).checked).toBe(true);
    expect(checkbox(/^Person/).checked).toBe(false);
    expect(screen.getByText('Confirm name on receipt before linking')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Apply selected' }));
    await waitFor(() => expect(useApp.getState().selectedId).toBe('d_scan0094'));
    expect(review).toHaveBeenCalledWith(expect.objectContaining({
      suggestionId: 's_img4821', expectedVersion: 1, acceptedKeys: ['title', 'category', 'folder', 'tags'], edits: [], markReviewed: true,
    }));
    expect(useApp.getState().toast).toMatchObject({ message: 'Filed "Oak desk receipt" from Inbox', undoId: expect.any(String) });
    await waitFor(() => expect(useReader.getState().evidence?.documentId).toBe('d_scan0094'));
  });

  it('points to AI settings from an unsuggested Inbox document only while suggestions are off', async () => {
    setup('d_img4821', (c) => {
      c.getSuggestion = async () => null;
    });
    await screen.findByText('In the Inbox, with no suggested filing.');
    fireEvent.click(await screen.findByRole('button', { name: /Settings → AI suggestions/ }));
    expect(useApp.getState().settings).toBe('ai');

    cleanup();
    setup('d_img4821', (c) => {
      c.getSuggestion = async () => null;
      const get = c.getSettings.bind(c);
      c.getSettings = async () => {
        const s = await get();
        return { ...s, ai: { ...s.ai, provider: 'rules' } };
      };
    });
    await screen.findByText('In the Inbox, with no suggested filing.');
    await new Promise((r) => setTimeout(r, 30)); // settings have loaded by now
    expect(screen.queryByRole('button', { name: /Settings → AI suggestions/ })).toBeNull();
  });

  it('never preselects a person even when the proposal asks to', async () => {
    setup('d_img4821', (c) => {
      const get = c.getSuggestion.bind(c);
      c.getSuggestion = async (id) => {
        const s = await get(id);
        return s && { ...s, fields: s.fields.map((f) => ({ ...f, preselected: true })) };
      };
    });
    await screen.findByText('Suggested filing');
    expect(checkbox(/^Person/).checked).toBe(false);
    expect(checkbox(/^Tags/).checked).toBe(true);
  });

  it('sends a changed value as an edit alongside its checked key', async () => {
    const client = setup('d_img4821');
    const review = vi.spyOn(client, 'reviewSuggestion');
    await screen.findByText('Suggested filing');
    fireEvent.click(screen.getByRole('button', { name: 'Change Rename to' }));
    const input = screen.getByRole('textbox', { name: 'New title' });
    fireEvent.change(input, { target: { value: 'Desk receipt' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(screen.getByText('Desk receipt')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Apply selected' }));
    await waitFor(() => expect(review).toHaveBeenCalled());
    expect(review.mock.calls[0][0]).toMatchObject({
      acceptedKeys: ['title', 'category', 'folder', 'tags'],
      edits: [{ op: 'setTitle', title: 'Desk receipt' }],
    });
  });

  it('keep sends no keys and marks reviewed; skip leaves it in the Inbox; after the last item it returns', async () => {
    const client = setup('d_img4821');
    const review = vi.spyOn(client, 'reviewSuggestion');
    await screen.findByText('Suggested filing');
    fireEvent.click(screen.getByRole('button', { name: 'Keep in library as-is' }));
    await waitFor(() => expect(useApp.getState().selectedId).toBe('d_scan0094'));
    expect(review.mock.calls[0][0]).toMatchObject({ acceptedKeys: [], edits: [], markReviewed: true });

    fireEvent.click(await screen.findByRole('button', { name: 'Skip for now' }));
    await waitFor(() => expect(useApp.getState().selectedId).toBeNull()); // back where it started
    expect(review.mock.calls[1][0]).toMatchObject({ suggestionId: 's_scan0094', acceptedKeys: [], markReviewed: false });
    expect((await client.getDocument('d_scan0094')).reviewState).toBe('inbox');
    expect(useApp.getState().scope).toEqual({ kind: 'library' });
  });

  it('renders existing and new suggested tags as distinct pills without literal (new) suffixes', async () => {
    setup('d_img4821', (c) => {
      const get = c.getSuggestion.bind(c);
      c.getSuggestion = async (id) => {
        const s = await get(id);
        if (!s) return s;
        return {
          ...s,
          fields: [
            ...s.fields.filter((f) => f.key !== 'tags'),
            {
              key: 'tags',
              change: { op: 'addTags', tagIds: ['t_rent'] },
              preselected: true,
              note: 'Creates new tags',
              createNames: ['Canada', 'passport request'],
            },
          ],
        };
      };
    });
    await screen.findByText('Suggested filing');
    expect(await screen.findByText('Rent')).toBeTruthy();
    expect(screen.getByText('Canada')).toBeTruthy();
    expect(screen.getByText('passport request')).toBeTruthy();
    expect(document.querySelectorAll('.insp-tag-pill.is-new')).toHaveLength(2);
  });

  it('offers one-click Apply all when some suggestions start unchecked, still excluding unchecked people', async () => {
    const client = setup('d_img4821', (c) => {
      const get = c.getSuggestion.bind(c);
      c.getSuggestion = async (id) => {
        const s = await get(id);
        if (!s) return s;
        return {
          ...s,
          fields: s.fields.map((f) => (f.key === 'tags' ? { ...f, preselected: false } : f)),
        };
      };
    });
    const review = vi.spyOn(client, 'reviewSuggestion');
    await screen.findByText('Suggested filing');
    expect(checkbox(/^Tags/).checked).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Apply all (4)' }));
    await waitFor(() => expect(review).toHaveBeenCalled());
    expect(review.mock.calls[0][0]).toMatchObject({
      acceptedKeys: ['title', 'category', 'folder', 'tags'],
      markReviewed: true,
    });
  });

  it('lets the user pick individual existing and new suggested tags instead of all-or-nothing', async () => {
    const client = setup('d_img4821', (c) => {
      const get = c.getSuggestion.bind(c);
      c.getSuggestion = async (id) => {
        const s = await get(id);
        if (!s) return s;
        return {
          ...s,
          fields: [
            ...s.fields.filter((f) => f.key !== 'tags'),
            {
              key: 'tags',
              change: { op: 'addTags', tagIds: ['t_rent'] },
              preselected: false,
              note: 'Creates new tags',
              createNames: ['Canada', 'passport request'],
            },
          ],
        };
      };
    });
    const saveTag = vi.spyOn(client, 'saveTag');
    const review = vi.spyOn(client, 'reviewSuggestion');
    await screen.findByText('Suggested filing');
    expect(checkbox(/^Tags/).checked).toBe(false);

    // Pick only Rent and Canada, leaving "passport request" unselected
    fireEvent.click(await screen.findByRole('button', { name: 'Rent' }));
    fireEvent.click(screen.getByRole('button', { name: /^Canada/ }));
    expect(checkbox(/^Tags/).checked).toBe(true);
    expect(screen.getByText(/2 of 3/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Apply selected' }));
    await waitFor(() => expect(review).toHaveBeenCalled());
    expect(saveTag).toHaveBeenCalledTimes(1);
    expect(saveTag).toHaveBeenCalledWith({ name: 'Canada' });
    const createdId = (await saveTag.mock.results[0].value).id;
    expect(review.mock.calls[0][0].edits).toEqual([{ op: 'addTags', tagIds: ['t_rent', createdId] }]);
  });

  it('on a version conflict reloads the suggestion and asks again', async () => {
    const client = setup('d_img4821');
    const current = { ...(await client.getDocument('d_img4821')), version: 4 };
    vi.spyOn(client, 'reviewSuggestion').mockResolvedValueOnce({ status: 'conflict', current });
    const getSuggestion = vi.spyOn(client, 'getSuggestion');
    await screen.findByText('Suggested filing');
    fireEvent.click(checkbox(/^Tags/)); // a choice that the reload resets

    fireEvent.click(screen.getByRole('button', { name: 'Apply selected' }));
    expect(await screen.findByText(/changed elsewhere/)).toBeTruthy();
    expect(getSuggestion).toHaveBeenCalled();
    expect(checkbox(/^Tags/).checked).toBe(true);
    expect(useApp.getState().selectedId).toBe('d_img4821');
    expect(useApp.getState().toast).toBeNull();
  });
});

describe('Inspector edits', () => {
  it('saves against the shown version and toasts with Undo', async () => {
    const client = setup('d_lease');
    const update = vi.spyOn(client, 'updateDocument');
    fireEvent.click(await screen.findByRole('button', { name: 'Remove tag Rent' }));
    await waitFor(() => expect(useApp.getState().toast?.message).toBe('Removed tag "Rent"'));
    expect(update).toHaveBeenCalledWith({
      documentId: 'd_lease', expectedVersion: 1, changes: [{ op: 'removeTags', tagIds: ['t_rent'] }], mutationId: expect.any(String),
    });
    expect(useApp.getState().toast?.undoId).toEqual(expect.any(String));

    const title = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Title' });
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Remove tag Rent' })).toBeNull());
    fireEvent.change(title, { target: { value: 'Lease 2026' } });
    fireEvent.blur(title);
    await waitFor(() => expect(update).toHaveBeenCalledTimes(2));
    expect(update.mock.calls[1][0]).toMatchObject({ expectedVersion: 2, changes: [{ op: 'setTitle', title: 'Lease 2026' }] });
  });

  it('on conflict shows the current record and says so instead of overwriting', async () => {
    const client = setup('d_lease');
    const current = { ...(await client.getDocument('d_lease')), title: 'Lease (edited elsewhere)', version: 7 };
    vi.spyOn(client, 'updateDocument').mockResolvedValueOnce({ status: 'conflict', current });
    const title = await screen.findByRole<HTMLTextAreaElement>('textbox', { name: 'Title' });
    fireEvent.change(title, { target: { value: 'Mine' } });
    fireEvent.blur(title);
    await waitFor(() => expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Title' }).value).toBe('Lease (edited elsewhere)'));
    expect(useApp.getState().toast?.message).toMatch(/changed elsewhere/);
    expect(useApp.getState().toast?.undoId).toBeUndefined();
  });

  it('creates a person from the People menu and links them', async () => {
    const client = setup('d_lease');
    const update = vi.spyOn(client, 'updateDocument');
    fireEvent.click(await screen.findByRole('button', { name: 'Add person' }));
    fireEvent.change(screen.getByPlaceholderText('Find or add a person…'), { target: { value: 'Deniz Arslan' } });
    fireEvent.click(screen.getByText('Create “Deniz Arslan”'));
    await waitFor(() => expect(useApp.getState().toast?.message).toBe('Linked Deniz Arslan'));
    const created = (await client.getSidebar()).people.find((p) => p.name === 'Deniz Arslan')!;
    expect(update.mock.calls[0][0].changes).toEqual([{ op: 'addPeople', people: [{ personId: created.id, role: null }] }]);
  });

  it('offers Restore and a confirmed permanent delete for a trashed document', async () => {
    const client = createMockClient();
    await client.trashDocuments({ documentIds: ['d_lease'], mutationId: 'm_test_trash' });
    act(() => useApp.setState({ selectedId: 'd_lease' }));
    render(<ClientProvider client={client}><Inspector /></ClientProvider>);
    const purge = vi.spyOn(client, 'purgeDocuments');
    fireEvent.click(await screen.findByRole('button', { name: 'Delete permanently' }));
    expect(purge).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'Move to trash' })).toBeNull();
    const dialog = screen.getByRole('dialog', { name: 'Delete 1 file permanently?' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete permanently' }));
    await waitFor(() => expect(purge).toHaveBeenCalledWith({ documentIds: ['d_lease'], mutationId: expect.any(String) }));
    await waitFor(() => expect(useApp.getState().selectedId).toBeNull());
  });

  it('shows Mark as reviewed for an Inbox item without a suggestion', async () => {
    const client = setup('d_img4821', (c) => (c.getSuggestion = async () => null));
    const update = vi.spyOn(client, 'updateDocument');
    fireEvent.click(await screen.findByRole('button', { name: 'Mark as reviewed' }));
    await waitFor(() => expect(update.mock.calls[0]?.[0].changes).toEqual([{ op: 'setReviewState', reviewState: 'reviewed' }]));
  });
});
