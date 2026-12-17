import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { useApp, type Layout } from '../app/state';
import { ClientProvider, createMockClient, emptyFilters, type DocumentClient, type Scope } from '../client';
import { datePresets } from './filters';
import { LibraryView } from './LibraryView';
import { ManageHost } from '../manage/ManageHost';

const initial = useApp.getState();

afterEach(() => {
  cleanup();
  useApp.setState(initial, true);
  localStorage.removeItem('folio.pinnedItems');
});

function renderLibrary({ client = createMockClient(), layout = 'list', scope = { kind: 'library' }, filtersOpen = false }: { client?: DocumentClient; layout?: Layout; scope?: Scope; filtersOpen?: boolean } = {}) {
  act(() => {
    useApp.getState().setScope(scope);
    useApp.setState({ layout, filtersOpen });
  });
  return render(
    <ClientProvider client={client}>
      <LibraryView />
    </ClientProvider>,
  );
}

const toggle = () => screen.getByRole('button', { name: /^Filters/ });
async function openPanel() {
  fireEvent.click(toggle());
  const panel = screen.getByRole('complementary', { name: 'Filters' });
  await within(panel).findByRole('group', { name: 'Tags' }); // the catalog & facets have loaded
  return panel;
}
const group = (panel: HTMLElement, name: string) => within(panel).getByRole('group', { name });
const boxes = (panel: HTMLElement, name: string) => within(group(panel, name)).getAllByRole('checkbox');
const searchBox = (panel: HTMLElement) => within(panel).getByRole('searchbox', { name: 'Search filters' });

