import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useApp, type PinnedItem } from '../app/state';
import { ClientProvider, createMockClient, emptyFilters } from '../client';
import { ImportHost } from '../import/ImportHost';
import { ManageHost } from '../manage/ManageHost';
import { Sidebar } from './Sidebar';

const initial = useApp.getState();

afterEach(() => {
  cleanup();
  useApp.setState(initial, true);
  localStorage.clear();
  vi.restoreAllMocks();
});

function setup({ client = createMockClient(), pinned = [] as PinnedItem[], collapsed = false } = {}) {
  useApp.setState({ pinnedItems: pinned, sidebarCollapsed: collapsed });
  const result = render(
    <ClientProvider client={client}>
      <Sidebar />
      <ManageHost />
      <ImportHost />
    </ClientProvider>,
  );
  return { client, ...result };
}

const HOME_FOLDER: PinnedItem = { kind: 'folder', id: 'f_home' };
const CONTRACT: PinnedItem = { kind: 'category', id: 'c_contract' };

async function findRowButton(actionsLabel: string, name: string) {
  const actions = await screen.findByRole('button', { name: actionsLabel });
  const row = actions.closest('.shell-nav-row') as HTMLElement;
  return within(row).getByRole('button', { name: new RegExp(`^${name}`) });
}
const findFolderButton = (name: string) => findRowButton(`Folder actions for ${name}`, name);
const findCategoryButton = (name: string) => findRowButton(`Category actions for ${name}`, name);

const named = (label: string, n: number) => new RegExp(`^${label}\\s*${n}$`);

