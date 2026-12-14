import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useApp } from '../app/state';
import { ClientProvider, createMockClient, emptyFilters, type DocumentClient } from '../client';
import { SettingsHost } from '../settings/SettingsHost';
import { InboxOrganizer } from './InboxOrganizer';

const initial = useApp.getState();

afterEach(() => {
  cleanup();
  useApp.setState(initial, true);
  vi.restoreAllMocks();
});

function renderOrganizer(
  client: DocumentClient,
  onClose = vi.fn(),
  props: Partial<Parameters<typeof InboxOrganizer>[0]> = {},
) {
  render(
    <ClientProvider client={client}>
      <InboxOrganizer onClose={onClose} {...props} />
    </ClientProvider>,
  );
  return { onClose };
}

describe('InboxOrganizer', () => {
  it('guides the user to AI settings when AI suggestions are off', async () => {
    const client = createMockClient();
    const { onClose } = renderOrganizer(client);

    expect(await screen.findByText('AI suggestions are currently off')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Open AI settings' }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(useApp.getState().settings).toBe('ai');
  });

  it('analyzes Inbox items, switches title language, edits a title, and applies selected', async () => {
    const client = createMockClient();
    const current = await client.getSettings();
    await client.updateSettings({ ...current, ai: { ...current.ai, provider: 'rules', titleLanguage: 'en' } });

    const { onClose } = renderOrganizer(client);

    // Wait for Inbox items to load and be ready.
    const list = await screen.findByRole('list', { name: 'Inbox suggestions' });
    expect(list.children.length).toBeGreaterThan(0);

    // Switch name language to Turkish and verify settings + re-analysis.
    const langSelect = screen.getByRole('combobox', { name: 'Name language' });
    fireEvent.change(langSelect, { target: { value: 'tr' } });
    await waitFor(async () => {
      expect((await client.getSettings()).ai.titleLanguage).toBe('tr');
    });

    // Wait until at least one row shows a Turkish explanatory suggestion from mockClient.
    const editButtons = await waitFor(() => {
      const suggestions = screen.getAllByRole('listitem');
      expect(suggestions.some((el) => /Fişi|Fatura|Sözleşme|Belgesi/.test(el.textContent ?? ''))).toBe(true);
      return screen.getAllByRole('button', { name: 'Edit' });
    });

    // Open inline editor for the first row and tweak its suggested title.
    fireEvent.click(editButtons[0]);
    const input = screen.getByRole<HTMLInputElement>('textbox', { name: /Suggested name for/ });
    fireEvent.change(input, { target: { value: '2026 Yılı Özel Evrak Özeti' } });

    // Apply all selected items — organizer auto-closes once no selectable items remain.
    const applyAll = screen.getByRole<HTMLButtonElement>('button', { name: /Apply all/ });
    expect(applyAll.disabled).toBe(false);
    fireEvent.click(applyAll);

    await waitFor(() => {
      expect(onClose).toHaveBeenCalledTimes(1);
    });
    expect(useApp.getState().toast?.message).toMatch(/Organized \d+ documents? from Inbox/);
  });

  it('reorganizes documents inside an existing folder and closes when finished', async () => {
    const client = createMockClient();
    const current = await client.getSettings();
    await client.updateSettings({ ...current, ai: { ...current.ai, provider: 'rules', titleLanguage: 'en' } });

    const { onClose } = renderOrganizer(client, vi.fn(), {
      scope: { kind: 'folder', id: 'f_home' },
      scopeLabel: 'Home',
    });

    expect(await screen.findByRole('heading', { name: 'Reorganize “Home” with AI' })).toBeTruthy();
    const list = await screen.findByRole('list', { name: 'Home suggestions' });
    expect(list.children.length).toBeGreaterThan(0);

    const applyAll = await waitFor(() => {
      const btn = screen.getByRole<HTMLButtonElement>('button', { name: /Apply all \(\d+\)/ });
      expect(btn.disabled).toBe(false);
      return btn;
    });
    fireEvent.click(applyAll);

    await waitFor(() => {
      expect(onClose).toHaveBeenCalledTimes(1);
    });
    expect(useApp.getState().toast?.message).toMatch(/Organized \d+ documents? in “Home”/);
  });

  it('shows a suggested date, and applies the row without it once removed', async () => {
    const client = createMockClient();
    const current = await client.getSettings();
    await client.updateSettings({ ...current, ai: { ...current.ai, provider: 'rules' } });
    const inbox = (await client.listDocuments({ scope: { kind: 'inbox' }, filters: emptyFilters(), sort: 'title', limit: 1 })).items[0];
    vi.spyOn(client, 'requestSuggestion').mockResolvedValue(undefined);
    vi.spyOn(client, 'getSuggestion').mockImplementation(async (id) => id !== inbox.id ? null : {
      id: 's_date', documentId: id, documentVersion: inbox.version, provider: 'rules', evidence: [],
      fields: [{ key: 'date', preselected: true, note: null, createNames: [], change: { op: 'setDate', date: { value: '2026-12-09', precision: 'day', source: 'document' } } }],
    });
    const review = vi.spyOn(client, 'reviewSuggestion');
    renderOrganizer(client, vi.fn(), { scope: { kind: 'inbox' } });

    // A date-only suggestion is shown right on the glance row and can be dismissed without opening Edit.
    const remove = await screen.findByRole('button', { name: `Do not set the date of ${inbox.title}` });
    expect(screen.getByText('Dec 9, 2026')).toBeTruthy();
    fireEvent.click(remove);
    const row = screen.getByRole('checkbox', { name: `Select ${inbox.title}` }).closest('[role=listitem]') as HTMLElement;
    fireEvent.click(within(row).getByRole('button', { name: 'Apply' }));
    await waitFor(() => expect(review).toHaveBeenCalledTimes(1));
    expect(review.mock.calls[0][0].acceptedKeys).not.toContain('date');
  });

  it('shows suggested new tags inline, lets you dismiss a tag at a glance, and filters by tag', async () => {
    const client = createMockClient();
    const current = await client.getSettings();
    await client.updateSettings({ ...current, ai: { ...current.ai, provider: 'rules' } });
    const docs = (await client.listDocuments({ scope: { kind: 'folder', id: 'f_home' }, filters: emptyFilters(), sort: 'title', limit: 20 })).items;
    const first = docs[0];
    vi.spyOn(client, 'requestSuggestion').mockResolvedValue(undefined);
    vi.spyOn(client, 'getSuggestion').mockImplementation(async (id) => id !== first.id ? null : {
      id: 's_tags',
      documentId: id,
      documentVersion: first.version,
      provider: 'rules',
      evidence: [],
      fields: [
        { key: 'title', preselected: true, note: null, createNames: [], change: { op: 'setTitle', title: 'Renamed Home Doc' } },
        { key: 'tags', preselected: true, note: null, createNames: ['warranty', 'appliance'], change: { op: 'addTags', tagIds: [] } },
      ],
    });

    renderOrganizer(client, vi.fn(), { scope: { kind: 'folder', id: 'f_home' }, scopeLabel: 'Home' });

    // Suggested new tags and the top "Creates ..." pill appear immediately at a glance.
    expect(await screen.findByText('+#warranty')).toBeTruthy();
    expect(screen.getByText('Creates 2 tags on apply')).toBeTruthy();

    // Filter by #warranty narrows the list cleanly.
    const filterInput = screen.getByRole('searchbox', { name: 'Filter files or tags' });
    fireEvent.change(filterInput, { target: { value: '#warranty' } });
    expect(screen.getAllByRole('listitem')).toHaveLength(1);

    // Dismissing #warranty inline updates the row and summary pill without opening Edit.
    fireEvent.click(screen.getByRole('button', { name: 'Remove suggested tag warranty' }));
    expect(screen.queryByText('+#warranty')).toBeNull();
    expect(screen.getByText('Creates 1 tag on apply')).toBeTruthy();
  });

  it('stops analyzing and shows No changes suggested when the queue finishes with no proposal', async () => {
    const client = createMockClient();
    const current = await client.getSettings();
    await client.updateSettings({ ...current, ai: { ...current.ai, provider: 'rules' } });
    vi.spyOn(client, 'requestSuggestion').mockResolvedValue(undefined);
    vi.spyOn(client, 'getSuggestion').mockResolvedValue(null);

    const { onClose } = renderOrganizer(client, vi.fn(), {
      scope: { kind: 'folder', id: 'f_home' },
      scopeLabel: 'Home',
    });

    const unchanged = await screen.findAllByText('No changes suggested');
    expect(unchanged.length).toBeGreaterThan(0);
    expect(onClose).not.toHaveBeenCalled();

    // Skipping every remaining unchanged row closes the dialog.
    for (const btn of screen.getAllByRole('button', { name: 'Skip' })) {
      fireEvent.click(btn);
    }
    await waitFor(() => {
      expect(onClose).toHaveBeenCalledTimes(1);
    });
  });
});

describe('Settings title language preference', () => {
  it('saves preferred suggested name language without disabling an active CLI provider', async () => {
    const client = createMockClient();
    await client.enableCliProvider({ cliPreset: 'claude', cliCommand: '' });
    act(() => useApp.setState({ settings: 'ai' }));
    render(
      <ClientProvider client={client}>
        <SettingsHost />
      </ClientProvider>,
    );

    const select = await screen.findByRole<HTMLSelectElement>('combobox', { name: /Suggested name language/ });
    fireEvent.change(select, { target: { value: 'tr' } });

    await waitFor(async () => {
      const stored = await client.getSettings();
      expect(stored.ai.titleLanguage).toBe('tr');
      expect(stored.ai.provider).toBe('cli');
      expect(stored.ai.disclosureAcceptedAt).not.toBeNull();
    });
  });
});
