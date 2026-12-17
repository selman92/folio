import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useApp } from '../app/state';
import { ClientProvider, createMockClient, type DocumentClient } from '../client';
import { useImport } from '../import/actions';
import { looksLikeParsableReceipt, parseStructuredReceipt, receiptToCsv } from './parseReceiptText';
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

  it('switches tall receipts to scroll-to-read width mode with Fit whole toggle and high-res x2', async () => {
    const scales: string[] = [];
    const { container } = setup({ selectedId: 'd_img4821', page: 1 }, (c) => {
      const getDoc = c.getDocument.bind(c);
      const getPage = c.getPage.bind(c);
      c.getDocument = async (id) => ({ ...(await getDoc(id)), hasSourceScan: true });
      c.getPage = async (r) => {
        scales.push(r.scale);
        return { ...(await getPage(r)), width: 340, height: 4200 };
      };
    });

    await screen.findByAltText('Page 1 of IMG_4821');
    const paper = container.querySelector('.rd-paper') as HTMLElement;
    expect(paper.dataset.tall).toBe('true');
    expect(paper.dataset.fit).toBeUndefined();
    expect(scales).toContain('x2');
    expect(screen.getByRole('button', { name: /Zoom 100%/ })).toBeTruthy();

    // Toggle whole-receipt overview and step back in smoothly
    fireEvent.click(screen.getByRole('button', { name: 'Fit whole receipt' }));
    expect(paper.dataset.fit).toBe('page');
    expect(screen.getByRole('button', { name: /Zoom Whole/ })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Zoom in' }));
    expect(paper.dataset.fit).toBeUndefined();
    expect(screen.getByRole('button', { name: /Zoom 100%/ })).toBeTruthy();
  });

  it('offers an Items view for structured receipts with live filtering, filtered subtotal, and CSV copy', async () => {
    const receiptText = [
      'ЖАНЕТ',
      'СВИЛЕНГРАД',
      '2026-10-17 18:24',
      '#04731',
      'Бонбони Рошен асортимент  2.99',
      'Шоколад Линдт Линдор (2 × 7.36)  14.72',
      'Шоколад Линдт 85%  7.89',
      'Subtotal: 25.60',
      'TOTAL: 25.60',
      'CARD',
    ].join('\n');

    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.assign(navigator, { clipboard: { writeText } });

    setup({ selectedId: 'd_img4821', page: 1 }, (c) => {
      const getPage = c.getPage.bind(c);
      c.getPage = async (r) => ({ ...(await getPage(r)), width: 340, height: 3800, extractedText: receiptText });
    });

    await screen.findByAltText('Page 1 of IMG_4821');
    fireEvent.click(screen.getByRole('tab', { name: 'Items' }));

    expect(await screen.findByText('ЖАНЕТ')).toBeTruthy();
    expect(screen.getByText('3 items')).toBeTruthy();
    expect(screen.getByText('2 × 7.36')).toBeTruthy();

    // Filter to Lindt items and check live filtered subtotal
    fireEvent.change(screen.getByRole('searchbox', { name: 'Filter receipt items' }), { target: { value: 'Линдт' } });
    expect(screen.getByText(/Filtered subtotal: 22\.61/)).toBeTruthy();
    expect(screen.queryByText('Бонбони Рошен асортимент')).toBeNull();

    // Copy CSV
    fireEvent.click(screen.getByRole('button', { name: 'Copy CSV' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    expect(writeText.mock.calls[0][0]).toContain('Item,Quantity,Price');
    expect(writeText.mock.calls[0][0]).toContain('Шоколад Линдт Линдор,2 × 7.36,14.72');
  });

  it('offers a Text view toggle for non-receipt documents with extracted text', async () => {
    setup({ selectedId: 'd_lease', page: 1 });
    await screen.findByAltText('Page 1 of Apartment lease');
    fireEvent.click(screen.getByRole('tab', { name: 'Text' }));
    expect(await screen.findByRole('region', { name: 'Extracted text' })).toBeTruthy();
    expect(screen.getByText(/Residential Lease Agreement/)).toBeTruthy();
  });

  it('parseStructuredReceipt returns null for prose and formats CSV cleanly', () => {
    expect(parseStructuredReceipt('This is an ordinary apartment lease agreement.\nSecond line.')).toBeNull();
    const parsed = parseStructuredReceipt('MİGROS\n2026-12-12 16:42\nSüt 1L (2 × 42.50)  ₺85.00\nEkmek, Tam Buğday  ₺35.00\nTOTAL: ₺120.00');
    expect(parsed).not.toBeNull();
    expect(parsed!.currency).toBe('₺');
    expect(parsed!.items).toHaveLength(2);
    expect(receiptToCsv(parsed!)).toContain('"Ekmek, Tam Buğday",,₺35.00');
  });

  it('parses Migros e-Arşiv Fatura PDFs into live Receipt and Items views and supports Parse with AI', async () => {
    const migrosPdfText = [
      'MİGROS TİCARET.A.Ş.',
      'e-Arşiv Fatura',
      'Mağaza: 5523-5M HIPER 5M EDİRNE KİPA AVM',
      'Fatura Tarihi: 16-05-2026',
      'Düzenleme Saati: 08:29:00',
      'Sipariş No: 876922617',
      'Ürün Kodu Ürün Barkodu Ürün Adı Miktar Birim Birim Fiyat Brüt Tutar İskonto Tutar İsk. Sonrası Brüt Tutar KDV',
      '11010010 8690565100530 PINAR SÜT 1 L 1 Adet 75,00 75.00 75.00 1',
      '28087000 0414048000005 DOMATES SALKIM KG 1 Kg 154,50 154.50 154.50 1',
      '31100290 8001841742236 PRIMA PRM.CARE EKO 2 BEDEN 4-8 KG 60 ADET 4 Adet 899,95 3599.80 1799.90 1799.90 10',
      'ARA TOPLAM : 2251.80',
      'TUTAR İNDİRİMLERİ : 0.00',
      'FATURA TOPLAMI : 2251.80',
      'TOPLAM KDV : 184.24',
    ].join('\n');

    const local = parseStructuredReceipt(migrosPdfText);
    expect(local).not.toBeNull();
    expect(local!.merchant).toBe('MİGROS');
    expect(local!.subtitle).toBe('5523-5M HIPER 5M EDİRNE KİPA AVM');
    expect(local!.dateTime).toBe('2026-05-16 08:29');
    expect(local!.receiptNumber).toBe('876922617');
    expect(local!.items).toHaveLength(3);
    expect(local!.items[2]).toMatchObject({
      name: 'PRIMA PRM.CARE EKO 2 BEDEN 4-8 KG 60 ADET',
      quantity: '4 Adet × 899.95',
      price: '₺1799.90',
    });
    expect(local!.total).toBe('₺2251.80');
    expect(local!.tax).toBe('₺184.24');

    const parseSpy = vi.fn();
    setup({ selectedId: 'd_invoice', page: 1 }, (c) => {
      const getPage = c.getPage.bind(c);
      c.getPage = async (r) => ({ ...(await getPage(r)), extractedText: migrosPdfText });
      c.parseDocumentReceipt = async (id) => {
        parseSpy(id);
        return {
          title: '2026-05-16 Migros Market Fişi',
          merchant: 'MİGROS',
          subtitle: 'EDİRNE KİPA AVM',
          date: '2026-05-16',
          time: '08:29',
          receiptNumber: '876922617',
          currency: '₺',
          items: [
            { name: 'Pınar Süt 1L', price: '75.00' },
            { name: 'Domates Salkım', quantity: '1 Kg', price: '154.50' },
          ],
          subtotal: '229.50',
          tax: '18.42',
          total: '229.50',
          rawText: migrosPdfText,
          parser: 'cli:claude',
        };
      };
    });

    await screen.findByAltText('Page 1 of Studio invoice');
    expect(screen.getByRole('tab', { name: 'Image' })).toBeTruthy();
    expect(screen.getByRole('tab', { name: 'Receipt' })).toBeTruthy();
    expect(screen.getByRole('tab', { name: 'Items' })).toBeTruthy();

    fireEvent.click(screen.getByRole('tab', { name: 'Receipt' }));
    const receiptImg = await screen.findByAltText('Receipt view of Studio invoice');
    expect(receiptImg.getAttribute('src')).toContain('data:image/svg+xml');
    expect(screen.getByText('Basic rules')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Read with AI' }));
    await waitFor(() => expect(parseSpy).toHaveBeenCalledWith('d_invoice'));
    expect(await screen.findByText('Read by Claude Code')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Read again' })).toBeTruthy();

    fireEvent.click(screen.getByRole('tab', { name: 'Items' }));
    expect(await screen.findByText('Pınar Süt 1L')).toBeTruthy();
    expect(screen.getByText('Domates Salkım')).toBeTruthy();
  });

  it('names the local model that read a receipt', async () => {
    const text = [
      'MİGROS TİCARET.A.Ş.',
      'e-Arşiv Fatura',
      'Fatura Tarihi: 16-05-2026',
      'Ürün Kodu Ürün Barkodu Ürün Adı Miktar Birim Birim Fiyat Brüt Tutar İskonto Tutar İsk. Sonrası Brüt Tutar KDV',
      '11010010 8690565100530 PINAR SÜT 1 L 1 Adet 75,00 75.00 75.00 1',
      '28087000 0414048000005 DOMATES SALKIM KG 1 Kg 154,50 154.50 154.50 1',
      'ARA TOPLAM : 229.50',
      'FATURA TOPLAMI : 229.50',
      'TOPLAM KDV : 18.42',
    ].join('\n');
    setup({ selectedId: 'd_invoice', page: 1 }, (c) => {
      const getPage = c.getPage.bind(c);
      c.getPage = async (r) => ({ ...(await getPage(r)), extractedText: text });
      c.parseDocumentReceipt = async () => ({
        title: '2026-05-16 Migros Market Fişi',
        merchant: 'MİGROS',
        date: '2026-05-16',
        currency: '₺',
        items: [{ name: 'Pınar Süt 1L', price: '75.00' }],
        tax: '18.42',
        total: '229.50',
        rawText: text,
        parser: 'local:ollama:qwen2.5:7b',
      });
    });

    await screen.findByAltText('Page 1 of Studio invoice');
    fireEvent.click(screen.getByRole('tab', { name: 'Receipt' }));
    await screen.findByAltText('Receipt view of Studio invoice');
    fireEvent.click(screen.getByRole('button', { name: 'Read with AI' }));
    expect(await screen.findByText('Read by Ollama (qwen2.5:7b)')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Read again' })).toBeTruthy();
  });

  it('offers Parse receipt button for unrecognized retail receipts and switches to Receipt view after parsing', async () => {
    const messyReceiptText = [
      'MARKET EXPRES',
      'KDV 18.00',
      'ARA TOPLAM 180.00',
      'GENEL TOPLAM 198.00',
    ].join('\n');
    expect(looksLikeParsableReceipt(messyReceiptText)).toBe(true);
    expect(looksLikeParsableReceipt('This is an ordinary apartment lease agreement.')).toBe(false);

    setup({ selectedId: 'd_invoice', page: 1 }, (c) => {
      const getPage = c.getPage.bind(c);
      c.getPage = async (r) => ({ ...(await getPage(r)), extractedText: messyReceiptText });
    });

    await screen.findByAltText('Page 1 of Studio invoice');
    expect(screen.queryByRole('tab', { name: 'Receipt' })).toBeNull();
    const parseBtn = await screen.findByRole('button', { name: 'Read as receipt' });
    fireEvent.click(parseBtn);

    expect(await screen.findByAltText('Receipt view of Studio invoice')).toBeTruthy();
    expect(screen.getByRole('tab', { name: 'Receipt' })).toBeTruthy();
    expect(screen.getByRole('tab', { name: 'Items' })).toBeTruthy();
  });
});