describe('FilterPanel', () => {
  it('opens docked from the Filters button with focus in its search, and Hide returns focus to the toggle', async () => {
    renderLibrary();
    expect(screen.queryByRole('complementary', { name: 'Filters' })).toBeNull();

    const panel = await openPanel();
    expect(panel.getAttribute('data-mode')).toBe('docked');
    expect(document.querySelector('.lib-fp-scrim')).toBeNull();
    expect(document.activeElement).toBe(searchBox(panel));
    expect(within(panel).getByRole('heading', { name: 'Filters' })).toBeTruthy();

    fireEvent.click(within(panel).getByRole('button', { name: 'Hide filters' }));
    expect(useApp.getState().filtersOpen).toBe(false);
    expect(screen.queryByRole('complementary', { name: 'Filters' })).toBeNull();
    expect(document.activeElement).toBe(toggle());
  });

  it('when open by default it shows docked without taking focus; as a Split drawer it does focus its search', async () => {
    const { unmount } = renderLibrary({ filtersOpen: true });
    const panel = screen.getByRole('complementary', { name: 'Filters' });
    expect(panel.getAttribute('data-mode')).toBe('docked');
    expect(document.activeElement).not.toBe(searchBox(panel));
    unmount();

    renderLibrary({ layout: 'split', filtersOpen: true });
    const drawer = screen.getByRole('complementary', { name: 'Filters' });
    expect(drawer.getAttribute('data-mode')).toBe('drawer');
    expect(document.activeElement).toBe(searchBox(drawer));
  });

  it('Escape clears a non-empty search first, then closes the panel', async () => {
    renderLibrary();
    const panel = await openPanel();
    const input = searchBox(panel);

    fireEvent.change(input, { target: { value: 'rent' } });
    fireEvent.keyDown(input, { key: 'Escape' });
    expect((input as HTMLInputElement).value).toBe('');
    expect(useApp.getState().filtersOpen).toBe(true);

    fireEvent.keyDown(input, { key: 'Escape' });
    expect(useApp.getState().filtersOpen).toBe(false);
    expect(document.activeElement).toBe(toggle());
  });

  it('slides over as a drawer with a scrim in Split; the scrim closes it', async () => {
    renderLibrary({ layout: 'split' });
    const panel = await openPanel();
    expect(panel.getAttribute('data-mode')).toBe('drawer');
    const scrim = document.querySelector('.lib-fp-scrim');
    expect(scrim).not.toBeNull();

    fireEvent.mouseDown(scrim!);
    expect(useApp.getState().filtersOpen).toBe(false);
    expect(document.activeElement).toBe(toggle());
  });

  it('search narrows every section at once, resets on scope change, and says so when nothing matches', async () => {
    renderLibrary();
    const panel = await openPanel();

    fireEvent.change(searchBox(panel), { target: { value: 'TRAV' } });
    expect(boxes(panel, 'Folders').map((b) => b.closest('label')!.textContent)).toEqual(['Travel2']);
    expect(boxes(panel, 'Categories').map((b) => b.closest('label')!.textContent)).toEqual(['Travel2']);
    expect(within(panel).queryByRole('group', { name: 'Tags' })).toBeNull();
    expect(within(panel).queryByRole('group', { name: 'People' })).toBeNull();
    expect(within(panel).queryByRole('group', { name: 'Date' })).toBeNull();

    fireEvent.change(searchBox(panel), { target: { value: 'kaya' } });
    expect(boxes(panel, 'People')).toHaveLength(3);
    expect(within(panel).queryByRole('group', { name: 'Folders' })).toBeNull();

    // Switching scope resets the panel's search input.
    act(() => useApp.getState().setScope({ kind: 'folder', id: 'f_work' }));
    await waitFor(() => expect((searchBox(panel) as HTMLInputElement).value).toBe(''));

    fireEvent.change(searchBox(panel), { target: { value: 'zzz' } });
    expect(within(panel).getByText('No matches')).toBeTruthy();
  });

  it('sorts facet options by count descending then name, and caps at five with Show all / Show less', async () => {
    const client = createMockClient();
    for (const [i, name] of ['Archive A', 'Archive B', 'Archive C', 'Archive D', 'Archive E'].entries()) {
      const f = await client.saveFolder({ name });
      await client.importBatch({
        paths: [`C:\\${name}.pdf`],
        keepSubfolders: false,
        targetFolderId: f.id,
        onDuplicate: 'keepSeparate',
        idempotencyKey: `fp-cap-${i}`,
      });
    }
    renderLibrary({ client });
    const panel = await openPanel();
    await waitFor(() => expect(within(panel).getByRole('button', { name: 'Show all 9 folders' })).toBeTruthy());

    // Higher-count folders (Home: 3, Finance: 2, Travel: 2) sort ahead of 1-doc Archive folders despite A < F/H.
    const topFolders = boxes(panel, 'Folders').map((b) => b.closest('label')!.textContent);
    expect(topFolders).toHaveLength(5);
    expect(topFolders.slice(0, 3)).toEqual(['Home3', 'Finance2', 'Travel2']);

    // Seed data has 7 populated categories and 8 populated tags on Library (0-count ones are hidden).
    expect(within(panel).getByRole('button', { name: 'Show all 7 categories' })).toBeTruthy();
    expect(within(panel).getByRole('button', { name: 'Show all 8 tags' })).toBeTruthy();

    fireEvent.click(within(panel).getByRole('button', { name: 'Show all 9 folders' }));
    expect(boxes(panel, 'Folders')).toHaveLength(9);
    const last = boxes(panel, 'Folders')[8];
    fireEvent.click(last);
    expect(useApp.getState().filters.folderIds).toHaveLength(1);

    fireEvent.click(within(panel).getByRole('button', { name: 'Show less' }));
    expect(boxes(panel, 'Folders')).toHaveLength(6); // five plus the checked one
    expect(boxes(panel, 'Folders')[5]).toHaveProperty('checked', true);

    // Searching shows every match with no Show all link.
    fireEvent.change(searchBox(panel), { target: { value: 'archive' } });
    expect(boxes(panel, 'Folders')).toHaveLength(5);
    expect(within(panel).queryByRole('button', { name: /^Show all/ })).toBeNull();
  });

  it('multi-selects folders, categories, people and tags; Match all appears with two or more', async () => {
    renderLibrary();
    const panel = await openPanel();
    const box = (section: string, name: RegExp) => within(group(panel, section)).getByRole('checkbox', { name });

    fireEvent.click(box('Folders', /^Home/));
    fireEvent.click(box('Folders', /^Work/));
    await waitFor(() => expect(box('Categories', /^Contract/)).toBeTruthy());
    fireEvent.click(box('Categories', /^Contract/));
    fireEvent.click(box('People', /Ada Kaya/));
    expect(within(group(panel, 'People')).queryByRole('checkbox', { name: 'Match all' })).toBeNull();
    fireEvent.click(box('People', /Emre Kaya/));
    fireEvent.click(box('Tags', /^Rent/));
    expect(within(group(panel, 'Tags')).queryByRole('checkbox', { name: 'Match all' })).toBeNull();
    fireEvent.click(box('Tags', /^Signed/));

    let f = useApp.getState().filters;
    expect(f.folderIds).toEqual(['f_home', 'f_work']);
    expect(f.categoryIds).toEqual(['c_contract']);
    expect(f.personIds).toEqual(['p_ada', 'p_emre']);
    expect(f.tagIds).toEqual(['t_rent', 't_signed']);
    expect(box('Folders', /^Home/)).toHaveProperty('checked', true);

    fireEvent.click(within(group(panel, 'Tags')).getByRole('checkbox', { name: 'Match all' }));
    fireEvent.click(within(group(panel, 'People')).getByRole('checkbox', { name: 'Match all' }));
    f = useApp.getState().filters;
    expect(f.matchAllTags).toBe(true);
    expect(f.matchAllPeople).toBe(true);

    fireEvent.click(box('Folders', /^Home/));
    expect(useApp.getState().filters.folderIds).toEqual(['f_work']);
    expect(within(panel).getByRole('heading', { name: /Filters/ }).textContent).toBe('Filters6');
  });

  it('narrows other facets live when a filter is picked, while keeping sibling options in the active facet', async () => {
    renderLibrary();
    const panel = await openPanel();
    // Pick Work folder (contains only d_invoice: Invoice, Selman Kaya, Paid, Tax 2026).
    fireEvent.click(within(group(panel, 'Folders')).getByRole('checkbox', { name: /^Work/ }));

    await waitFor(() => {
      expect(boxes(panel, 'Categories').map((b) => b.closest('label')!.textContent)).toEqual(['Invoice1']);
      expect(boxes(panel, 'People').map((b) => b.closest('label')!.textContent)).toEqual(['SKSelman Kaya1']);
      expect(boxes(panel, 'Tags').map((b) => b.closest('label')!.textContent)).toEqual(['Paid1', 'Tax 20261']);
    });
    // Folders itself keeps all sibling folders so the user can OR-select another folder.
    expect(boxes(panel, 'Folders').length).toBeGreaterThan(1);
  });

  it('supports collapsible sections, per-section Clear, and auto-expands on search', async () => {
    renderLibrary();
    const panel = await openPanel();

    fireEvent.click(within(group(panel, 'Folders')).getByRole('checkbox', { name: /^Home/ }));
    fireEvent.click(within(group(panel, 'Tags')).getByRole('checkbox', { name: /^Signed/ }));

    // Collapse Folders section.
    const foldersToggle = within(group(panel, 'Folders')).getByRole('button', { name: /^Folders/ });
    expect(foldersToggle.getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(foldersToggle);
    expect(foldersToggle.getAttribute('aria-expanded')).toBe('false');
    expect(within(group(panel, 'Folders')).queryAllByRole('checkbox')).toHaveLength(0);

    // Searching auto-expands collapsed sections that have a match.
    fireEvent.change(searchBox(panel), { target: { value: 'Home' } });
    expect(within(group(panel, 'Folders')).getAllByRole('checkbox')).toHaveLength(1);
    fireEvent.change(searchBox(panel), { target: { value: '' } });

    // Per-section Clear clears only Folders, keeping Tags intact.
    fireEvent.click(within(group(panel, 'Folders')).getByRole('button', { name: 'Clear folders filters' }));
    expect(useApp.getState().filters.folderIds).toEqual([]);
    expect(useApp.getState().filters.tagIds).toEqual(['t_signed']);
  });

  it('supports per-row exclusion (NOT) mutually exclusive with include, and surfaces a Status section', async () => {
    renderLibrary();
    const panel = await openPanel();

    // Exclude Travel folder.
    const excludeTravel = within(group(panel, 'Folders')).getByRole('button', { name: 'Exclude Travel' });
    fireEvent.click(excludeTravel);
    expect(useApp.getState().filters.excludeFolderIds).toEqual(['f_travel']);
    expect(useApp.getState().filters.folderIds).toEqual([]);
    expect(screen.getByRole('button', { name: 'Remove filter Not Travel' })).toBeTruthy();

    // Checking Travel switches it from excluded to included (mutually exclusive).
    fireEvent.click(within(group(panel, 'Folders')).getByRole('checkbox', { name: /^Travel/ }));
    expect(useApp.getState().filters.folderIds).toEqual(['f_travel']);
    expect(useApp.getState().filters.excludeFolderIds).toEqual([]);

    // Status section shows metadata/status options and toggles flags.
    const status = group(panel, 'Status');
    const unfiled = within(status).getByRole('checkbox', { name: /^Unfiled/ });
    fireEvent.click(unfiled);
    expect(useApp.getState().filters.unfiledOnly).toBe(true);
    expect(screen.getByRole('button', { name: 'Remove filter Unfiled' })).toBeTruthy();
  });

  it('date presets are exclusive and clear when clicked again; the custom range is cross-constrained', async () => {
    renderLibrary();
    const panel = await openPanel();
    const date = group(panel, 'Date');
    const [month, three] = datePresets();
    const pill = (label: string) => within(date).getByRole('button', { name: label });

    fireEvent.click(pill(month.label));
    expect(useApp.getState().filters).toMatchObject({ dateFrom: month.from, dateTo: month.to });
    expect(pill(month.label).getAttribute('aria-pressed')).toBe('true');

    fireEvent.click(pill(three.label));
    expect(useApp.getState().filters).toMatchObject({ dateFrom: three.from, dateTo: three.to });
    expect(pill(month.label).getAttribute('aria-pressed')).toBe('false');
    expect(pill(three.label).getAttribute('aria-pressed')).toBe('true');

    fireEvent.click(pill(three.label));
    expect(useApp.getState().filters).toMatchObject({ dateFrom: null, dateTo: null });

    const from = within(date).getByLabelText('From') as HTMLInputElement;
    const to = within(date).getByLabelText('To') as HTMLInputElement;
    fireEvent.change(from, { target: { value: '2025-02-01' } });
    fireEvent.change(to, { target: { value: '2025-03-31' } });
    expect(useApp.getState().filters).toMatchObject({ dateFrom: '2025-02-01', dateTo: '2025-03-31' });
    expect(to.min).toBe('2025-02-01');
    expect(from.max).toBe('2025-03-31');
    const presetButtons = datePresets().map((p) => pill(p.label));
    expect(presetButtons.every((b) => b.getAttribute('aria-pressed') === 'false')).toBe(true);

    // Date section Clear resets the custom range.
    fireEvent.click(within(date).getByRole('button', { name: 'Clear date filters' }));
    expect(useApp.getState().filters).toMatchObject({ dateFrom: null, dateTo: null });
  });

  it('Clear filters in the panel resets every filter and is disabled when nothing is active', async () => {
    renderLibrary();
    const panel = await openPanel();
    const clear = within(panel).getByRole('button', { name: 'Clear filters' });
    expect(clear).toHaveProperty('disabled', true);
    expect(within(panel).queryByRole('button', { name: 'Save as view' })).toBeNull();

    fireEvent.click(within(group(panel, 'Tags')).getByRole('checkbox', { name: /^Signed/ }));
    fireEvent.click(within(group(panel, 'Date')).getByRole('button', { name: datePresets()[0].label }));
    expect(toggle().getAttribute('aria-label')).toBe('Filters, 2 active');
    expect(within(panel).getByRole('button', { name: 'Save as view' })).toBeTruthy();
    expect(within(panel).getByRole('button', { name: 'Manage folders, categories & tags…' })).toBeTruthy();

    fireEvent.click(within(panel).getByRole('button', { name: 'Clear filters' }));
    expect(useApp.getState().filters).toEqual(emptyFilters());
    expect(toggle().getAttribute('aria-label')).toBe('Filters');
  });

  it('pins folders and categories to the sidebar from their rows without touching the filter', async () => {
    renderLibrary();
    const panel = await openPanel();
    const folders = group(panel, 'Folders');

    fireEvent.click(within(folders).getByRole('button', { name: 'Pin Home to sidebar' }));
    expect(useApp.getState().pinnedItems).toEqual([{ kind: 'folder', id: 'f_home' }]);
    expect(useApp.getState().toast?.message).toBe('Pinned “Home” to sidebar');
    expect(useApp.getState().filters).toEqual(emptyFilters());
    expect(within(folders).getByRole('checkbox', { name: /^Home/ })).toHaveProperty('checked', false);
    const unpin = within(folders).getByRole('button', { name: 'Unpin Home from sidebar' });
    expect(unpin.getAttribute('aria-pressed')).toBe('true');

    await waitFor(() => expect(within(group(panel, 'Categories')).getByRole('button', { name: 'Pin Contract to sidebar' })).toBeTruthy());
    fireEvent.click(within(group(panel, 'Categories')).getByRole('button', { name: 'Pin Contract to sidebar' }));
    expect(useApp.getState().pinnedItems).toEqual([{ kind: 'folder', id: 'f_home' }, { kind: 'category', id: 'c_contract' }]);

    fireEvent.click(unpin);
    expect(useApp.getState().pinnedItems).toEqual([{ kind: 'category', id: 'c_contract' }]);
    expect(useApp.getState().toast?.message).toBe('Unpinned “Home” from sidebar');

    // People and tags are not pinnable.
    expect(within(group(panel, 'Tags')).queryByRole('button', { name: /^Pin / })).toBeNull();
    expect(within(group(panel, 'People')).queryByRole('button', { name: /^Pin / })).toBeNull();
  });

  it('opens the taxonomy manager from its footer link', async () => {
    renderLibrary();
    const panel = await openPanel();
    fireEvent.click(within(panel).getByRole('button', { name: 'Manage folders, categories & tags…' }));
    render(
      <ClientProvider client={createMockClient()}>
        <ManageHost />
      </ClientProvider>,
    );
    expect(await screen.findByRole('dialog', { name: 'Organize taxonomy' })).toBeTruthy();
    fireEvent.keyDown(screen.getByRole('dialog', { name: 'Organize taxonomy' }), { key: 'Escape' });
  });

  it.each<[Scope, string]>([
    [{ kind: 'folder', id: 'f_home' }, 'Folders'],
    [{ kind: 'category', id: 'c_contract' }, 'Categories'],
    [{ kind: 'person', id: 'p_ada' }, 'People'],
  ])('hides the facet the scope already fixes (%o)', async (scope, hidden) => {
    renderLibrary({ scope });
    const panel = await openPanel();
    expect(within(panel).queryByRole('group', { name: hidden })).toBeNull();
    for (const name of ['Folders', 'Categories', 'People', 'Tags'].filter((n) => n !== hidden)) {
      expect(group(panel, name)).toBeTruthy();
    }
  });

  it('scopes available filter options and counts to the current folder (never showing zero-match options)', async () => {
    // Work folder in mockClient holds only d_invoice: category Invoice, person Selman Kaya, tags Paid + Tax 2026.
    renderLibrary({ scope: { kind: 'folder', id: 'f_work' } });
    const panel = await openPanel();

    expect(within(panel).queryByRole('group', { name: 'Folders' })).toBeNull();
    expect(boxes(panel, 'Categories').map((b) => b.closest('label')!.textContent)).toEqual(['Invoice1']);
    expect(boxes(panel, 'People').map((b) => b.closest('label')!.textContent)).toEqual(['SKSelman Kaya1']);
    expect(boxes(panel, 'Tags').map((b) => b.closest('label')!.textContent)).toEqual(['Paid1', 'Tax 20261']);
  });
});
