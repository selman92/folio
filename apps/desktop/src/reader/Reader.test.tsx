import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { useApp } from '../app/state';
import { ClientProvider, createMockClient, type DocumentClient } from '../client';
import { useImport } from '../import/actions';
import { Reader } from './Reader';
import { nextZoom, useReader } from './readerState';

const initial = useApp.getState();

afterEach(() => {
  cleanup();
  useApp.setState(initial, true);
  useReader.setState({ views: {}, evidence: null });
});

function setup(state: Partial<ReturnType<typeof useApp.getState>>, patch?: (c: DocumentClient) => void) {
  const client = createMockClient();
  patch?.(client);
  act(() => useApp.setState(state));
  const view = render(
    <ClientProvider client={client}>
      <Reader />
    </ClientProvider>,
  );
  return { client, container: view.container };
}

const pct = (el: Element, prop: 'left' | 'top' | 'width' | 'height') => parseFloat((el as HTMLElement).style[prop]);

describe('Reader', () => {
  it('places search highlights and the text layer as fractions of the page', async () => {
    const { container } = setup({ selectedId: 'd_lease', page: 2, query: 'deposit' }, (c) => {
      const get = c.getPage.bind(c);
      c.getPage = async (r) => ({ ...(await get(r)), textBoxes: [{ text: 'Security Deposit', rect: { x: 0.07, y: 0.33, w: 0.4, h: 0.03 } }] });
    });
    await screen.findByAltText('Page 2 of Apartment lease');
    const hl = container.querySelector('.rd-hl')!;
    expect(pct(hl, 'left')).toBeCloseTo(6);
    expect(pct(hl, 'top')).toBeCloseTo((202 / 552) * 100);
    expect(pct(hl, 'width')).toBeCloseTo(88);
    const text = screen.getByText('Security Deposit');
    expect(pct(text, 'top')).toBeCloseTo(33);
  });

  it('shows a text document as its text, with the search words marked', async () => {
    const { container } = setup({ selectedId: 'd_lease', page: 1, query: 'kombi' }, (c) => {
      const get = c.getPage.bind(c);
      c.getPage = async (r) => ({ ...(await get(r)), imageUrl: null, text: '# Notes\nKombi bakımı Çarşamba günü' });
    });
    const mark = await screen.findByText('Kombi');
    expect(mark.tagName).toBe('MARK');
    expect(container.querySelector('.rd-plain-text')!.textContent).toBe('# Notes\nKombi bakımı Çarşamba günü');
    expect(container.querySelector('.rd-skeleton')).toBeNull();
  });

  it('draws review evidence on its page', async () => {
    const { container } = setup({ selectedId: 'd_img4821' });
    act(() => useReader.getState().setEvidence({
      documentId: 'd_img4821', items: [{ page: 1, text: 'CUSTOMER / ADA KAYA', rect: { x: 0.1, y: 0.25, w: 0.8, h: 0.04 } }],
    }));
    await screen.findByAltText('Page 1 of IMG_4821');
    expect(pct(container.querySelector('.rd-evidence')!, 'top')).toBeCloseTo(25);
  });

  it('remembers page and zoom per revision', async () => {
    const { container } = setup({ selectedId: 'd_lease', page: 1 });
    const canvas = await screen.findByRole('region', { name: 'Page 1 of 2' });
    fireEvent.keyDown(canvas, { key: 'PageDown' });
    expect(await screen.findByText('2 / 2')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Zoom in' }));

    act(() => useApp.getState().open('d_invoice'));
    await screen.findByAltText('Page 1 of Studio invoice');
    act(() => useApp.getState().open('d_lease'));
    expect(await screen.findByText('2 / 2')).toBeTruthy();
    await screen.findByAltText('Page 2 of Apartment lease');
    expect((container.querySelector('.rd-paper') as HTMLElement).style.getPropertyValue('--rd-zoom')).toBe('1.25');
    expect(nextZoom(1.25, -1)).toBe(1);
  });

  it('Enter in the page field goes to the page and closes the field for good', async () => {
    setup({ selectedId: 'd_lease', page: 1 });
    fireEvent.click(await screen.findByRole('button', { name: '1 / 2' }));
    const field = screen.getByRole('spinbutton', { name: 'Go to page, 1 to 2' });
    fireEvent.change(field, { target: { value: '2' } });
    // Not prevented, the Enter's keypress would activate the page button that takes focus and reopen the field.
    expect(fireEvent.keyDown(field, { key: 'Enter' })).toBe(false);
    expect(await screen.findByRole('button', { name: '2 / 2' })).toBeTruthy();
  });

  it('a search hit keeps its own page over the remembered one', async () => {
    useReader.getState().remember('r_lease', { page: 1 });
    setup({ selectedId: 'd_lease', page: 2, query: 'deposit' });
    expect(await screen.findByText('2 / 2')).toBeTruthy();
  });

  it('shows a recovery card with its next action when there is nothing to draw', async () => {
    setup({ selectedId: 'd_lease' }, (c) => {
      const getDoc = c.getDocument.bind(c);
      const getPage = c.getPage.bind(c);
      c.getDocument = async (id) => ({ ...(await getDoc(id)), flags: ['needsPassword', 'indexing'] });
      c.getPage = async (r) => ({ ...(await getPage(r)), imageUrl: null });
    });
    expect(await screen.findByRole('group', { name: 'Waiting for password' })).toBeTruthy();
    expect(screen.getByRole('group', { name: 'Text still indexing' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Enter password' }));
    expect(useImport.getState().flow).toMatchObject({ step: 'password' });
  });

  it('a format with no pages and nothing queued says there is no preview instead of loading forever', async () => {
    setup({ selectedId: 'd_lease' }, (c) => {
      const getDoc = c.getDocument.bind(c);
      c.getDocument = async (id) => ({ ...(await getDoc(id)), format: 'XYZ', pageCount: 0, flags: [] });
    });
    expect(await screen.findByRole('group', { name: 'No preview for this format' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Open original' })).toBeTruthy();
    expect(screen.queryByRole('img', { name: 'Loading page' })).toBeNull();
  });

  it('finds within the document with Ctrl+F and jumps to the matching page', async () => {
    setup({ selectedId: 'd_lease', page: 1 });
    await screen.findByAltText('Page 1 of Apartment lease');
    fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
    const input = await screen.findByRole('textbox', { name: 'Find in document' });
    fireEvent.change(input, { target: { value: 'deposit' } });
    fireEvent.submit(input.closest('form')!);
    await waitFor(() => expect(useApp.getState().page).toBe(2));
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(screen.queryByRole('textbox', { name: 'Find in document' })).toBeNull();
  });
});