describe('Primary navigation', () => {
  it('places Home above Library, activates Home at startup, and switches cleanly', async () => {
    const { container } = setup({ pinned: [HOME_FOLDER] });
    const homeNav = screen.getByRole('button', { name: 'Home' });
    const libraryNav = await screen.findByRole('button', { name: /^Library/ });

    const navButtons = [...container.querySelectorAll('.shell-nav-wrap > .shell-nav-item')];
    expect(navButtons[0]).toBe(homeNav);
    expect(navButtons[1]).toBe(libraryNav);

    // At startup (view === 'home'), only Home carries aria-current="page" and roving tabIndex=0.
    expect(homeNav.getAttribute('aria-current')).toBe('page');
    expect(homeNav.tabIndex).toBe(0);
    expect(libraryNav.getAttribute('aria-current')).toBeNull();
    expect(libraryNav.tabIndex).toBe(-1);
    expect([...container.querySelectorAll('[aria-current="page"]')]).toEqual([homeNav]);

    fireEvent.click(libraryNav);
    expect(useApp.getState().view).toBe('library');
    expect(useApp.getState().scope).toEqual({ kind: 'library' });
    expect(homeNav.getAttribute('aria-current')).toBeNull();
    expect(libraryNav.getAttribute('aria-current')).toBe('page');
    expect(libraryNav.tabIndex).toBe(0);

    // A pinned folder activates its scope; Home clears it again.
    const homeFolder = await findFolderButton('Home');
    fireEvent.click(homeFolder);
    expect(useApp.getState().scope).toEqual({ kind: 'folder', id: 'f_home' });
    expect(homeFolder.getAttribute('aria-current')).toBe('page');
    expect(homeFolder.tabIndex).toBe(0);

    fireEvent.click(homeNav);
    expect(useApp.getState().view).toBe('home');
    expect([...container.querySelectorAll('[aria-current="page"]')]).toEqual([homeNav]);
  });

  it('no longer shows the Folders | Categories switcher or the full folder tree', async () => {
    setup();
    await screen.findByRole('button', { name: /^Library/ });
    expect(screen.queryByRole('tablist', { name: 'Browse by' })).toBeNull();
    expect(screen.queryByRole('button', { name: /^Finance/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /^Invoice/ })).toBeNull();
  });

  it('moves between items with the arrow keys and Home/End', async () => {
    setup({ pinned: [HOME_FOLDER] });
    const homeNav = screen.getByRole('button', { name: 'Home' });
    const libraryNav = await screen.findByRole('button', { name: /^Library/ });
    homeNav.focus();
    fireEvent.keyDown(homeNav, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(libraryNav);
    fireEvent.keyDown(libraryNav, { key: 'ArrowUp' });
    expect(document.activeElement).toBe(homeNav);
    fireEvent.keyDown(homeNav, { key: 'End' });
    expect((document.activeElement as HTMLElement).textContent).toMatch(/Trash/);
    fireEvent.keyDown(document.activeElement!, { key: 'Home' });
    expect(document.activeElement).toBe(homeNav);

    // Right steps onto a pinned row's actions button, Left comes back.
    const folder = await findFolderButton('Home');
    folder.focus();
    fireEvent.keyDown(folder, { key: 'ArrowRight' });
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Folder actions for Home' }));
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowLeft' });
    expect(document.activeElement).toBe(folder);
  });
});

describe('Queues', () => {
  it('shows a live Unfiled count and opens Library filtered to unfiled documents', async () => {
    const { client } = setup();
    const summary = await client.getHomeSummary();
    expect(summary.unfiledCount).toBeGreaterThan(0);
    const unfiled = await screen.findByRole('button', { name: named('Unfiled', summary.unfiledCount) });
    const libraryNav = screen.getByRole('button', { name: /^Library/ });

    fireEvent.click(unfiled);
    const s = useApp.getState();
    expect(s.view).toBe('library');
    expect(s.scope).toEqual({ kind: 'library' });
    expect(s.filters).toEqual({ ...emptyFilters(), unfiledOnly: true });
    expect(unfiled.getAttribute('aria-current')).toBe('page');
    expect(unfiled.tabIndex).toBe(0);
    // Library itself is not highlighted while a queue is.
    expect(libraryNav.getAttribute('aria-current')).toBeNull();

    fireEvent.click(libraryNav);
    expect(useApp.getState().filters.unfiledOnly).toBe(false);
    expect(unfiled.getAttribute('aria-current')).toBeNull();
    expect(libraryNav.getAttribute('aria-current')).toBe('page');
  });

  it('shows Uncategorized only when documents lack a category, and filters to them', async () => {
    const { client } = setup();
    const facets = await client.getFilterFacets({ scope: { kind: 'library' }, filters: emptyFilters() });
    if (facets.uncategorizedCount === 0) {
      await screen.findByRole('button', { name: /^Unfiled/ });
      expect(screen.queryByRole('button', { name: /^Uncategorized/ })).toBeNull();
      return;
    }
    const uncategorized = await screen.findByRole('button', { name: named('Uncategorized', facets.uncategorizedCount) });
    fireEvent.click(uncategorized);
    expect(useApp.getState().filters).toEqual({ ...emptyFilters(), uncategorizedOnly: true });
    expect(uncategorized.getAttribute('aria-current')).toBe('page');
  });

  it('shows Needs attention with the real flagged count and opens Home', async () => {
    const client = createMockClient();
    const summary = await client.getHomeSummary();
    vi.spyOn(client, 'getHomeSummary').mockResolvedValue({ ...summary, attention: { ...summary.attention, totalFlaggedDocs: 3 } });
    setup({ client });
    useApp.getState().setScope({ kind: 'starred' });
    const attention = await screen.findByRole('button', { name: named('Needs attention', 3) });
    expect(attention.querySelector('.shell-badge.is-warn')?.textContent).toBe('3');
    fireEvent.click(attention);
    expect(useApp.getState().view).toBe('home');
  });

  it('hides Needs attention when nothing is flagged', async () => {
    const client = createMockClient();
    const summary = await client.getHomeSummary();
    vi.spyOn(client, 'getHomeSummary').mockResolvedValue({ ...summary, attention: { ...summary.attention, totalFlaggedDocs: 0, failedJobs: 0 } });
    setup({ client });
    await screen.findByRole('button', { name: /^Unfiled/ });
    expect(screen.queryByRole('button', { name: /^Needs attention/ })).toBeNull();
  });
});

describe('Pinned folders and categories', () => {
  it('resolves pins in order and silently skips deleted ones', async () => {
    setup({ pinned: [CONTRACT, { kind: 'folder', id: 'f_gone' }, HOME_FOLDER, { kind: 'category', id: 'c_gone' }] });
    const contract = await findCategoryButton('Contract');
    const home = await findFolderButton('Home');
    expect(contract.compareDocumentPosition(home) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(document.querySelectorAll('.shell-nav-row .shell-nav-manage[aria-label^="Folder actions"], .shell-nav-row .shell-nav-manage[aria-label^="Category actions"]')).toHaveLength(2);
    expect(screen.queryByRole('button', { name: /Pin folder or category…/ })).toBeNull();
  });

  it('offers a discoverable pin button when nothing is pinned, and pins/unpins from the picker', async () => {
    setup();
    fireEvent.click(await screen.findByRole('button', { name: 'Pin folder or category…' }));
    const picker = screen.getByRole('group', { name: 'Pin to sidebar' });
    const search = within(picker).getByRole('searchbox', { name: 'Filter folders and categories' });
    expect(document.activeElement).toBe(search);

    // Folders and categories are both offered as toggles.
    const finance = await within(picker).findByRole('button', { name: /^Finance/ });
    expect(finance.getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(finance);
    expect(useApp.getState().pinnedItems).toEqual([{ kind: 'folder', id: 'f_finance' }]);
    expect(finance.getAttribute('aria-pressed')).toBe('true');
    expect(useApp.getState().toast?.message).toBe('Pinned “Finance” to sidebar');
    expect(JSON.parse(localStorage.getItem('folio.pinnedItems')!)).toEqual([{ kind: 'folder', id: 'f_finance' }]);

    fireEvent.change(search, { target: { value: 'invo' } });
    expect(within(picker).queryByRole('button', { name: /^Finance/ })).toBeNull();
    fireEvent.click(within(picker).getByRole('button', { name: /^Invoice/ }));
    expect(useApp.getState().pinnedItems).toEqual([{ kind: 'folder', id: 'f_finance' }, { kind: 'category', id: 'c_invoice' }]);

    fireEvent.change(search, { target: { value: 'zzz' } });
    expect(within(picker).getByText('No matches')).toBeTruthy();

    // Escape closes the picker; the pinned rows are in the sidebar.
    fireEvent.keyDown(search, { key: 'Escape' });
    expect(screen.queryByRole('group', { name: 'Pin to sidebar' })).toBeNull();
    expect(await findFolderButton('Finance')).toBeTruthy();
    expect(await findCategoryButton('Invoice')).toBeTruthy();

    // The + in the Pinned header reopens it; toggling again unpins.
    fireEvent.click(screen.getByRole('button', { name: 'Pin folder or category' }));
    const reopened = screen.getByRole('group', { name: 'Pin to sidebar' });
    fireEvent.click(within(reopened).getByRole('button', { name: /^Finance/ }));
    expect(useApp.getState().pinnedItems).toEqual([{ kind: 'category', id: 'c_invoice' }]);
    expect(useApp.getState().toast?.message).toBe('Unpinned “Finance” from sidebar');
    fireEvent.click(within(reopened).getByRole('button', { name: 'Close pin picker' }));
    expect(screen.queryByRole('group', { name: 'Pin to sidebar' })).toBeNull();
  });

  it('closes the picker on an outside click and sorts options by document count', async () => {
    const { client } = setup();
    fireEvent.click(await screen.findByRole('button', { name: 'Pin folder or category…' }));
    const picker = screen.getByRole('group', { name: 'Pin to sidebar' });
    const sidebar = await client.getSidebar();
    await waitFor(() => expect(within(picker).getAllByRole('button', { name: /./ }).length).toBeGreaterThan(sidebar.folders.length));
    const folderNames = [...picker.querySelectorAll('.shell-pin-option')]
      .slice(0, sidebar.folders.length)
      .map((el) => el.querySelector('.trunc')!.textContent);
    const expected = [...sidebar.folders].sort((a, b) => b.documentCount - a.documentCount || a.name.localeCompare(b.name)).map((f) => f.name);
    expect(folderNames).toEqual(expected);

    fireEvent.mouseDown(document.body);
    expect(screen.queryByRole('group', { name: 'Pin to sidebar' })).toBeNull();
  });

  it('keeps the full folder context menu with Unpin, rename, new subfolder, export and delete', async () => {
    const { client } = setup({ pinned: [HOME_FOLDER] });
    const exportSpy = vi.spyOn(client, 'exportDocuments');
    const homeBtn = await findFolderButton('Home');

    fireEvent.contextMenu(homeBtn, { clientX: 80, clientY: 120 });
    expect(screen.getByRole('menu', { name: 'Home folder actions' })).toBeTruthy();
    for (const name of ['Unpin from sidebar', 'New subfolder', 'Add files here…', 'Organize with AI', 'Rename', 'Edit…', 'Merge into…', 'Delete folder…']) {
      expect(screen.getByRole('menuitem', { name })).toBeTruthy();
    }
    expect(screen.getByRole('menuitem', { name: /Export folder…/ })).toBeTruthy();

    fireEvent.click(screen.getByRole('menuitem', { name: 'Rename' }));
    const renameInput = screen.getByRole<HTMLInputElement>('textbox', { name: 'Rename Home' });
    fireEvent.change(renameInput, { target: { value: 'Household' } });
    fireEvent.keyDown(renameInput, { key: 'Enter' });
    await waitFor(async () => {
      expect((await client.getSidebar()).folders.some((f) => f.id === 'f_home' && f.name === 'Household')).toBe(true);
    });

    // The hover ⋯ button opens the same menu; New subfolder creates a nested folder.
    fireEvent.click(await screen.findByRole('button', { name: 'Folder actions for Household' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'New subfolder' }));
    const subInput = screen.getByRole<HTMLInputElement>('textbox', { name: 'Folder name' });
    fireEvent.change(subInput, { target: { value: 'Utilities' } });
    fireEvent.keyDown(subInput, { key: 'Enter' });
    await waitFor(async () => {
      const sub = (await client.getSidebar()).folders.find((f) => f.name === 'Utilities');
      expect(sub?.parentId).toBe('f_home');
    });

    fireEvent.contextMenu(await findFolderButton('Household'), { clientX: 80, clientY: 120 });
    fireEvent.click(screen.getByRole('menuitem', { name: /Export folder…/ }));
    await waitFor(() => expect(exportSpy).toHaveBeenCalledTimes(1));

    fireEvent.contextMenu(await findFolderButton('Household'), { clientX: 80, clientY: 120 });
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete folder…' }));
    expect(await screen.findByRole('button', { name: 'Delete folder' })).toBeTruthy();
  });

  it('unpins a folder from its context menu', async () => {
    setup({ pinned: [HOME_FOLDER, CONTRACT] });
    fireEvent.contextMenu(await findFolderButton('Home'), { clientX: 80, clientY: 120 });
    fireEvent.click(screen.getByRole('menuitem', { name: 'Unpin from sidebar' }));
    expect(useApp.getState().pinnedItems).toEqual([CONTRACT]);
    expect(useApp.getState().toast?.message).toBe('Unpinned “Home” from sidebar');
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Folder actions for Home' })).toBeNull());
  });

  it('opens the AI organizer for a pinned folder via Organize with AI', async () => {
    const client = createMockClient();
    const cur = await client.getSettings();
    await client.updateSettings({ ...cur, ai: { ...cur.ai, provider: 'rules' } });
    setup({ client, pinned: [HOME_FOLDER] });

    fireEvent.contextMenu(await findFolderButton('Home'), { clientX: 80, clientY: 120 });
    fireEvent.click(screen.getByRole('menuitem', { name: 'Organize with AI' }));
    expect(useApp.getState().organizing).toEqual({ scope: { kind: 'folder', id: 'f_home' }, label: 'Home' });
  });

  it('gives focus back to the pinned row when the menu closes with Escape (keyboard and right-click)', async () => {
    setup({ pinned: [HOME_FOLDER] });
    const homeBtn = await findFolderButton('Home');
    homeBtn.focus();
    fireEvent.keyDown(homeBtn, { key: 'ContextMenu' });
    const menu = screen.getByRole('menu', { name: 'Home folder actions' });
    expect(document.activeElement).toBe(menu);
    fireEvent.keyDown(menu, { key: 'Escape' });
    await waitFor(() => expect(document.activeElement).toBe(homeBtn));

    (document.activeElement as HTMLElement).blur();
    fireEvent.contextMenu(homeBtn, { clientX: 80, clientY: 120 });
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
    await waitFor(() => expect(document.activeElement).toBe(homeBtn));
  });

  it('opens pinned category scopes and keeps the category context menu', async () => {
    const { client } = setup({ pinned: [CONTRACT] });
    const exportSpy = vi.spyOn(client, 'exportDocuments');
    const contractBtn = await findCategoryButton('Contract');
    expect(contractBtn.querySelector('.shell-cat-dot')).toBeTruthy();

    fireEvent.click(contractBtn);
    expect(useApp.getState().scope).toEqual({ kind: 'category', id: 'c_contract' });
    expect(contractBtn.getAttribute('aria-current')).toBe('page');

    fireEvent.contextMenu(contractBtn, { clientX: 80, clientY: 120 });
    expect(screen.getByRole('menu', { name: 'Contract category actions' })).toBeTruthy();
    for (const name of ['Unpin from sidebar', 'Organize with AI', 'Rename', 'Edit…', 'Merge into…', 'Delete category…']) {
      expect(screen.getByRole('menuitem', { name })).toBeTruthy();
    }
    fireEvent.click(screen.getByRole('menuitem', { name: /Export category…/ }));
    await waitFor(() => expect(exportSpy).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByRole('button', { name: 'Category actions for Contract' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Rename' }));
    const renameInput = screen.getByRole<HTMLInputElement>('textbox', { name: 'Rename Contract' });
    fireEvent.change(renameInput, { target: { value: 'Agreement' } });
    fireEvent.keyDown(renameInput, { key: 'Enter' });
    await waitFor(async () => {
      expect((await client.getSidebar()).categories.some((c) => c.id === 'c_contract' && c.name === 'Agreement')).toBe(true);
    });

    fireEvent.contextMenu(await findCategoryButton('Agreement'), { clientX: 80, clientY: 120 });
    fireEvent.click(screen.getByRole('menuitem', { name: 'Unpin from sidebar' }));
    expect(useApp.getState().pinnedItems).toEqual([]);
    expect(await screen.findByRole('button', { name: 'Pin folder or category…' })).toBeTruthy();
  });
});

describe('Saved views and people', () => {
  it('lists saved views and enables Save view only when the current view is saveable', async () => {
    setup();
    const tax = await screen.findByRole('button', { name: /^Tax 2026/ });
    expect(screen.getByRole('button', { name: /^Ada's contracts/ })).toBeTruthy();
    const save = screen.getByRole<HTMLButtonElement>('button', { name: 'Save view' });
    expect(save.disabled).toBe(true);

    fireEvent.click(tax);
    expect(useApp.getState().scope).toEqual({ kind: 'savedView', id: 'v_tax_2026' });
    expect(tax.getAttribute('aria-current')).toBe('page');

    act(() => useApp.getState().openLibraryWithFilters({ ...emptyFilters(), starredOnly: true }));
    expect(save.disabled).toBe(false);
    fireEvent.click(save);
    expect(screen.getByRole('textbox', { name: 'View name' })).toBeTruthy();
  });

  it('places Saved views above People', async () => {
    setup();
    await screen.findByRole('button', { name: /^Tax 2026/ });
    const views = screen.getByText('Saved views');
    const people = screen.getByText('People');
    expect(views.compareDocumentPosition(people) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('lists people with avatars and counts, opens their scope, and manages them', async () => {
    setup();
    const ada = await screen.findByRole('button', { name: /^Ada Kaya/ });
    expect(ada.querySelector('.avatar')).toBeTruthy();
    fireEvent.click(ada);
    expect(useApp.getState().scope).toEqual({ kind: 'person', id: 'p_ada' });

    fireEvent.click(screen.getByRole('button', { name: 'Edit Ada Kaya…' }));
    expect(useApp.getState().manage).toEqual({ kind: 'person', id: 'p_ada' });
    act(() => useApp.getState().setManage(null));

    fireEvent.click(screen.getByRole('button', { name: 'New person' }));
    expect(screen.getByRole('textbox', { name: 'Person name' })).toBeTruthy();
  });
});

describe('Footer', () => {
  it('opens the Organize taxonomy dialog', async () => {
    setup();
    fireEvent.click(screen.getByRole('button', { name: 'Organize taxonomy…' }));
    const dialog = await screen.findByRole('dialog', { name: 'Organize taxonomy' });
    expect(dialog).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Done' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Organize taxonomy' })).toBeNull());
  });

  it('opens Trash', async () => {
    setup();
    fireEvent.click(screen.getByRole('button', { name: /^Trash/ }));
    expect(useApp.getState().scope).toEqual({ kind: 'trash' });
  });
});

describe('Collapsible icon rail', () => {
  it('collapses to icons with tooltips, persists the choice, and expands again', async () => {
    const { container } = setup({ pinned: [HOME_FOLDER, CONTRACT] });
    await findFolderButton('Home');

    fireEvent.click(screen.getByRole('button', { name: 'Collapse sidebar' }));
    expect(useApp.getState().sidebarCollapsed).toBe(true);
    expect(localStorage.getItem('folio.sidebarCollapsed')).toBe('true');
    expect(container.querySelector('.shell-sidebar')?.getAttribute('data-collapsed')).toBe('true');

    // Labels go; every item keeps an accessible name and a native tooltip.
    expect(screen.queryByText('Folio')).toBeNull();
    expect(screen.queryByText('Queues')).toBeNull();
    const library = screen.getByRole('button', { name: /^Library/ });
    expect(library.getAttribute('title')).toBe(library.getAttribute('aria-label'));
    expect(library.querySelector('.trunc')).toBeNull();
    const pinnedFolder = container.querySelector('.shell-nav-row .folder-icon')?.closest('button') as HTMLElement;
    expect(pinnedFolder.getAttribute('title')).toMatch(/^Home/);
    const pinnedCategory = container.querySelector('.shell-nav-row .shell-cat-dot')?.closest('button') as HTMLElement;
    expect(pinnedCategory.getAttribute('aria-label')).toMatch(/^Contract/);
    // Hover ⋯ buttons are not on the rail; the context menu still is.
    expect(screen.queryByRole('button', { name: 'Folder actions for Home' })).toBeNull();
    fireEvent.contextMenu(pinnedFolder, { clientX: 20, clientY: 100 });
    expect(screen.getByRole('menuitem', { name: 'Unpin from sidebar' })).toBeTruthy();
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });

    // Footer adapts: icon-only Organize taxonomy and Trash.
    expect(screen.getByRole('button', { name: 'Organize taxonomy…' }).getAttribute('title')).toBe('Organize taxonomy…');
    expect(screen.getByRole('button', { name: /^Trash/ }).textContent).toBe('');

    // Active state still works on the rail.
    fireEvent.click(pinnedCategory);
    expect(pinnedCategory.getAttribute('aria-current')).toBe('page');

    fireEvent.click(screen.getByRole('button', { name: 'Expand sidebar' }));
    expect(useApp.getState().sidebarCollapsed).toBe(false);
    expect(localStorage.getItem('folio.sidebarCollapsed')).toBeNull();
    expect(screen.getByText('Folio')).toBeTruthy();
    expect(await findFolderButton('Home')).toBeTruthy();
  });

  it('shows a compact unread dot on Inbox when collapsed', async () => {
    const { client } = setup({ collapsed: true });
    const { inboxCount } = await client.getSidebar();
    expect(inboxCount).toBeGreaterThan(0);
    const inbox = await screen.findByRole('button', { name: `Inbox ${inboxCount}` });
    expect(inbox.querySelector('.shell-rail-dot.is-alert')).toBeTruthy();
    expect(inbox.querySelector('.shell-badge')).toBeNull();
  });

  it('hides the pin picker and empty-state hint on the rail', async () => {
    setup({ collapsed: true });
    await screen.findByRole('button', { name: /^Library/ });
    expect(screen.queryByRole('button', { name: 'Pin folder or category…' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Pin folder or category' })).toBeNull();
  });

  it('keeps the drawer full width in narrow windows (no collapse toggle, no rail)', async () => {
    const original = window.matchMedia;
    window.matchMedia = ((q: string) => ({ matches: q === '(max-width: 820px)', media: q, addEventListener() {}, removeEventListener() {} })) as unknown as typeof window.matchMedia;
    try {
      const { container } = setup({ collapsed: true });
      await screen.findByRole('button', { name: /^Library/ });
      expect(container.querySelector('.shell-sidebar')?.getAttribute('data-collapsed')).toBeNull();
      expect(screen.getByText('Folio')).toBeTruthy();
      expect(screen.queryByRole('button', { name: 'Collapse sidebar' })).toBeNull();
      expect(screen.queryByRole('button', { name: 'Expand sidebar' })).toBeNull();
    } finally {
      window.matchMedia = original;
    }
  });
});
