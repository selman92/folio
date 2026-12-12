import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useApp } from '../app/state';
import { ClientProvider, createMockClient, type DocumentClient } from '../client';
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
    const merchantInput = await screen.findByRole<HTMLInputElement>('textbox', { name: 'Store or merchant' });
    expect(merchantInput.value).toBe('MİGROS');
    const previewImg = screen.getByRole<HTMLImageElement>('img', { name: /Generated receipt preview for MİGROS/ });
    expect(previewImg.src).toContain('data:image/svg+xml');
    expect(decodeURIComponent(previewImg.src)).toContain('Tam Yağlı Süt 1L');
    expect(decodeURIComponent(previewImg.src)).toContain('463.90');

    // Edit first product name and verify live preview updates.
    const firstItem = screen.getByRole<HTMLInputElement>('textbox', { name: 'Product 1 name' });
    fireEvent.change(firstItem, { target: { value: 'Organik Süt 1L' } });
    expect(decodeURIComponent(previewImg.src)).toContain('Organik Süt 1L');

    // Confirm and save.
    fireEvent.click(screen.getByRole('button', { name: 'Confirm & save receipt' }));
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
});
