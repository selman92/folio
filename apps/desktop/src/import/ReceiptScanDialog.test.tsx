import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useApp } from '../app/state';
import { ClientProvider, createMockClient, type DocumentClient, type FolioEvent, type ReceiptProgress } from '../client';
import { Topbar } from '../shell/Topbar';
import { requestImport } from './actions';
import { ImportHost } from './ImportHost';

const initial = useApp.getState();

afterEach(() => {
  cleanup();
  useApp.setState(initial, true);
  vi.restoreAllMocks();
});

function setup(client: DocumentClient = createMockClient()) {
  render(
    <ClientProvider client={client}>
      <Topbar />
      <ImportHost />
    </ClientProvider>,
  );
  return client;
}

describe('Receipt scanner', () => {
  it('Scan menu offers Scan receipt… and Scan document…', async () => {
    const client = setup();
    const pick = vi.spyOn(client, 'pickImportPaths').mockResolvedValueOnce([]);
    const scanBtn = screen.getByRole('button', { name: 'Scan' });
    fireEvent.click(scanBtn);
    expect(screen.getByRole('menuitem', { name: /Scan receipt…/ })).toBeTruthy();
    expect(screen.getByRole('menuitem', { name: /Scan document…/ })).toBeTruthy();
    fireEvent.click(screen.getByRole('menuitem', { name: /Scan receipt…/ }));
    await waitFor(() => expect(pick).toHaveBeenCalledWith('receipt'));
  });

  it('parses a supermarket receipt, previews the generated document, allows editing, and saves with source scan hidden', async () => {
    const client = setup();
    const importReceipt = vi.spyOn(client, 'importReceipt');
    act(() => requestImport('receipt'));

    // Preview loads with parsed products and live receipt preview image.
    const merchantInput = await screen.findByRole<HTMLInputElement>('textbox', { name: 'Store' });
    expect(merchantInput.value).toBe('MİGROS');
    const previewImg = screen.getByRole<HTMLImageElement>('img', { name: /Generated receipt preview for MİGROS/ });
    expect(previewImg.src).toContain('data:image/svg+xml');
    expect(decodeURIComponent(previewImg.src)).toContain('Tam Yağlı Süt 1L');
    expect(decodeURIComponent(previewImg.src)).toContain('463.90');

    // Edit first product name and verify live preview updates.
    const firstItem = screen.getByRole<HTMLInputElement>('textbox', { name: 'Item 1 name' });
    fireEvent.change(firstItem, { target: { value: 'Organik Süt 1L' } });
    expect(decodeURIComponent(previewImg.src)).toContain('Organik Süt 1L');

    // Confirm and save.
    fireEvent.click(screen.getByRole('button', { name: 'Save receipt' }));
    await waitFor(() => expect(importReceipt).toHaveBeenCalledTimes(1));
    expect(importReceipt.mock.calls[0][0]).toMatchObject({
      sourcePaths: ['C:\\Scans\\migros_receipt.jpg'],
      receipt: expect.objectContaining({ merchant: 'MİGROS' }),
    });
    const savedId = (await importReceipt.mock.results[0].value).documentIds[0];
    const saved = await client.getDocument(savedId);
    expect(saved.hasSourceScan).toBe(true);
    expect(saved.reviewState).toBe('reviewed');
  });

  it('adds a second photo of a long receipt, re-parses both, and saves them in order', async () => {
    const client = setup();
    const parse = vi.spyOn(client, 'parseReceipt');
    const importReceipt = vi.spyOn(client, 'importReceipt');
    act(() => requestImport('receipt'));
    await screen.findByRole('textbox', { name: 'Store' });
    expect(screen.getByRole('button', { name: 'Remove photo 1' })).toHaveProperty('disabled', true);

    fireEvent.click(screen.getByRole('button', { name: 'Add photos' }));
    await waitFor(() => expect(parse).toHaveBeenCalledTimes(2));
    const both = parse.mock.calls[1][0].paths;
    expect(both).toHaveLength(2);
    expect(both[0]).toBe('C:\\Scans\\migros_receipt.jpg');

    // Bottom photo first, then back: order is what the user sets.
    await screen.findByRole('button', { name: 'Move photo 2 up' });
    fireEvent.click(screen.getByRole('button', { name: 'Move photo 2 up' }));
    await waitFor(() => expect(parse).toHaveBeenCalledTimes(3));
    expect(parse.mock.calls[2][0].paths).toEqual([both[1], both[0]]);

    await screen.findByRole('textbox', { name: 'Store' });
    fireEvent.click(screen.getByRole('button', { name: 'Save receipt' }));
    await waitFor(() => expect(importReceipt).toHaveBeenCalledTimes(1));
    expect(importReceipt.mock.calls[0][0].sourcePaths).toEqual([both[1], both[0]]);
  });

  it('translates products into the chosen language and saves the translations', async () => {
    localStorage.removeItem('folio.receiptTranslateTo');
    const client = setup();
    const parse = vi.spyOn(client, 'parseReceipt');
    const importReceipt = vi.spyOn(client, 'importReceipt');
    act(() => requestImport('receipt'));
    await screen.findByRole('textbox', { name: 'Store' });
    expect(screen.queryByRole('textbox', { name: 'Item 1 translation' })).toBeNull();

    fireEvent.change(screen.getByRole('combobox', { name: 'Translate items to' }), { target: { value: 'en' } });
    await waitFor(() => expect(parse).toHaveBeenLastCalledWith(expect.objectContaining({ translateTo: 'en' })));
    const translation = await screen.findByRole<HTMLInputElement>('textbox', { name: 'Item 1 translation' });
    expect(translation.value).toBe('Whole Milk 1L');
    const preview = screen.getByRole<HTMLImageElement>('img', { name: /Generated receipt preview/ });
    expect(decodeURIComponent(preview.src)).toContain('Whole Milk 1L');
    expect(localStorage.getItem('folio.receiptTranslateTo')).toBe('en');

    fireEvent.click(screen.getByRole('button', { name: 'Save receipt' }));
    await waitFor(() => expect(importReceipt).toHaveBeenCalledTimes(1));
    expect(importReceipt.mock.calls[0][0].receipt.items[0]).toMatchObject({ name: 'Tam Yağlı Süt 1L', translation: 'Whole Milk 1L' });
    localStorage.removeItem('folio.receiptTranslateTo');
  });

  it('shows live progress for its own parse and ignores other requests', async () => {
    const client = createMockClient();
    const listeners = new Set<(e: FolioEvent) => void>();
    vi.spyOn(client, 'subscribe').mockImplementation((l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    });
    const parse = vi.spyOn(client, 'parseReceipt').mockReturnValue(new Promise(() => {}));
    setup(client);
    act(() => requestImport('receipt'));
    await waitFor(() => expect(parse).toHaveBeenCalledTimes(1));
    const requestId = parse.mock.calls[0][0].requestId!;
    expect(requestId).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
    expect(screen.getByText(/Photo 1 · reading…/)).toBeTruthy();

    const base = { photos: 1, lines: 0, script: null, preview: [], parser: null };
    const send = (e: Partial<ReceiptProgress>) =>
      act(() => listeners.forEach((l) => l({ type: 'receiptProgress', ...base, requestId, stage: 'reading', photo: 1, ...e })));
    send({ stage: 'read', lines: 48, script: 'eslav', preview: ['ЛИДЛ БЪЛГАРИЯ', 'Хляб 1,99'] });
    expect(screen.getByText('Photo 1 · 48 lines · Cyrillic')).toBeTruthy();
    expect(screen.getByText('ЛИДЛ БЪЛГАРИЯ')).toBeTruthy();

    send({ requestId: 'someone-else', stage: 'structuring', photo: 0, lines: 7, parser: 'cli:codex' });
    expect(screen.queryByText(/Codex/)).toBeNull();
    send({ stage: 'structuring', photo: 0, lines: 48, parser: 'cli:claude' });
    expect(screen.getByText('Claude Code is structuring 48 lines…')).toBeTruthy();
    expect(screen.getByText('0:00')).toBeTruthy();
  });

  it('names a local model while structuring and after reading the receipt', async () => {
    localStorage.removeItem('folio.receiptTranslateTo');
    const client = createMockClient();
    const listeners = new Set<(e: FolioEvent) => void>();
    vi.spyOn(client, 'subscribe').mockImplementation((l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    });
    const realParse = client.parseReceipt.bind(client);
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    const parse = vi.spyOn(client, 'parseReceipt').mockImplementation(async (req) => {
      const parsed = await realParse(req);
      await gate;
      return { ...parsed, parser: 'local:ollama:qwen2.5:7b', aiError: undefined };
    });
    setup(client);
    act(() => requestImport('receipt'));
    await waitFor(() => expect(parse).toHaveBeenCalled());
    await screen.findByText(/Photo 1 · reading…/);
    const requestId = parse.mock.calls[parse.mock.calls.length - 1][0].requestId!;

    act(() =>
      listeners.forEach((l) =>
        l({
          type: 'receiptProgress', requestId, stage: 'structuring', photo: 0, photos: 1, lines: 12,
          script: null, preview: [], parser: 'local:ollama:qwen2.5:7b',
        }),
      ),
    );
    expect(screen.getByText('Ollama (qwen2.5:7b) is structuring the receipt')).toBeTruthy();
    expect(screen.getByText('Ollama (qwen2.5:7b) is structuring 12 lines…')).toBeTruthy();

    await act(async () => release());
    expect(await screen.findByText('Read by Ollama (qwen2.5:7b)')).toBeTruthy();
  });

  it('re-parses in the chosen receipt language and shows the detected one on auto', async () => {
    const client = setup();
    const parse = vi.spyOn(client, 'parseReceipt');
    act(() => requestImport('receipt'));
    await screen.findByRole('textbox', { name: 'Store' });
    const select = screen.getByRole<HTMLSelectElement>('combobox', { name: 'Receipt language' });
    expect(select.selectedOptions[0].textContent).toBe('Auto-detect: Türkçe (Turkish)');

    fireEvent.change(select, { target: { value: 'bg' } });
    await waitFor(() => expect(parse).toHaveBeenLastCalledWith(expect.objectContaining({ sourceLanguage: 'bg' })));
    await screen.findByRole('textbox', { name: 'Store' });
    expect(screen.getByRole<HTMLSelectElement>('combobox', { name: 'Receipt language' }).value).toBe('bg');
  });
});
