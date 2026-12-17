import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { App } from './App';
import { useApp } from './app/state';
import { ClientProvider, createMockClient, emptyFilters, type DocumentClient } from './client';
import { tabbables } from './ui';

const initial = useApp.getState();

// jsdom has no layout; the virtualiser measures its scroller through these.
const sizes = { clientHeight: 900, clientWidth: 1100 };
const saved = Object.keys(sizes).map((k) => [k, Object.getOwnPropertyDescriptor(HTMLElement.prototype, k)] as const);
beforeAll(() => {
  for (const [k, v] of Object.entries(sizes)) Object.defineProperty(HTMLElement.prototype, k, { configurable: true, get: () => v });
});
afterAll(() => {
  for (const [k, d] of saved) if (d) Object.defineProperty(HTMLElement.prototype, k, d);
});

afterEach(() => {
  cleanup();
  useApp.setState(initial, true);
});

function renderApp(client: DocumentClient = createMockClient()) {
  return render(
    <ClientProvider client={client}>
      <App />
    </ClientProvider>,
  );
}

const documents = (name = 'Documents') => screen.findByRole('list', { name });
const openLibrary = async () => {
  const nav = screen.getByRole('navigation', { name: 'Library navigation' });
  fireEvent.click(await within(nav).findByRole('button', { name: /^Library/ }));
  return documents();
};
const search = (text: string) => fireEvent.change(screen.getByRole('searchbox', { name: 'Search documents' }), { target: { value: text } });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('app frame', () => {
  it('starts on Home, opens a Home document in ReaderOverlay, and Escape returns focus to the Home row', async () => {
    renderApp();
    expect(useApp.getState().view).toBe('home');
    const nav = screen.getByRole('navigation', { name: 'Library navigation' });
    const homeNav = await within(nav).findByRole('button', { name: 'Home' });
    expect(homeNav.getAttribute('aria-current')).toBe('page');

    const desk = await screen.findByRole('list', { name: 'Document desk items' });
    const row = await within(desk).findByRole('button', { name: /^Apartment lease/ });
    row.focus();
    fireEvent.click(row);

    expect(await screen.findByRole('dialog', { name: 'Document reader' })).toBeTruthy();
    expect(useApp.getState().view).toBe('home');

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(useApp.getState().view).toBe('home');
    await waitFor(() => expect(document.activeElement).toBe(row));
  });

  it('transitions from Home to Library search results when typing in Topbar search', async () => {
    renderApp();
    expect(useApp.getState().view).toBe('home');
    search('deposit');
    const list = await documents('Search results');
    expect(useApp.getState().view).toBe('library');
    expect(await within(list).findByRole('button', { name: /^Apartment lease/ })).toBeTruthy();
  });

  it('renders the mock library in both themes', async () => {
    act(() => useApp.getState().setTheme('vellum'));
    renderApp();
    const list = await openLibrary();
    expect(await within(list).findByText('Apartment lease')).toBeTruthy();
    expect(within(list).getAllByRole('listitem')).toHaveLength(10);
    expect(document.documentElement.dataset.theme).toBe('vellum');
    const nav = screen.getByRole('navigation', { name: 'Library navigation' });
    expect(await within(nav).findByRole('button', { name: /^Ada Kaya/ })).toBeTruthy();

    act(() => useApp.getState().setTheme('slate'));
    expect(document.documentElement.dataset.theme).toBe('slate');
    expect(within(list).getByText('Apartment lease')).toBeTruthy();
  });

  it('opens the settings and manage hosts from the topbar and sidebar; Escape closes them', async () => {
    renderApp();
    const nav = screen.getByRole('navigation', { name: 'Library navigation' });
    fireEvent.click(await within(nav).findByRole('button', { name: 'Edit Ada Kaya…' }));
    const manage = screen.getByRole('dialog', { name: 'Edit person' });
    fireEvent.keyDown(manage, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(useApp.getState().manage).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Settings' }));
    expect(screen.getByRole('dialog', { name: 'Settings' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(useApp.getState().settings).toBeNull();
  });

  it('opens a search hit on its matching page with the clause highlighted', async () => {
    const { container } = renderApp();
    search('deposit');
    const list = await documents('Search results');
    const hit = await within(list).findByRole('button', { name: /^Apartment lease/ });
    expect(within(hit).getByText('p. 2')).toBeTruthy();

    fireEvent.click(hit);
    expect(await screen.findByText('2 / 2')).toBeTruthy();
    await screen.findByAltText('Page 2 of Apartment lease');
    expect(container.querySelectorAll('.paper-highlight')).toHaveLength(1);
  });

  it('switches layout independently of theme and opens the reader as an overlay', async () => {
    renderApp();
    act(() => useApp.getState().setLayout('gallery'));
    const list = await documents();
    const card = await within(list).findByRole('button', { name: /^Studio invoice/ });
    fireEvent.click(card);
    expect(await screen.findByRole('dialog', { name: 'Document reader' })).toBeTruthy();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(card));
  });
});

describe('selection', () => {
  it('keeps a just-added document open when its view was cached without it (scan, receipt)', async () => {
    const client = createMockClient();
    renderApp(client);
    await within(await openLibrary()).findByText('Apartment lease'); // the Library list is now cached
    act(() => useApp.getState().setScope({ kind: 'inbox' }));
    await documents();
    const r = await client.importScan({ paths: ['C:\\a.jpg'], idempotencyKey: 'k-new' });
    const id = r.documentIds[0];
    // Flush mockClient's queueMicrotask(documentsChanged) so EventBridge marks cached queries stale before switching back.
    await Promise.resolve();
    act(() => {
      useApp.getState().setScope({ kind: 'library' });
      useApp.getState().open(id);
    });
    await within(await documents()).findByRole('button', { name: /^Scan / });
    await sleep(50);
    expect(useApp.getState().selectedId).toBe(id);
  });

  it('keeps a just-added document open when it sits on a page of the view not loaded yet', async () => {
    const mock = createMockClient();
    // A long view: the first page holds two documents and more follow.
    const client: DocumentClient = {
      ...mock,
      async listDocuments(req) {
        const all = await mock.listDocuments({ ...req, cursor: undefined, limit: 500 });
        return req.cursor ? { ...all, items: all.items.slice(2), nextCursor: null } : { ...all, items: all.items.slice(0, 2), nextCursor: 'more' };
      },
    };
    renderApp(client);
    await openLibrary();
    const loaded = useApp.getState().selectedId;
    const all = (await mock.listDocuments({ scope: { kind: 'library' }, filters: emptyFilters(), sort: 'newest', limit: 500 })).items;
    const deep = all[all.length - 1].id;
    act(() => useApp.getState().open(deep));
    await sleep(100);
    expect(loaded).not.toBe(deep);
    expect(useApp.getState().selectedId).toBe(deep);
  });
});

describe('search', () => {
  it('never lets a slow, superseded response replace newer results', async () => {
    const mock = createMockClient();
    let slowDone = false;
    const client: DocumentClient = {
      ...mock,
      async search(req) {
        const res = await mock.search(req);
        if (req.text === 'invoice') {
          await sleep(300);
          slowDone = true;
        }
        return res;
      },
    };
    renderApp(client);
    await openLibrary();
    search('invoice');
    await sleep(150); // past the debounce, so the slow request is in flight
    search('deposit');
    const list = await documents('Search results');
    expect(await within(list).findByRole('button', { name: /^Apartment lease/ })).toBeTruthy();
    await waitFor(() => expect(slowDone).toBe(true), { timeout: 1000 });
    await sleep(20);
    expect(within(list).queryByRole('button', { name: /^Studio invoice/ })).toBeNull();
    expect(within(list).getAllByRole('listitem')).toHaveLength(1);
  });
});

describe('keyboard: layers, shortcuts and focus', () => {
  const nav = () => screen.getByRole('navigation', { name: 'Library navigation' });

  it('Ctrl+K and I do nothing behind a dialog; Ctrl+K still works from the library', async () => {
    renderApp();
    await openLibrary();
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }));
    const tab = screen.getByRole('tab', { name: /General/ });
    tab.focus();
    const inspector = useApp.getState().inspectorOpen;
    fireEvent.keyDown(tab, { key: 'k', ctrlKey: true });
    fireEvent.keyDown(tab, { key: 'i' });
    await sleep(5);
    expect(document.activeElement).toBe(tab);
    expect(useApp.getState().inspectorOpen).toBe(inspector);

    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    fireEvent.keyDown(document.body, { key: 'k', ctrlKey: true });
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('searchbox', { name: 'Search documents' })));
  });

  it('Escape closes the Filters panel before clearing the search', async () => {
    renderApp();
    await openLibrary();
    act(() => useApp.setState({ filtersOpen: true, query: 'lease' }));
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(useApp.getState().filtersOpen).toBe(false);
    expect(useApp.getState().query).toBe('lease');
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(useApp.getState().query).toBe('');
  });

  it('F toggles the Filters panel in Library view, but not while typing or behind a dialog', async () => {
    renderApp();
    await openLibrary();
    // The panel is docked open by default.
    expect(useApp.getState().filtersOpen).toBe(true);

    fireEvent.keyDown(document.body, { key: 'f' });
    expect(useApp.getState().filtersOpen).toBe(false);

    fireEvent.keyDown(document.body, { key: 'f' });
    expect(useApp.getState().filtersOpen).toBe(true);

    // Typing inside the filter search box must not toggle the panel closed.
    const filterSearch = screen.getByRole('searchbox', { name: 'Search filters' });
    fireEvent.keyDown(filterSearch, { key: 'f' });
    expect(useApp.getState().filtersOpen).toBe(true);

    fireEvent.keyDown(document.body, { key: 'f' });
    expect(useApp.getState().filtersOpen).toBe(false);

    // Behind a modal dialog, F does nothing.
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }));
    const tab = screen.getByRole('tab', { name: /General/ });
    fireEvent.keyDown(tab, { key: 'f' });
    expect(useApp.getState().filtersOpen).toBe(false);
  });

  it('Tab stays inside the reader overlay, and Escape closes find before the reader', async () => {
    renderApp();
    act(() => useApp.getState().setLayout('gallery'));
    fireEvent.click(await within(await documents()).findByRole('button', { name: /^Studio invoice/ }));
    const reader = await screen.findByRole('dialog', { name: 'Document reader' });
    await within(reader).findByRole('button', { name: 'Find' });
    const stops = tabbables(reader);
    expect(stops.length).toBeGreaterThan(3);
    stops[stops.length - 1].focus();
    fireEvent.keyDown(stops[stops.length - 1], { key: 'Tab' });
    expect(document.activeElement).toBe(stops[0]);
    fireEvent.keyDown(stops[0], { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(stops[stops.length - 1]);

    fireEvent.click(within(reader).getByRole('button', { name: 'Find' }));
    const find = await within(reader).findByRole('textbox', { name: 'Find in document' });
    const prev = within(reader).getByRole('button', { name: 'Previous match' });
    prev.focus();
    fireEvent.keyDown(prev, { key: 'Escape' });
    expect(find.isConnected).toBe(false);
    expect(screen.getByRole('dialog', { name: 'Document reader' })).toBeTruthy();
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('Undo in a toast sends focus back to where it was', async () => {
    renderApp();
    await openLibrary();
    const box = screen.getByRole('searchbox', { name: 'Search documents' });
    act(() => useApp.getState().showToast('Moved to Trash', 'u_missing'));
    const undo = await screen.findByRole('button', { name: 'Undo' });
    box.focus();
    undo.focus();
    fireEvent.focusIn(undo, { relatedTarget: box });
    fireEvent.click(undo);
    expect(document.activeElement).toBe(box);
  });

  it('the sidebar is one tab stop: arrows move, Right reaches Manage, Left comes back', async () => {
    renderApp();
    const ada = await within(nav()).findByRole('button', { name: /^Ada Kaya/ });
    const stops = [...nav().querySelectorAll<HTMLElement>('.shell-nav-item, .shell-nav-manage')].filter((b) => b.tabIndex === 0);
    expect(stops.map((b) => b.textContent)).toEqual([expect.stringMatching(/^Home/)]);
    stops[0].focus();
    fireEvent.keyDown(stops[0], { key: 'ArrowDown' });
    expect(document.activeElement?.textContent).toMatch(/^Library/);
    ada.focus();
    fireEvent.keyDown(ada, { key: 'ArrowRight' });
    expect(document.activeElement).toBe(within(nav()).getByRole('button', { name: 'Edit Ada Kaya…' }));
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowLeft' });
    expect(document.activeElement).toBe(ada);
    fireEvent.click(ada);
    await waitFor(() => expect(ada.tabIndex).toBe(0));
  });

  it('people who share a name are told apart in the sidebar', async () => {
    const client = createMockClient();
    await client.savePerson({ name: 'Ada Kaya', note: 'Neighbour', aliases: [] });
    renderApp(client);
    expect(await within(nav()).findByRole('button', { name: /^Ada Kaya \(Neighbour\)/ })).toBeTruthy();
    expect(within(nav()).getByRole('button', { name: /^Ada Kaya \(0 documents\)|^Ada Kaya \(\d+ documents?\)/ })).toBeTruthy();
  });

  it('in a narrow window the sidebar opens as a drawer; Escape closes it and returns focus', async () => {
    const real = window.matchMedia;
    window.matchMedia = ((q: string) => ({
      matches: q.includes('max-width'), media: q, addEventListener() {}, removeEventListener() {},
    })) as unknown as typeof window.matchMedia;
    try {
      renderApp();
      await openLibrary();
      const toggle = screen.getByRole('button', { name: 'Library navigation' });
      toggle.focus();
      fireEvent.click(toggle);
      await waitFor(() => expect(nav().contains(document.activeElement)).toBe(true));
      expect(toggle.getAttribute('aria-expanded')).toBe('true');
      expect(document.querySelector('.app-library')?.hasAttribute('inert')).toBe(true);
      fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
      await waitFor(() => expect(document.activeElement).toBe(toggle));
      expect(useApp.getState().navOpen).toBe(false);
    } finally {
      window.matchMedia = real;
    }
  });

  it('at 1093px split collapses the inspector so the reader keeps its width; gallery gets it back', async () => {
    const real = window.matchMedia;
    window.matchMedia = ((q: string) => ({
      matches: q === '(max-width: 1279px)', media: q, addEventListener() {}, removeEventListener() {},
    })) as unknown as typeof window.matchMedia;
    try {
      renderApp();
      act(() => useApp.getState().setLayout('split'));
      await openLibrary();
      await waitFor(() => expect(useApp.getState().inspectorOpen).toBe(false));
      act(() => useApp.getState().setLayout('gallery'));
      await waitFor(() => expect(useApp.getState().inspectorOpen).toBe(true));
    } finally {
      window.matchMedia = real;
    }
  });

  it('keeps focus nearby when the focused control is removed', async () => {
    renderApp();
    const list = await openLibrary();
    const rows = await within(list).findAllByRole('button', { name: /^(IMG_4821|Residence 04)/ });
    rows[0].focus();
    fireEvent.keyDown(rows[0], { key: 'ArrowDown', shiftKey: true });
    const bar = await screen.findByRole('group', { name: '2 documents selected' });
    const clear = within(bar).getAllByRole('button').at(-1)!;
    clear.focus();
    act(() => useApp.getState().setSelection([]));
    await waitFor(() => expect(document.activeElement).not.toBe(document.body));
  });
});

describe('Add files menu', () => {
  it('offers Files… and Folder…, each going straight to its picker', async () => {
    const client = createMockClient();
    const kinds: string[] = [];
    client.pickImportPaths = async (kind) => {
      kinds.push(kind);
      return [];
    };
    renderApp(client);
    await openLibrary();
    const add = screen.getByRole('button', { name: 'Add files' });
    expect(add.getAttribute('aria-haspopup')).toBe('menu');
    fireEvent.click(add);
    expect(screen.getByRole('menu', { name: 'Add to library' })).toBeTruthy();
    fireEvent.click(screen.getByRole('menuitem', { name: /Folder…/ }));
    await waitFor(() => expect(kinds).toEqual(['folder']));
    expect(document.activeElement).toBe(add);
    fireEvent.click(add);
    fireEvent.click(screen.getByRole('menuitem', { name: /Files…/ }));
    await waitFor(() => expect(kinds).toEqual(['folder', 'files']));
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

describe('keyboard and batch actions', () => {
  it('arrows move focus, Shift+arrow selects a range, and Trash offers one Undo', async () => {
    renderApp();
    const list = await openLibrary();
    const rows = await within(list).findAllByRole('button', { name: /^(IMG_4821|Residence 04|Studio invoice)/ });
    rows[0].focus();
    fireEvent.keyDown(rows[0], { key: 'ArrowDown' });
    await waitFor(() => expect(document.activeElement?.getAttribute('data-doc-id')).toBe('d_residence'));
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown', shiftKey: true });
    const bar = await screen.findByRole('group', { name: '2 documents selected' });

    const trash = within(bar).getByRole('button', { name: 'Trash' });
    trash.focus(); // as a real click does
    fireEvent.click(trash);
    const toast = await screen.findByText('2 documents moved to Trash');
    await waitFor(() => expect(within(list).getAllByRole('listitem')).toHaveLength(8));
    // The bar went away with the documents: focus continues in the list, not on a header chip.
    await waitFor(() => expect(list.contains(document.activeElement)).toBe(true));
    fireEvent.click(within(toast.closest('.app-toast') as HTMLElement).getByRole('button', { name: 'Undo' }));
    await waitFor(() => expect(within(list).getAllByRole('listitem')).toHaveLength(10));
  });

  it('Delete on the last document keeps focus in the list', async () => {
    renderApp();
    const list = await openLibrary();
    const first = (await within(list).findAllByRole('button'))[0];
    first.focus();
    fireEvent.keyDown(first, { key: 'End' });
    await waitFor(() => expect(document.activeElement).toBe(within(list).getAllByRole('listitem').at(-1)!.querySelector('[data-focus]')));
    fireEvent.keyDown(document.activeElement!, { key: 'Delete' });
    await screen.findByText('1 document moved to Trash');
    await waitFor(() => expect(within(list).getAllByRole('listitem')).toHaveLength(9));
    await waitFor(() => expect(list.contains(document.activeElement)).toBe(true));
  });

  it('selects and deselects all documents from the List header checkbox and BatchBar', async () => {
    renderApp();
    const list = await openLibrary();
    await within(list).findAllByRole('listitem');

    // Header checkbox selects every document in the view and toggles back off.
    const selectAll = screen.getByRole<HTMLInputElement>('checkbox', { name: 'Select all documents' });
    expect(selectAll.checked).toBe(false);
    expect(selectAll.indeterminate).toBe(false);
    fireEvent.click(selectAll);

    await screen.findByRole('group', { name: '10 documents selected' });
    const deselectAll = screen.getByRole<HTMLInputElement>('checkbox', { name: 'Deselect all documents' });
    expect(deselectAll.checked).toBe(true);
    expect(deselectAll.indeterminate).toBe(false);

    fireEvent.click(deselectAll);
    expect(screen.queryByRole('group', { name: /selected/ })).toBeNull();

    // Selecting one row marks the header checkbox indeterminate and exposes "Select all 10" in BatchBar.
    const firstRowBox = within(list).getAllByRole<HTMLInputElement>('checkbox')[0];
    fireEvent.click(firstRowBox);
    const bar = await screen.findByRole('group', { name: '1 document selected' });
    expect(screen.getByRole<HTMLInputElement>('checkbox', { name: 'Select all documents' }).indeterminate).toBe(true);

    fireEvent.click(within(bar).getByRole('button', { name: 'Select all 10' }));
    await screen.findByRole('group', { name: '10 documents selected' });
  });
});
