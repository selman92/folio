import { afterEach, describe, expect, it, vi } from 'vitest';
import { emptyFilters } from '../client/DocumentClient';
import { defaultSortForScope, useApp } from './state';

const initial = useApp.getState();

afterEach(() => {
  useApp.setState(initial, true);
});

describe('defaultSortForScope', () => {
  it('defaults recent and inbox to recentlyAdded and all other scopes to newest', () => {
    expect(defaultSortForScope({ kind: 'recent' })).toBe('recentlyAdded');
    expect(defaultSortForScope({ kind: 'inbox' })).toBe('recentlyAdded');

    expect(defaultSortForScope({ kind: 'library' })).toBe('newest');
    expect(defaultSortForScope({ kind: 'starred' })).toBe('newest');
    expect(defaultSortForScope({ kind: 'trash' })).toBe('newest');
    expect(defaultSortForScope({ kind: 'folder', id: 'f_home' })).toBe('newest');
    expect(defaultSortForScope({ kind: 'category', id: 'c_contract' })).toBe('newest');
    expect(defaultSortForScope({ kind: 'person', id: 'p_ada' })).toBe('newest');
    expect(defaultSortForScope({ kind: 'savedView', id: 'v_tax' })).toBe('newest');
  });
});

describe('app state', () => {
  it('starts on the Home view with empty per-scope sort overrides', () => {
    const s = useApp.getState();
    expect(s.view).toBe('home');
    expect(s.scope).toEqual({ kind: 'library' });
    expect(s.sort).toBe('newest');
    expect(s.sortByScope).toEqual({});
  });

  it('applies per-scope default sorts and preserves per-scope overrides across switches', () => {
    useApp.getState().setScope({ kind: 'recent' });
    expect(useApp.getState().view).toBe('library');
    expect(useApp.getState().sort).toBe('recentlyAdded');

    useApp.getState().setSort('newest');
    expect(useApp.getState().sort).toBe('newest');

    useApp.getState().setScope({ kind: 'inbox' });
    expect(useApp.getState().sort).toBe('recentlyAdded');

    useApp.getState().setScope({ kind: 'library' });
    expect(useApp.getState().sort).toBe('newest');
    useApp.getState().setSort('title');

    useApp.getState().setScope({ kind: 'folder', id: 'f_home' });
    expect(useApp.getState().sort).toBe('newest');
    useApp.getState().setSort('oldest');

    useApp.getState().setScope({ kind: 'folder', id: 'f_other' });
    expect(useApp.getState().sort).toBe('newest');

    useApp.getState().setScope({ kind: 'recent' });
    expect(useApp.getState().sort).toBe('newest');

    useApp.getState().setScope({ kind: 'library' });
    expect(useApp.getState().sort).toBe('title');

    useApp.getState().setScope({ kind: 'folder', id: 'f_home' });
    expect(useApp.getState().sort).toBe('oldest');
  });

  it('resets transient state on setScope and closes drawers/overlay on setView', () => {
    useApp.setState({
      scope: { kind: 'library' },
      view: 'library',
      filters: { ...emptyFilters(), categoryIds: ['c_fin'] },
      selection: ['d1'],
      selectedId: 'd1',
      readerOpen: true,
      page: 3,
      navOpen: true,
    });

    useApp.getState().setScope({ kind: 'starred' });
    let s = useApp.getState();
    expect(s.view).toBe('library');
    expect(s.scope).toEqual({ kind: 'starred' });
    expect(s.filters).toEqual(emptyFilters());
    expect(s.selection).toEqual([]);
    expect(s.selectedId).toBeNull();
    expect(s.readerOpen).toBe(false);
    expect(s.page).toBe(1);
    expect(s.navOpen).toBe(false);

    useApp.setState({ navOpen: true, readerOpen: true });
    useApp.getState().setView('home');
    s = useApp.getState();
    expect(s.view).toBe('home');
    expect(s.navOpen).toBe(false);
    expect(s.readerOpen).toBe(false);
  });

  it('transitions from Home to Library on layout switch or non-empty search query', () => {
    useApp.getState().setQuery('   ');
    expect(useApp.getState().view).toBe('home');

    useApp.getState().setQuery('lease');
    let s = useApp.getState();
    expect(s.view).toBe('library');
    expect(s.scope).toEqual({ kind: 'library' });
    expect(s.sort).toBe('newest');
    expect(s.query).toBe('lease');

    useApp.getState().setQuery('');
    expect(useApp.getState().view).toBe('library');

    useApp.getState().setView('home');
    useApp.setState({ readerOpen: true });
    useApp.getState().setLayout('gallery');
    s = useApp.getState();
    expect(s.view).toBe('library');
    expect(s.layout).toBe('gallery');
    expect(s.readerOpen).toBe(false);
  });

  it('respects remembered library sort when transitioning from Home via search', () => {
    useApp.getState().setScope({ kind: 'library' });
    useApp.getState().setSort('title');
    useApp.getState().setView('home');

    useApp.getState().setQuery('tax');
    expect(useApp.getState().view).toBe('library');
    expect(useApp.getState().sort).toBe('title');
  });

  it('opens Library with preset filters and optional scope', () => {
    const filters = { ...emptyFilters(), categoryIds: ['c_receipts'] };
    useApp.getState().openLibraryWithFilters(filters);
    let s = useApp.getState();
    expect(s.view).toBe('library');
    expect(s.scope).toEqual({ kind: 'library' });
    expect(s.filters).toEqual(filters);
    expect(s.sort).toBe('newest');

    useApp.getState().openLibraryWithFilters(filters, { kind: 'recent' });
    s = useApp.getState();
    expect(s.scope).toEqual({ kind: 'recent' });
    expect(s.sort).toBe('recentlyAdded');
  });

  it('opens the reader overlay from Home even when layout is split', () => {
    useApp.getState().open('d1', 2);
    expect(useApp.getState().selectedId).toBe('d1');
    expect(useApp.getState().page).toBe(2);
    expect(useApp.getState().readerOpen).toBe(true);

    useApp.getState().open(null);
    expect(useApp.getState().readerOpen).toBe(false);

    useApp.getState().setLayout('split');
    useApp.getState().setScope({ kind: 'library' });
    useApp.getState().open('d1');
    expect(useApp.getState().readerOpen).toBe(false);

    useApp.getState().setLayout('gallery');
    useApp.getState().open('d1');
    expect(useApp.getState().readerOpen).toBe(true);
  });

  it('defaults Library to the list layout', () => {
    expect(useApp.getState().layout).toBe('list');
  });

  it('starts with the Filters panel docked open and toggles it', () => {
    expect(useApp.getState().filtersOpen).toBe(true);
    useApp.getState().setFiltersOpen(false);
    expect(useApp.getState().filtersOpen).toBe(false);
    useApp.getState().setFiltersOpen(true);
    expect(useApp.getState().filtersOpen).toBe(true);
  });

  it('closes the Filters panel when switching to split, and keeps it when switching between list and gallery', () => {
    useApp.getState().setLayout('gallery');
    expect(useApp.getState().filtersOpen).toBe(true);
    useApp.getState().setLayout('list');
    expect(useApp.getState().filtersOpen).toBe(true);
    useApp.getState().setLayout('split');
    expect(useApp.getState().filtersOpen).toBe(false);
  });

  it('starts with the Filters panel closed in narrow windows', async () => {
    const original = window.matchMedia;
    window.matchMedia = ((q: string) => ({ matches: q === '(max-width: 900px)', media: q, addEventListener() {}, removeEventListener() {} })) as unknown as typeof window.matchMedia;
    try {
      vi.resetModules();
      const fresh = await import('./state');
      expect(fresh.useApp.getState().filtersOpen).toBe(false);
    } finally {
      window.matchMedia = original;
    }
  });

  it('opens folder and category scopes directly (no sidebar switcher state)', () => {
    useApp.getState().setScope({ kind: 'category', id: 'c_contract' });
    expect(useApp.getState().scope).toEqual({ kind: 'category', id: 'c_contract' });
    useApp.getState().setScope({ kind: 'folder', id: 'f_home' });
    expect(useApp.getState().scope).toEqual({ kind: 'folder', id: 'f_home' });
    expect('browseBy' in useApp.getState()).toBe(false);
    expect('expandedFolders' in useApp.getState()).toBe(false);
  });
});

