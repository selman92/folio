import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useApp } from '../app/state';
import { ClientProvider, createMockClient, type DocumentClient, type FolioEvent } from '../client';
import { enterPassword } from '../reader/actions';
import { requestImport, useImport } from './actions';
import { ImportHost } from './ImportHost';
import { reorder } from './ScanDialog';

const initial = useApp.getState();

afterEach(() => {
  cleanup();
  useApp.setState(initial, true);
  useImport.setState({ flow: null, batchId: null });
  vi.restoreAllMocks();
});

function setup(patch?: (c: DocumentClient) => void) {
  const client = createMockClient();
  patch?.(client);
  render(
    <ClientProvider client={client}>
      <ImportHost />
    </ClientProvider>,
  );
  return client;
}

const button = (name: string | RegExp) => screen.getByRole('button', { name });

describe('Add files', () => {
  it('maps the preview choices to the batch request with a fresh idempotency key per preview', async () => {
    const client = setup((c) => {
      c.previewImport = async () => ({
        candidates: [{ path: 'C:\\Scans\\a.pdf', relativeFolder: 'Bank', sizeBytes: 1000, format: 'PDF' }],
        skipped: [{ path: 'C:\\Scans\\.DS_Store', reason: 'hidden' }, { path: 'C:\\Scans\\huge.tif', reason: 'tooLarge' }],
        duplicates: [{ path: 'C:\\Scans\\lease.pdf', existingDocumentId: 'd_lease' }],
        requiredBytes: 1000,
        availableBytes: 5e9,
      });
    });
    const batch = vi.spyOn(client, 'importBatch');
    act(() => useApp.setState({ scope: { kind: 'folder', id: 'f_home' } }));

    act(() => requestImport('folder'));
    await screen.findByText('1 file is already in your library');
    expect(screen.getByText('1 hidden or system file')).toBeTruthy();
    expect(screen.getByText('1 too large')).toBeTruthy();
    expect(button('Add 1 document')).toBeTruthy();

    fireEvent.click(screen.getByRole('checkbox', { name: /Keep subfolders/ }));
    fireEvent.click(screen.getByRole('radio', { name: /Keep both/ }));
    fireEvent.click(button('Add 2 documents'));
    await waitFor(() => expect(useImport.getState().flow).toBeNull());

    const first = batch.mock.calls[0][0];
    expect(first).toMatchObject({ paths: ['C:\\Scans'], keepSubfolders: true, onDuplicate: 'keepSeparate', targetFolderId: 'f_home' });
    expect(first.idempotencyKey).toMatch(/^[0-9a-f-]{36}$/);
    expect(useImport.getState().batchId).toBeTruthy();
    expect(useApp.getState().toast?.message).toMatch(/^Added 1 document( ·|$)/);

    act(() => requestImport('files'));
    fireEvent.click(await screen.findByRole('button', { name: 'Add 1 document' }));
    await waitFor(() => expect(batch).toHaveBeenCalledTimes(2));
    expect(batch.mock.calls[1][0]).toMatchObject({ onDuplicate: 'skip', keepSubfolders: false });
    expect(batch.mock.calls[1][0].idempotencyKey).not.toBe(first.idempotencyKey);
  });

  it('while adding, keeps its counts and offers no Cancel that would not cancel', async () => {
    let emit: (e: FolioEvent) => void = () => {};
    let finish: () => void = () => {};
    const client = setup((c) => {
      const subscribe = c.subscribe.bind(c);
      c.subscribe = (l) => {
        emit = l;
        return subscribe(l);
      };
      const batch = c.importBatch.bind(c);
      c.importBatch = (r) => new Promise((resolve) => { finish = () => void batch(r).then(resolve); });
    });
    const preview = vi.spyOn(client, 'previewImport');
    act(() => requestImport('files'));
    fireEvent.click(await screen.findByRole('button', { name: /^Add \d+ document/ }));
    expect(await screen.findByRole('button', { name: 'Adding…' })).toBeTruthy();
    expect(button('Cancel').hasAttribute('disabled')).toBe(true);

    // The library changes as our own files land; the preview must not recount them as duplicates.
    act(() => emit({ type: 'documentsChanged', seq: 99, documentIds: ['d_new'] }));
    await new Promise((r) => setTimeout(r, 700));
    expect(preview).toHaveBeenCalledTimes(1);
    act(() => finish());
    await waitFor(() => expect(useImport.getState().flow).toBeNull());
  });

  it('blocks the import when the library drive is out of space', async () => {
    setup((c) => {
      c.previewImport = async () => ({
        candidates: [{ path: 'C:\\big.pdf', relativeFolder: null, sizeBytes: 9e9, format: 'PDF' }],
        skipped: [], duplicates: [], requiredBytes: 9e9, availableBytes: 2e9,
      });
    });
    act(() => requestImport('files'));
    expect(await screen.findByText('Out of space')).toBeTruthy();
    expect(screen.getByText(/need 9.0 GB, but only 2.0 GB is free/)).toBeTruthy();
    expect((button('Add 1 document') as HTMLButtonElement).disabled).toBe(true);
  });
});

