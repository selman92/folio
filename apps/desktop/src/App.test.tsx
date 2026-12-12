import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { App } from './App';
import { useApp } from './app/state';
import { ClientProvider, createMockClient, type DocumentClient } from './client';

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
const search = (text: string) => fireEvent.change(screen.getByRole('searchbox', { name: 'Search documents' }), { target: { value: text } });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('app frame', () => {
  it('renders the mock library in both themes', async () => {
    act(() => useApp.getState().setTheme('vellum'));
    renderApp();
    const list = await documents();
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
    fireEvent.click(await within(nav).findByRole('button', { name: 'Manage Ada Kaya…' }));
    const manage = screen.getByRole('dialog', { name: /Ada Kaya/ });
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
    await documents();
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

describe('keyboard and batch actions', () => {
  it('arrows move focus, Shift+arrow selects a range, and Trash offers one Undo', async () => {
    renderApp();
    const list = await documents();
    const rows = await within(list).findAllByRole('button', { name: /^(IMG_4821|Residence 04|Studio invoice)/ });
    rows[0].focus();
    fireEvent.keyDown(rows[0], { key: 'ArrowDown' });
    await waitFor(() => expect(document.activeElement?.getAttribute('data-doc-id')).toBe('d_residence'));
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown', shiftKey: true });
    const bar = await screen.findByRole('group', { name: '2 files selected' });

    fireEvent.click(within(bar).getByRole('button', { name: 'Trash' }));
    const toast = await screen.findByText('2 files moved to Trash');
    await waitFor(() => expect(within(list).getAllByRole('listitem')).toHaveLength(8));
    fireEvent.click(within(toast.closest('.app-toast') as HTMLElement).getByRole('button', { name: 'Undo' }));
    await waitFor(() => expect(within(list).getAllByRole('listitem')).toHaveLength(10));
  });
});
