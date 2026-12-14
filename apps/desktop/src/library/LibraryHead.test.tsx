import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useApp } from '../app/state';
import { ClientProvider, createMockClient, useCatalog, type Scope, type SortOrder } from '../client';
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
    { kind: 'person', id: 'p_ada' },
    { kind: 'savedView', id: 'v_tax' },
  ])('omits the Recent sort toggle on non-Recent scope ($kind)', (scope) => {
    act(() => useApp.getState().setScope(scope));
    renderHead({ sort: useApp.getState().sort });

    expect(screen.queryByRole('group', { name: 'Recent sort order' })).toBeNull();
  });
});