describe('Progress row', () => {
  it('pauses, cancels pending work only, and retries one failure', async () => {
    let emit: (e: FolioEvent) => void = () => {};
    let paused = false;
    const client = setup((c) => {
      const sidebar = c.getSidebar.bind(c);
      c.getSidebar = async () => {
        const s = await sidebar();
        return { ...s, status: { ...s.status, pendingJobs: 3, failedJobs: 1, processingPaused: paused } };
      };
      c.listFailures = async () => [
        { documentId: 'd_scan0094', title: 'SCAN_0094', stage: 'ocr', page: 2, errorClass: 'internal', message: 'engine crashed', attempts: 3 },
      ];
      const subscribe = c.subscribe.bind(c);
      c.subscribe = (l) => {
        emit = l;
        return subscribe(l);
      };
    });
    const pause = vi.spyOn(client, 'setProcessingPaused').mockImplementation(async (p) => {
      paused = p;
      emit({ type: 'libraryStatus', libraryId: 'lib_mock', libraryDir: 'C:\\lib', documentCount: 10, pendingJobs: 3, failedJobs: 1, lowDiskSpace: false, processingPaused: p });
    });
    const cancel = vi.spyOn(client, 'cancelImport');
    const retry = vi.spyOn(client, 'retryFailed');

    act(() => emit({ type: 'jobProgress', batchId: 'b_1', stage: 'ocr', done: 2, total: 5, failed: 0 }));
    expect(await screen.findByText('Recognizing text')).toBeTruthy();
    expect(screen.getByText('2 of 5')).toBeTruthy();
    expect(screen.getByText('· 1 failed')).toBeTruthy();

    fireEvent.click(button('Pause processing'));
    expect(pause).toHaveBeenCalledWith(true);
    expect(await screen.findByText('Paused')).toBeTruthy();
    expect(button('Resume processing')).toBeTruthy();
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('Processing paused'));

    fireEvent.click(button('Show details'));
    expect(screen.getByText(/Cancel stops only the files not yet imported/)).toBeTruthy();
    fireEvent.click(button('Cancel remaining'));
    expect(cancel).toHaveBeenCalledWith('b_1');

    expect(await screen.findByText('Text recognition failed on page 2')).toBeTruthy();
    fireEvent.click(button('Try SCAN_0094 again'));
    expect(retry).toHaveBeenCalledWith({ documentIds: ['d_scan0094'] });
    fireEvent.click(button('Open SCAN_0094'));
    expect(useApp.getState()).toMatchObject({ selectedId: 'd_scan0094', page: 2 });
  });

  it('stays hidden when there is no work and no failure', async () => {
    let sidebar!: ReturnType<typeof vi.spyOn>;
    setup((c) => (sidebar = vi.spyOn(c, 'getSidebar')));
    await waitFor(() => expect(sidebar).toHaveBeenCalled());
    expect(screen.queryByRole('region', { name: 'Import progress' })).toBeNull();
  });
});

describe('Scan', () => {
  it('reorders pages from the keyboard and imports them in that order into the Inbox', async () => {
    const client = setup((c) => {
      c.pickImportPaths = async () => ['C:\\s\\one.jpg', 'C:\\s\\two.jpg', 'C:\\s\\three.jpg'];
    });
    const scan = vi.spyOn(client, 'importScan');
    act(() => requestImport('scan'));
    const up = await screen.findByRole('button', { name: 'Move three.jpg up' });
    up.focus();
    fireEvent.click(up);
    expect(document.activeElement).toBe(button('Move three.jpg up'));
    fireEvent.click(button('Remove one.jpg'));
    expect(screen.getAllByRole('listitem').map((li) => li.textContent)).toEqual(['1three.jpg', '2two.jpg']);

    fireEvent.click(button('Add to Inbox'));
    await waitFor(() => expect(useImport.getState().flow).toBeNull());
    expect(scan.mock.calls[0][0].paths).toEqual(['C:\\s\\three.jpg', 'C:\\s\\two.jpg']);
    const id = (await scan.mock.results[0].value).documentIds[0];
    expect(useApp.getState()).toMatchObject({ scope: { kind: 'inbox' }, selectedId: id });
  });

  it('reorder moves one item', () => {
    expect(reorder(['a', 'b', 'c'], 2, 0)).toEqual(['c', 'a', 'b']);
    expect(reorder(['a', 'b', 'c'], 0, 1)).toEqual(['b', 'a', 'c']);
  });
});

describe('Password', () => {
  it('keeps a wrong password in the dialog and never puts any password in a toast or log', async () => {
    const logs = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m));
    const client = setup((c) => {
      c.unlockDocument = async ({ documentId, password }) => ({
        ...(await c.getDocument(documentId)),
        flags: password === 'folio' ? [] : ['needsPassword'],
      });
    });
    const doc = { ...(await client.getDocument('d_lease')), flags: ['needsPassword' as const] };
    act(() => enterPassword(doc));

    const input = screen.getByLabelText('Password');
    expect(document.activeElement).toBe(input);
    fireEvent.change(input, { target: { value: 'hunter2' } });
    fireEvent.click(button('Unlock'));
    expect(await screen.findByText(/did not unlock it/)).toBeTruthy();
    expect(input.getAttribute('aria-invalid')).toBe('true');
    expect(useApp.getState().toast).toBeNull();

    fireEvent.change(input, { target: { value: 'folio' } });
    fireEvent.click(button('Unlock'));
    await waitFor(() => expect(useImport.getState().flow).toBeNull());
    const message = useApp.getState().toast?.message ?? '';
    expect(message).toBe('Unlocked “Apartment lease”');

    const said = logs.flatMap((l) => l.mock.calls.flat().map(String)).join(' ');
    for (const secret of ['hunter2', 'folio']) {
      expect(message).not.toContain(secret);
      expect(said).not.toContain(secret);
    }
    expect(JSON.stringify(useImport.getState())).not.toContain('hunter2');
  });
});