describe('sidebar pinning', () => {
  afterEach(() => localStorage.clear());

  it('starts with nothing pinned', () => {
    expect(useApp.getState().pinnedItems).toEqual([]);
  });

  it('pins folders and categories in order, ignoring duplicates, and persists them', () => {
    const { pinItem } = useApp.getState();
    pinItem({ kind: 'folder', id: 'f_home' });
    pinItem({ kind: 'category', id: 'c_contract' });
    pinItem({ kind: 'folder', id: 'f_home' });
    // Same id, different kind: a separate pin.
    pinItem({ kind: 'category', id: 'f_home' });
    expect(useApp.getState().pinnedItems).toEqual([
      { kind: 'folder', id: 'f_home' },
      { kind: 'category', id: 'c_contract' },
      { kind: 'category', id: 'f_home' },
    ]);
    expect(JSON.parse(localStorage.getItem('folio.pinnedItems')!)).toEqual(useApp.getState().pinnedItems);
  });

  it('unpins and toggles pins, clearing storage when the last pin goes', () => {
    const s = useApp.getState();
    s.togglePinItem({ kind: 'folder', id: 'f_home' });
    s.togglePinItem({ kind: 'category', id: 'c_contract' });
    expect(useApp.getState().pinnedItems).toHaveLength(2);

    useApp.getState().togglePinItem({ kind: 'folder', id: 'f_home' });
    expect(useApp.getState().pinnedItems).toEqual([{ kind: 'category', id: 'c_contract' }]);

    // Unpinning something not pinned is a no-op.
    const before = useApp.getState().pinnedItems;
    useApp.getState().unpinItem({ kind: 'folder', id: 'missing' });
    expect(useApp.getState().pinnedItems).toBe(before);

    useApp.getState().unpinItem({ kind: 'category', id: 'c_contract' });
    expect(useApp.getState().pinnedItems).toEqual([]);
    expect(localStorage.getItem('folio.pinnedItems')).toBeNull();
  });

  it('restores valid pins from storage on load and drops malformed entries', async () => {
    localStorage.setItem(
      'folio.pinnedItems',
      JSON.stringify([{ kind: 'folder', id: 'f_home' }, { kind: 'tag', id: 't1' }, { kind: 'category' }, 'junk', { kind: 'folder', id: 'f_home' }, { kind: 'category', id: 'c_tax' }]),
    );
    localStorage.setItem('folio.sidebarCollapsed', 'true');
    vi.resetModules();
    const fresh = await import('./state');
    expect(fresh.useApp.getState().pinnedItems).toEqual([
      { kind: 'folder', id: 'f_home' },
      { kind: 'category', id: 'c_tax' },
    ]);
    expect(fresh.useApp.getState().sidebarCollapsed).toBe(true);
  });

  it('ignores corrupt pin storage', async () => {
    localStorage.setItem('folio.pinnedItems', '{not json');
    vi.resetModules();
    const fresh = await import('./state');
    expect(fresh.useApp.getState().pinnedItems).toEqual([]);
    expect(fresh.useApp.getState().sidebarCollapsed).toBe(false);
  });
});

describe('sidebar collapse', () => {
  afterEach(() => localStorage.clear());

  it('starts expanded, toggles and sets the icon rail, and persists the choice', () => {
    expect(useApp.getState().sidebarCollapsed).toBe(false);

    useApp.getState().toggleSidebarCollapsed();
    expect(useApp.getState().sidebarCollapsed).toBe(true);
    expect(localStorage.getItem('folio.sidebarCollapsed')).toBe('true');

    useApp.getState().toggleSidebarCollapsed();
    expect(useApp.getState().sidebarCollapsed).toBe(false);
    expect(localStorage.getItem('folio.sidebarCollapsed')).toBeNull();

    useApp.getState().setSidebarCollapsed(true);
    expect(useApp.getState().sidebarCollapsed).toBe(true);
    useApp.getState().setSidebarCollapsed(false);
    expect(useApp.getState().sidebarCollapsed).toBe(false);
  });
});
