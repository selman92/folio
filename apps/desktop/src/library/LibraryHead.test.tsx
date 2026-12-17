import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useApp } from '../app/state';
import { ClientProvider, createMockClient, emptyFilters, useCatalog, type DocumentClient, type Scope, type SortOrder } from '../client';
import { LibraryHead } from './LibraryHead';

const initial = useApp.getState();

afterEach(() => {
  cleanup();
  useApp.setState(initial, true);
  localStorage.removeItem('folio.pinnedItems');
  vi.restoreAllMocks();
});

/** The mock starts with AI suggestions Off; its seeded suggestions come from basic rules. */
async function rulesClient() {
  const client = createMockClient();
  const s = await client.getSettings();
  await client.updateSettings({ ...s, ai: { ...s.ai, provider: 'rules' } });
  return client;
}

function Harness({ searching = false, sort, onSort }: { searching?: boolean; sort: SortOrder; onSort: (s: SortOrder) => void }) {
  const catalog = useCatalog();
  return <LibraryHead catalog={catalog} count={10} searching={searching} sort={sort} onSort={onSort} />;
}

function renderHead(props: { searching?: boolean; sort?: SortOrder; onSort?: (s: SortOrder) => void } = {}) {
  const onSort = props.onSort ?? vi.fn();
  const sort = props.sort ?? useApp.getState().sort;
  const client = createMockClient();
  const view = render(
    <ClientProvider client={client}>
      <Harness searching={props.searching} sort={sort} onSort={onSort} />
    </ClientProvider>,
  );
  return { onSort, ...view };
}

describe('LibraryHead Recent sort toggle', () => {
  it('renders Added / Date toggle on Recent scope when not searching and syncs aria-pressed with sort', () => {
    act(() => useApp.getState().setScope({ kind: 'recent' }));
    const onSort = vi.fn();
    const { rerender } = renderHead({ sort: 'recentlyAdded', onSort });

    const group = screen.getByRole('group', { name: 'Recent sort order' });
    const addedBtn = within(group).getByRole('button', { name: 'Added' });
    const dateBtn = within(group).getByRole('button', { name: 'Date' });

    expect(addedBtn.getAttribute('aria-pressed')).toBe('true');
    expect(dateBtn.getAttribute('aria-pressed')).toBe('false');

    fireEvent.click(dateBtn);
    expect(onSort).toHaveBeenCalledWith('newest');

    rerender(
      <ClientProvider client={createMockClient()}>
        <Harness sort="newest" onSort={onSort} />
      </ClientProvider>,
    );

    const updatedGroup = screen.getByRole('group', { name: 'Recent sort order' });
    expect(within(updatedGroup).getByRole('button', { name: 'Added' }).getAttribute('aria-pressed')).toBe('false');
    expect(within(updatedGroup).getByRole('button', { name: 'Date' }).getAttribute('aria-pressed')).toBe('true');

    fireEvent.click(within(updatedGroup).getByRole('button', { name: 'Added' }));
    expect(onSort).toHaveBeenCalledWith('recentlyAdded');
  });

  it('omits the Recent sort toggle when searching on Recent scope', () => {
    act(() => useApp.getState().setScope({ kind: 'recent' }));
    renderHead({ searching: true, sort: 'relevance' });

    expect(screen.queryByRole('group', { name: 'Recent sort order' })).toBeNull();
  });

  it.each<Scope>([
    { kind: 'library' },
    { kind: 'inbox' },
    { kind: 'starred' },
    { kind: 'trash' },
    { kind: 'folder', id: 'f_home' },
    { kind: 'category', id: 'c_contract' },
    { kind: 'person', id: 'p_ada' },
    { kind: 'savedView', id: 'v_tax' },
  ])('omits the Recent sort toggle on non-Recent scope ($kind)', (scope) => {
    act(() => useApp.getState().setScope(scope));
    renderHead({ sort: useApp.getState().sort });

    expect(screen.queryByRole('group', { name: 'Recent sort order' })).toBeNull();
  });
});

