import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { applyTheme, useApp } from '../app/state';
import { ClientProvider, createMockClient, emptyFilters, type DocumentClient, type HomeSummary } from '../client';
import { ImportHost } from '../import/ImportHost';
import { HomeView } from './HomeView';

const initial = useApp.getState();

afterEach(() => {
  cleanup();
  localStorage.clear();
  useApp.setState(initial, true);
  vi.restoreAllMocks();
});

function setup(client: DocumentClient = createMockClient()) {
  const res = render(
    <ClientProvider client={client}>
      <HomeView />
      <ImportHost />
    </ClientProvider>,
  );
  return { client, ...res };
}

describe('HomeView', () => {
  it('renders Editorial Header, Horizon Strip, and quick-capture buttons in Vellum and Slate themes', async () => {
    act(() => {
      useApp.getState().setTheme('vellum');
      applyTheme('vellum');
    });
    const { client, container } = setup();
    const pickSpy = vi.spyOn(client, 'pickImportPaths').mockResolvedValue([]);

    expect(await screen.findByRole('heading', { level: 1, name: /^Good (morning|afternoon|evening)$/ })).toBeTruthy();
    expect(await screen.findByText(/10 documents · .* local · All originals preserved/)).toBeTruthy();

    expect(screen.getByRole('button', { name: 'Scan' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Scan receipt' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Phone capture' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Add files' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Customize' })).toBeTruthy();

    // Horizon Strip cells
    const overview = screen.getByRole('region', { name: 'Library overview' });
    expect(within(overview).getByText('Waiting in Inbox')).toBeTruthy();
    expect(within(overview).getByText('Added This Month')).toBeTruthy();
    expect(within(overview).getByText('Storage & Index')).toBeTruthy();
    expect(within(overview).getByText('100% indexed')).toBeTruthy();
    expect(within(overview).getByText('Vault & Intakes')).toBeTruthy();

    // Quick-capture Add menu & Scan buttons invoke picker / flow
    fireEvent.click(screen.getByRole('button', { name: 'Add files' }));
    fireEvent.click(screen.getByRole('menuitem', { name: /Files…/ }));
    await waitFor(() => expect(pickSpy).toHaveBeenCalledWith('files'));

    fireEvent.click(screen.getByRole('button', { name: 'Scan' }));
    await waitFor(() => expect(pickSpy).toHaveBeenCalledWith('images'));

    fireEvent.click(screen.getByRole('button', { name: 'Scan receipt' }));
    await waitFor(() => expect(pickSpy).toHaveBeenCalledWith('receipt'));

    // No large thumbnails in Home document rows
    const desk = await screen.findByRole('list', { name: 'Document desk items' });
    expect(desk.querySelectorAll('img')).toHaveLength(0);
    expect(desk.querySelectorAll('svg.home-emblem').length).toBeGreaterThan(0);

    // Slate theme switches cleanly
    act(() => {
      useApp.getState().setTheme('slate');
      applyTheme('slate');
    });
    expect(document.documentElement.dataset.theme).toBe('slate');
    expect(container.querySelector('.home-root')).toBeTruthy();
  });

  it('opens InboxOrganizer from Horizon Strip when inboxCount > 0, and switches to Needs Review on attention pill click', async () => {
    const mock = createMockClient();
    const baseSummary = await mock.getHomeSummary();
    const lockedDoc = { ...baseSummary.needsReviewItems[0], flags: ['needsPassword'] as const };
    const summaryWithAttention: HomeSummary = {
      ...baseSummary,
      indexedCount: 8,
      pendingJobs: 2,
      attention: { ...baseSummary.attention, needsPassword: 1, totalFlaggedDocs: 1 },
      needsReviewItems: [{ ...lockedDoc, flags: ['needsPassword'] }, ...baseSummary.needsReviewItems.slice(1)],
    };
    const client: DocumentClient = {
      ...mock,
      getHomeSummary: async () => summaryWithAttention,
    };

    setup(client);
    const overview = await screen.findByRole('region', { name: 'Library overview' });
    expect(await within(overview).findByText('8/10 indexed · 2 pending')).toBeTruthy();

    const attentionPill = await within(overview).findByRole('button', { name: '1 locked' });
    fireEvent.click(attentionPill);

    const reviewTab = screen.getByRole('tab', { name: /Needs Review/ });
    expect(reviewTab.getAttribute('aria-selected')).toBe('true');
    const desk = await screen.findByRole('list', { name: 'Document desk items' });
    expect(within(desk).getByRole('button', { name: 'Unlock' })).toBeTruthy();

    // Organize with AI opens full-canvas InboxOrganizer mode when inboxCount > 0
    fireEvent.click(within(overview).getByRole('button', { name: 'Organize with AI →' }));
    expect(useApp.getState().view).toBe('library');
    expect(useApp.getState().scope).toEqual({ kind: 'inbox' });
    expect(useApp.getState().organizing).toEqual({ scope: { kind: 'inbox' }, label: undefined });
  });

  it('navigates to Inbox when inboxCount === 0 on Organize with AI click', async () => {
    const mock = createMockClient();
    const baseSummary = await mock.getHomeSummary();
    const client: DocumentClient = {
      ...mock,
      getHomeSummary: async () => ({ ...baseSummary, inboxCount: 0, needsReviewCount: 0, needsReviewItems: [] }),
    };

    setup(client);
    const overview = await screen.findByRole('region', { name: 'Library overview' });
    await waitFor(() => expect(within(overview).getByText('0')).toBeTruthy());
    fireEvent.click(within(overview).getByRole('button', { name: 'Organize with AI →' }));

    expect(useApp.getState().view).toBe('library');
    expect(useApp.getState().scope).toEqual({ kind: 'inbox' });
  });

  it('switches Document Desk tabs, toggles Added / Doc date on Recent, stars, and opens documents in Reader', async () => {
    const { client } = setup();
    const listSpy = vi.spyOn(client, 'listDocuments');
    const updateSpy = vi.spyOn(client, 'updateDocument');

    const desk = await screen.findByRole('list', { name: 'Document desk items' });
    expect(within(desk).getAllByRole('listitem')).toHaveLength(6);

    // Recent defaults to recentlyAdded ('Added')
    const addedBtn = screen.getByRole('button', { name: 'Added' });
    const docDateBtn = screen.getByRole('button', { name: 'Doc date' });
    expect(addedBtn.getAttribute('aria-pressed')).toBe('true');
    expect(docDateBtn.getAttribute('aria-pressed')).toBe('false');

    fireEvent.click(docDateBtn);
    await waitFor(() => {
      expect(docDateBtn.getAttribute('aria-pressed')).toBe('true');
      expect(listSpy).toHaveBeenCalledWith(
        expect.objectContaining({ scope: { kind: 'recent' }, sort: 'newest', limit: 6 }),
      );
    });

    // Inline star toggle works
    const starBtn = within(desk).getAllByRole('button', { name: /star/i })[0];
    fireEvent.click(starBtn);
    await waitFor(() => expect(updateSpy).toHaveBeenCalledTimes(1));

    // Clicking a row opens it in Reader overlay
    const rowBtn = within(desk).getAllByRole('button')[0];
    const docId = rowBtn.getAttribute('data-doc-id');
    expect(docId).toBeTruthy();
    fireEvent.click(rowBtn);
    expect(useApp.getState().selectedId).toBe(docId);
    expect(useApp.getState().readerOpen).toBe(true);

    // Switching to Starred tab hides Recent sort toggle and shows starred items
    fireEvent.click(screen.getByRole('tab', { name: 'Starred' }));
    expect(screen.queryByRole('group', { name: 'Recent sort order' })).toBeNull();
    expect(await screen.findByRole('button', { name: /^Apartment lease/ })).toBeTruthy();

    // Open Library navigates to the current tab scope
    fireEvent.click(screen.getByRole('button', { name: 'Open Library →' }));
    expect(useApp.getState().view).toBe('library');
    expect(useApp.getState().scope).toEqual({ kind: 'starred' });
  });

  it('shows explicit empty states for empty vault and empty desk tabs', async () => {
    const mock = createMockClient();
    const emptySummary: HomeSummary = {
      documentCount: 0,
      totalBytes: 0,
      inboxCount: 0,
      unfiledCount: 0,
      starredCount: 0,
      indexedCount: 0,
      pendingJobs: 0,
      addedThisMonth: 0,
      addedLastMonth: 0,
      needsReviewCount: 0,
      attention: { needsPassword: 0, poorScan: 0, ocrUnavailable: 0, failedJobs: 0, totalFlaggedDocs: 0 },
      categories: [],
      activity: [],
      needsReviewItems: [],
    };
    const client: DocumentClient = {
      ...mock,
      getHomeSummary: async () => emptySummary,
      listDocuments: async () => ({ items: [], total: 0, nextCursor: null }),
    };

    setup(client);
    expect(await screen.findByText('Start your library')).toBeTruthy();
    expect(screen.getAllByRole('button', { name: 'Add files' }).length).toBeGreaterThanOrEqual(2);

    fireEvent.click(screen.getByRole('tab', { name: 'Starred' }));
    expect(await screen.findByText('No starred documents yet')).toBeTruthy();

    fireEvent.click(screen.getByRole('tab', { name: 'Needs Review' }));
    expect(await screen.findByText('Inbox and attention queue are clear')).toBeTruthy();
  });

  it('toggles Upcoming & Reminders collapse state', async () => {
    setup();
    const toggle = await screen.findByRole('button', { name: /Upcoming & Reminders/ });
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByText('No deadlines or renewal cutoffs tracked yet')).toBeTruthy();

    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByText('No deadlines or renewal cutoffs tracked yet')).toBeNull();
  });

  it('renders Library Pulse Mix (with click-to-filter) and Activity 12-month chart with Added / Doc date toggle', async () => {
    setup();
    const pulse = await screen.findByRole('region', { name: 'Library pulse' });

    // Mix tab: click a category segment -> Filter Library -> openLibraryWithFilters
    const contractSeg = await within(pulse).findByRole('button', { name: /^Contract: 1 document/ });
    fireEvent.click(contractSeg);
    expect(within(pulse).getByText(/1 doc/)).toBeTruthy();

    fireEvent.click(within(pulse).getByRole('button', { name: 'Filter Library →' }));
    expect(useApp.getState().view).toBe('library');
    expect(useApp.getState().filters).toEqual({ ...emptyFilters(), categoryIds: ['c_contract'] });

    // Activity tab: 12-month chart and Added / Doc date metric toggle
    fireEvent.click(within(pulse).getByRole('tab', { name: 'Activity' }));
    expect(within(pulse).getByRole('img', { name: '12-month filing activity' })).toBeTruthy();

    const monthBars = within(pulse).getAllByRole('button', { name: /\d+ documents?$/ });
    expect(monthBars).toHaveLength(12);
    fireEvent.click(monthBars[11]);
    expect(within(pulse).getByText(/:\s*\d+ docs/)).toBeTruthy();

    const metricGroup = within(pulse).getByRole('group', { name: 'Activity metric' });
    const docDateMetric = within(metricGroup).getByRole('button', { name: 'Doc date' });
    fireEvent.click(docDateMetric);
    expect(docDateMetric.getAttribute('aria-pressed')).toBe('true');
  });

  it('navigates from Household & Quick Jump and opens exact Settings sections from Vault & Live Intakes', async () => {
    setup();

    const household = await screen.findByRole('region', { name: 'Household and quick jump' });
    fireEvent.click(await within(household).findByRole('button', { name: /^Ada Kaya/ }));
    expect(useApp.getState().view).toBe('library');
    expect(useApp.getState().scope).toEqual({ kind: 'person', id: 'p_ada' });

    act(() => useApp.getState().setView('home'));
    fireEvent.click(within(household).getByRole('button', { name: /^Home/ }));
    expect(useApp.getState().scope).toEqual({ kind: 'folder', id: 'f_home' });

    act(() => useApp.getState().setView('home'));
    fireEvent.click(within(household).getByRole('button', { name: /^Tax 2026/ }));
    expect(useApp.getState().scope).toEqual({ kind: 'savedView', id: 'v_tax_2026' });

    const vault = screen.getByRole('region', { name: 'Vault and live intakes' });
    fireEvent.click(within(vault).getByRole('button', { name: /Encrypted Backup/ }));
    expect(useApp.getState().settings).toBe('backup');

    fireEvent.click(within(vault).getByRole('button', { name: /Gmail Intake/ }));
    expect(useApp.getState().settings).toBe('mail');

    fireEvent.click(within(vault).getByRole('button', { name: /Telegram Bot/ }));
    expect(useApp.getState().settings).toBe('telegram');

    fireEvent.click(within(vault).getByRole('button', { name: /Watch Folder/ }));
    expect(useApp.getState().settings).toBe('import');
  });

  it('persists Customize widget visibility in localStorage and closes popover on Escape / outside click', async () => {
    const first = setup();
    await screen.findByRole('region', { name: 'Library pulse' });

    const customizeBtn = screen.getByRole('button', { name: 'Customize' });
    fireEvent.click(customizeBtn);
    const popover = screen.getByRole('dialog', { name: 'Customize home widgets' });

    fireEvent.click(within(popover).getByLabelText('Library Pulse'));
    fireEvent.click(within(popover).getByLabelText('Vault & Live Intakes'));

    expect(screen.queryByRole('region', { name: 'Library pulse' })).toBeNull();
    expect(screen.queryByRole('region', { name: 'Vault and live intakes' })).toBeNull();
    expect(JSON.parse(localStorage.getItem('folio.homeWidgets') ?? '{}')).toEqual({
      pulse: false,
      upcoming: true,
      household: true,
      vault: false,
    });

    // Escape closes popover
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: 'Customize home widgets' })).toBeNull();

    // Outside click closes popover
    fireEvent.click(customizeBtn);
    expect(screen.getByRole('dialog', { name: 'Customize home widgets' })).toBeTruthy();
    fireEvent.mouseDown(document.body);
    expect(screen.queryByRole('dialog', { name: 'Customize home widgets' })).toBeNull();

    // Persisted across remount
    first.unmount();
    setup();
    await screen.findByRole('region', { name: 'Household and quick jump' });
    expect(screen.queryByRole('region', { name: 'Library pulse' })).toBeNull();
    expect(screen.queryByRole('region', { name: 'Vault and live intakes' })).toBeNull();
  });
});
