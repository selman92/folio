import { afterEach, describe, expect, it } from 'vitest';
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

    useApp.getState().setScope({ kind: 'library' });
    useApp.getState().open('d1');
    expect(useApp.getState().readerOpen).toBe(false);

    useApp.getState().setLayout('gallery');
    useApp.getState().open('d1');
    expect(useApp.getState().readerOpen).toBe(true);
  });

  it('starts with the Filters panel closed and toggles it', () => {
    expect(useApp.getState().filtersOpen).toBe(false);
    useApp.getState().setFiltersOpen(true);
    expect(useApp.getState().filtersOpen).toBe(true);
    useApp.getState().setFiltersOpen(false);
    expect(useApp.getState().filtersOpen).toBe(false);
  });

  it('switches browseBy between folders and categories, syncing scope cleanly', () => {
    expect(useApp.getState().browseBy).toBe('folders');

    useApp.getState().setScope({ kind: 'category', id: 'c_contract' });
    expect(useApp.getState().browseBy).toBe('categories');
    expect(useApp.getState().scope).toEqual({ kind: 'category', id: 'c_contract' });

    // Switching back to folders while inside a category scope returns cleanly to Library.
    useApp.getState().setBrowseBy('folders');
    expect(useApp.getState().browseBy).toBe('folders');
    expect(useApp.getState().scope).toEqual({ kind: 'library' });

    // Switching to categories while inside a folder scope returns cleanly to Library.
    useApp.getState().setScope({ kind: 'folder', id: 'f_home' });
    expect(useApp.getState().browseBy).toBe('folders');
    useApp.getState().setBrowseBy('categories');
    expect(useApp.getState().browseBy).toBe('categories');
    expect(useApp.getState().scope).toEqual({ kind: 'library' });
  });
});