describe('LibraryHead filters toggle and constraints', () => {
  it('has no inline Folders / Categories switcher or quick chips', async () => {
    act(() => useApp.getState().setScope({ kind: 'library' }));
    renderHead();
    expect(await screen.findByRole('heading', { name: /Library/ })).toBeTruthy();
    expect(screen.queryByRole('tablist')).toBeNull();
    expect(screen.queryByRole('tab')).toBeNull();
    expect(screen.queryByRole('group', { name: 'Folder' })).toBeNull();
    expect(screen.queryByRole('group', { name: 'Category' })).toBeNull();
  });

  it('toggles the Filters panel and reflects it in aria-expanded', () => {
    act(() => useApp.setState({ filtersOpen: false }));
    renderHead();
    const toggle = screen.getByRole('button', { name: 'Filters' });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(toggle.getAttribute('aria-controls')).toBe('lib-filters');

    fireEvent.click(toggle);
    expect(useApp.getState().filtersOpen).toBe(true);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');

    fireEvent.click(toggle);
    expect(useApp.getState().filtersOpen).toBe(false);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
  });

  it('shows the active count and removable constraints with Clear filters and Save as view only when filtered', async () => {
    renderHead();
    expect(screen.queryByRole('button', { name: 'Clear filters' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Save as view' })).toBeNull();

    act(() =>
      useApp.getState().setFilters({ ...emptyFilters(), folderIds: ['f_home'], tagIds: ['t_rent'], dateFrom: '2026-01-01', dateTo: null }),
    );
    const toggle = screen.getByRole('button', { name: 'Filters, 3 active' });
    expect(toggle.className).toContain('is-active');
    expect(toggle.textContent).toBe('Filters3');
    expect(await screen.findByRole('button', { name: 'Remove filter Home' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Save as view' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Remove filter Home' }));
    expect(useApp.getState().filters.folderIds).toEqual([]);
    expect(screen.getByRole('button', { name: 'Filters, 2 active' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
    expect(useApp.getState().filters).toEqual(emptyFilters());
    expect(screen.getByRole('button', { name: 'Filters' }).className).not.toContain('is-active');
    expect(screen.queryByRole('button', { name: 'Clear filters' })).toBeNull();
  });
});

describe('LibraryHead batch apply all AI suggestions', () => {
  it('shows Apply suggestions with live count in Inbox, confirms, applies in one batch with Undo', async () => {
    const client = await rulesClient();
    act(() => {
      useApp.getState().setScope({ kind: 'inbox' });
      useApp.setState({ layout: 'list' });
    });
    const spy = vi.spyOn(client, 'applyInboxSuggestions');
    render(
      <ClientProvider client={client}>
        <Harness sort="newest" onSort={vi.fn()} />
      </ClientProvider>,
    );

    // Seed mockClient has 2 Inbox docs with ready pending suggestions.
    const btn = await screen.findByRole('button', { name: 'Apply suggestions (2)' });

    fireEvent.click(btn);
    const dialog = screen.getByRole('dialog', { name: 'Apply suggestions to 2 documents?' });

    // Confirming applies the batch and shows an Undoable toast.
    fireEvent.click(within(dialog).getByRole('button', { name: 'Apply to 2 documents' }));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(useApp.getState().toast?.message).toBe('Applied suggestions to 2 documents');
    expect(useApp.getState().toast?.undoId).toBeTruthy();
  });

  it('also shows Apply suggestions in Split layout on Inbox, and hides it outside Inbox', async () => {
    const client = await rulesClient();
    act(() => {
      useApp.getState().setScope({ kind: 'inbox' });
      useApp.setState({ layout: 'split' });
    });
    const { rerender } = render(
      <ClientProvider client={client}>
        <Harness sort="newest" onSort={vi.fn()} />
      </ClientProvider>,
    );
    expect(await screen.findByRole('button', { name: /Apply suggestions/ })).toBeTruthy();

    act(() => useApp.getState().setScope({ kind: 'library' }));
    rerender(
      <ClientProvider client={client}>
        <Harness sort="newest" onSort={vi.fn()} />
      </ClientProvider>,
    );
    expect(screen.queryByRole('button', { name: /Apply suggestions/ })).toBeNull();
  });

  it('hides Apply suggestions while AI suggestions are Off, and while a search or filters hide its documents', async () => {
    act(() => {
      useApp.getState().setScope({ kind: 'inbox' });
      useApp.setState({ layout: 'list' });
    });
    const off = render(
      <ClientProvider client={createMockClient()}>
        <Harness sort="newest" onSort={vi.fn()} />
      </ClientProvider>,
    );
    await screen.findByRole('button', { name: 'Organize with AI' });
    expect(screen.queryByRole('button', { name: /Apply suggestions/ })).toBeNull();
    off.unmount();

    const client = await rulesClient();
    const { rerender } = render(
      <ClientProvider client={client}>
        <Harness sort="newest" onSort={vi.fn()} />
      </ClientProvider>,
    );
    await screen.findByRole('button', { name: /Apply suggestions/ });
    rerender(
      <ClientProvider client={client}>
        <Harness searching sort="relevance" onSort={vi.fn()} />
      </ClientProvider>,
    );
    expect(screen.queryByRole('button', { name: /Apply suggestions/ })).toBeNull();

    act(() => useApp.getState().setFilters({ ...emptyFilters(), tagIds: ['t_rent'] }));
    rerender(
      <ClientProvider client={client}>
        <Harness sort="newest" onSort={vi.fn()} />
      </ClientProvider>,
    );
    expect(screen.queryByRole('button', { name: /Apply suggestions/ })).toBeNull();
  });
});

function renderWith(client: DocumentClient, props: { searching?: boolean } = {}) {
  return render(
    <ClientProvider client={client}>
      <Harness searching={props.searching} sort="newest" onSort={vi.fn()} />
    </ClientProvider>,
  );
}

describe('LibraryHead pin toggle', () => {
  it('pins and unpins the folder on screen with a toast, reflecting the state in the button', async () => {
    act(() => {
      useApp.getState().setScope({ kind: 'folder', id: 'f_home' });
      useApp.setState({ layout: 'list' });
    });
    renderWith(createMockClient());
    const pin = await screen.findByRole('button', { name: 'Pin Home to sidebar' });
    expect(pin.getAttribute('aria-pressed')).toBe('false');
    expect(pin.textContent).toBe('Pin');

    fireEvent.click(pin);
    expect(useApp.getState().pinnedItems).toEqual([{ kind: 'folder', id: 'f_home' }]);
    expect(useApp.getState().toast?.message).toBe('Pinned “Home” to sidebar');
    const unpin = screen.getByRole('button', { name: 'Unpin Home from sidebar' });
    expect(unpin.getAttribute('aria-pressed')).toBe('true');
    expect(unpin.textContent).toBe('Pinned');

    fireEvent.click(unpin);
    expect(useApp.getState().pinnedItems).toEqual([]);
    expect(useApp.getState().toast?.message).toBe('Unpinned “Home” from sidebar');
  });

  it('pins a category, as a compact icon in Split; never on other scopes', async () => {
    act(() => {
      useApp.getState().setScope({ kind: 'category', id: 'c_contract' });
      useApp.setState({ layout: 'split' });
    });
    const { unmount } = renderWith(createMockClient());
    fireEvent.click(await screen.findByRole('button', { name: 'Pin Contract to sidebar' }));
    expect(useApp.getState().pinnedItems).toEqual([{ kind: 'category', id: 'c_contract' }]);
    expect(screen.getByRole('button', { name: 'Unpin Contract from sidebar' }).getAttribute('aria-pressed')).toBe('true');
    unmount();

    for (const scope of [{ kind: 'library' }, { kind: 'inbox' }, { kind: 'person', id: 'p_ada' }] as Scope[]) {
      act(() => useApp.getState().setScope(scope));
      const view = renderWith(createMockClient());
      await screen.findByRole('heading');
      expect(screen.queryByRole('button', { name: /^(Pin|Unpin) / })).toBeNull();
      expect(screen.queryByRole('button', { name: /actions$/ })).toBeNull();
      view.unmount();
    }
  });
});

describe('LibraryHead scope actions', () => {
  const openMenu = async (name: string) => {
    fireEvent.click(await screen.findByRole('button', { name }));
    return screen.getByRole('menu');
  };
  const labels = (menu: HTMLElement) => within(menu).getAllByRole('menuitem').map((i) => i.textContent);

  it('offers every folder action that used to live only in the sidebar', async () => {
    act(() => useApp.getState().setScope({ kind: 'folder', id: 'f_home' }));
    renderWith(createMockClient());
    const menu = await openMenu('Folder actions');
    expect(menu.getAttribute('aria-label')).toBe('Home folder actions');
    expect(labels(menu)).toEqual(['New subfolder', 'Add files here…', 'Rename…', 'Export folder…3', 'Merge into…', 'Delete folder…']);

    fireEvent.click(within(menu).getByRole('menuitem', { name: /^Delete folder/ }));
    expect(screen.queryByRole('menu')).toBeNull();
    expect(useApp.getState().manage).toEqual({ kind: 'folder', id: 'f_home', step: 'delete' });

    fireEvent.click(within(await openMenu('Folder actions')).getByRole('menuitem', { name: /^Merge into/ }));
    expect(useApp.getState().manage).toEqual({ kind: 'folder', id: 'f_home', step: 'merge' });

    fireEvent.click(within(await openMenu('Folder actions')).getByRole('menuitem', { name: /^Rename/ }));
    expect(useApp.getState().manage).toEqual({ kind: 'folder', id: 'f_home' });
  });

  it('creates a subfolder inline from New subfolder', async () => {
    const client = createMockClient();
    const saveFolder = vi.spyOn(client, 'saveFolder');
    act(() => useApp.getState().setScope({ kind: 'folder', id: 'f_home' }));
    renderWith(client);
    fireEvent.click(within(await openMenu('Folder actions')).getByRole('menuitem', { name: 'New subfolder' }));
    const input = screen.getByRole('textbox', { name: 'Subfolder name' });
    expect(input.getAttribute('placeholder')).toBe('New folder in Home');
    fireEvent.change(input, { target: { value: 'Utilities' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(screen.queryByRole('textbox', { name: 'Subfolder name' })).toBeNull();
    await waitFor(() => expect(useApp.getState().toast?.message).toBe('Created folder “Utilities” in “Home”'));
    expect(saveFolder).toHaveBeenCalledWith({ name: 'Utilities', parentId: 'f_home' });
    expect((await client.getSidebar()).folders.some((f) => f.name === 'Utilities' && f.parentId === 'f_home')).toBe(true);
  });

  it('exports every document in the folder', async () => {
    const client = createMockClient();
    vi.spyOn(client, 'pickDirectory').mockResolvedValue('C:\\Exports');
    const exportDocs = vi.spyOn(client, 'exportDocuments');
    act(() => useApp.getState().setScope({ kind: 'folder', id: 'f_finance' }));
    renderWith(client);
    fireEvent.click(within(await openMenu('Folder actions')).getByRole('menuitem', { name: /^Export folder/ }));
    await waitFor(() => expect(exportDocs).toHaveBeenCalledTimes(1));
    expect(exportDocs.mock.calls[0][0].documentIds).toHaveLength(2);
  });

  it('offers category actions without folder-only ones, alongside Organize with AI', async () => {
    act(() => {
      useApp.getState().setScope({ kind: 'category', id: 'c_travel' });
      useApp.setState({ layout: 'list' });
    });
    renderWith(createMockClient());
    expect(await screen.findByRole('button', { name: 'Organize with AI' })).toBeTruthy();
    const menu = await openMenu('Category actions');
    expect(labels(menu)).toEqual(['Rename…', 'Export category…2', 'Merge into…', 'Delete category…']);
    fireEvent.click(within(menu).getByRole('menuitem', { name: /^Delete category/ }));
    expect(useApp.getState().manage).toEqual({ kind: 'category', id: 'c_travel', step: 'delete' });
  });
});

describe('LibraryHead quick jump', () => {
  it('lists the biggest non-empty folders on Library and jumps into one', async () => {
    act(() => useApp.getState().setScope({ kind: 'library' }));
    renderWith(createMockClient());
    const strip = await screen.findByRole('navigation', { name: 'Quick jump' });
    const chips = await within(strip).findAllByRole('button');
    expect(chips.map((c) => c.getAttribute('aria-label'))).toEqual([
      'Home, 3 documents',
      'Finance, 2 documents',
      'Travel, 2 documents',
      'Work, 1 document',
    ]);
    expect(within(strip).queryByRole('button', { name: 'All folders…' })).toBeNull();

    fireEvent.click(chips[1]);
    expect(useApp.getState().scope).toEqual({ kind: 'folder', id: 'f_finance' });
  });

  it('caps at five with All folders… opening Filters, and hides while searching or filtering', async () => {
    const client = createMockClient();
    for (const [i, name] of ['Archive A', 'Archive B'].entries()) {
      const f = await client.saveFolder({ name });
      await client.importBatch({ paths: [`C:\\${name}.pdf`], keepSubfolders: false, targetFolderId: f.id, onDuplicate: 'keepSeparate', idempotencyKey: `qj-${i}` });
    }
    await client.saveFolder({ name: 'Empty' });
    act(() => {
      useApp.getState().setScope({ kind: 'library' });
      useApp.setState({ filtersOpen: false });
    });
    const { rerender } = renderWith(client);
    const strip = await screen.findByRole('navigation', { name: 'Quick jump' });
    await waitFor(() => expect(within(strip).getAllByRole('button')).toHaveLength(6));
    expect(within(strip).queryByRole('button', { name: /^Empty/ })).toBeNull();
    fireEvent.click(within(strip).getByRole('button', { name: 'All folders…' }));
    expect(useApp.getState().filtersOpen).toBe(true);

    rerender(
      <ClientProvider client={client}>
        <Harness searching sort="relevance" onSort={vi.fn()} />
      </ClientProvider>,
    );
    expect(screen.queryByRole('navigation', { name: 'Quick jump' })).toBeNull();

    rerender(
      <ClientProvider client={client}>
        <Harness sort="newest" onSort={vi.fn()} />
      </ClientProvider>,
    );
    expect(screen.getByRole('navigation', { name: 'Quick jump' })).toBeTruthy();
    act(() => useApp.getState().setFilters({ ...emptyFilters(), tagIds: ['t_rent'] }));
    expect(screen.queryByRole('navigation', { name: 'Quick jump' })).toBeNull();
  });

  it('is not shown outside Library', async () => {
    act(() => useApp.getState().setScope({ kind: 'starred' }));
    renderWith(createMockClient());
    await screen.findByRole('heading', { name: /Starred/ });
    expect(screen.queryByRole('navigation', { name: 'Quick jump' })).toBeNull();
  });
});
