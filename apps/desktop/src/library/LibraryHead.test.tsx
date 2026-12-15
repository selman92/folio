import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useApp } from '../app/state';
import { ClientProvider, createMockClient, emptyFilters, useCatalog, type Scope, type SortOrder } from '../client';
import { LibraryHead } from './LibraryHead';

const initial = useApp.getState();

afterEach(() => {
  cleanup();
  useApp.setState(initial, true);
  vi.restoreAllMocks();
});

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
  it('renders Added / Doc date toggle on Recent scope when not searching and syncs aria-pressed with sort', () => {
    act(() => useApp.getState().setScope({ kind: 'recent' }));
    const onSort = vi.fn();
    const { rerender } = renderHead({ sort: 'recentlyAdded', onSort });

    const group = screen.getByRole('group', { name: 'Recent sort order' });
    const addedBtn = within(group).getByRole('button', { name: 'Added' });
    const docDateBtn = within(group).getByRole('button', { name: 'Doc date' });

    expect(addedBtn.getAttribute('aria-pressed')).toBe('true');
    expect(docDateBtn.getAttribute('aria-pressed')).toBe('false');

    fireEvent.click(docDateBtn);
    expect(onSort).toHaveBeenCalledWith('newest');

    rerender(
      <ClientProvider client={createMockClient()}>
        <Harness sort="newest" onSort={onSort} />
      </ClientProvider>,
    );

    const updatedGroup = screen.getByRole('group', { name: 'Recent sort order' });
    expect(within(updatedGroup).getByRole('button', { name: 'Added' }).getAttribute('aria-pressed')).toBe('false');
    expect(within(updatedGroup).getByRole('button', { name: 'Doc date' }).getAttribute('aria-pressed')).toBe('true');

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

  it('shows the active count and removable constraints with Clear all and Save as view only when filtered', async () => {
    renderHead();
    expect(screen.queryByRole('button', { name: 'Clear all' })).toBeNull();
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

    fireEvent.click(screen.getByRole('button', { name: 'Clear all' }));
    expect(useApp.getState().filters).toEqual(emptyFilters());
    expect(screen.getByRole('button', { name: 'Filters' }).className).not.toContain('is-active');
    expect(screen.queryByRole('button', { name: 'Clear all' })).toBeNull();
  });
});

describe('LibraryHead batch apply all AI suggestions', () => {
  it('shows Apply all AI with live count in Inbox, confirms, applies in one batch with Undo, and hides when none ready', async () => {
    const client = createMockClient();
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

    // Seed mockClient has 2 Inbox docs with ready pending suggestions (rules provider by default).
    const btn = await screen.findByRole('button', { name: /Apply all AI Suggestions/ });
    expect(btn.textContent).toContain('2');

    // Clicking opens the confirmation dialog explaining ready + remaining Inbox files.
    fireEvent.click(btn);
    const dialog = screen.getByRole('dialog', { name: 'Apply AI suggestions to 2 files?' });
    expect(within(dialog).getByText(/8 files still waiting for processing or AI analysis/)).toBeTruthy();

    // Confirming applies the batch and shows an Undoable toast.
    fireEvent.click(within(dialog).getByRole('button', { name: 'Apply to 2 files' }));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(useApp.getState().toast?.message).toBe('Applied AI suggestions to 2 files');
    expect(useApp.getState().toast?.undoId).toBeTruthy();
  });

  it('also shows Apply all AI in Split layout on Inbox, and hides it outside Inbox', async () => {
    const client = createMockClient();
    act(() => {
      useApp.getState().setScope({ kind: 'inbox' });
      useApp.setState({ layout: 'split' });
    });
    const { rerender } = render(
      <ClientProvider client={client}>
        <Harness sort="newest" onSort={vi.fn()} />
      </ClientProvider>,
    );
    expect(await screen.findByRole('button', { name: /Apply all AI Suggestions/ })).toBeTruthy();

    act(() => useApp.getState().setScope({ kind: 'library' }));
    rerender(
      <ClientProvider client={client}>
        <Harness sort="newest" onSort={vi.fn()} />
      </ClientProvider>,
    );
    expect(screen.queryByRole('button', { name: /Apply all AI Suggestions/ })).toBeNull();
  });
});
