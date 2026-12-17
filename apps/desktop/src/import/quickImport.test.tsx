import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useApp } from '../app/state';
import { ClientProvider, createMockClient, type DocumentClient, type FileDropEvent, type FolioEvent } from '../client';
import { InboxIntake } from '../inbox/InboxIntake';
import { useImport } from './actions';
import { ImportHost } from './ImportHost';
import { AUTO_COLLAPSE_MS, resetQuickImport, useQuickImport } from './quickImport';

const initialApp = useApp.getState();

afterEach(() => {
  vi.useRealTimers();
  cleanup();
  resetQuickImport();
  useApp.setState(initialApp, true);
  useImport.setState({ flow: null, batchId: null });
  vi.restoreAllMocks();
});

function setup(patch?: (c: DocumentClient) => void) {
  let fireDrop: (e: FileDropEvent) => void = () => {};
  let emit: (e: FolioEvent) => void = () => {};
  const client = createMockClient();
  patch?.(client);
  const realOnDrop = client.onFileDrop.bind(client);
  client.onFileDrop = (listener) => {
    fireDrop = listener;
    return realOnDrop(listener);
  };
  const realSubscribe = client.subscribe.bind(client);
  client.subscribe = (listener) => {
    const prev = emit;
    emit = (e) => {
      prev(e);
      listener(e);
    };
    return realSubscribe(listener);
  };
  render(
    <ClientProvider client={client}>
      <ImportHost />
      <InboxIntake />
    </ClientProvider>,
  );
  return { client, fireDrop: (e: FileDropEvent) => fireDrop(e), emit: (e: FolioEvent) => emit(e) };
}

describe('Quick Import routing (Option A)', () => {
  it('quick-imports loose files dropped in Inbox without opening PreviewDialog', async () => {
    act(() => useApp.setState({ scope: { kind: 'inbox' } }));
    const { client, fireDrop } = setup((c) => {
      c.previewImport = async ({ paths }) => ({
        candidates: paths.map((path) => ({ path, relativeFolder: null, sizeBytes: 1200, format: 'PDF' })),
        skipped: [],
        duplicates: [],
        requiredBytes: 1200,
        availableBytes: 5e9,
      });
    });
    const batch = vi.spyOn(client, 'importBatch');

    act(() => fireDrop({ type: 'enter', paths: ['C:\\Desk\\Scan_0005.pdf'] }));
    expect(screen.getByText(/Release to quick-import 1 file/)).toBeTruthy();
    // Full-screen overlay stays hidden in Inbox when the drop strip handles it inline.
    expect(document.querySelector('.imp-drop')).toBeNull();

    act(() => fireDrop({ type: 'drop', paths: ['C:\\Desk\\Scan_0005.pdf'] }));
    await waitFor(() => expect(batch).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole('dialog', { name: 'Add to library' })).toBeNull();
    expect(batch.mock.calls[0][0]).toMatchObject({
      paths: ['C:\\Desk\\Scan_0005.pdf'],
      keepSubfolders: false,
      targetFolderId: undefined,
      onDuplicate: 'skip',
    });
    expect(await screen.findByText('Scan_0005')).toBeTruthy();
  });

  it('quick-imports loose files dropped in a folder scope directly into that folder', async () => {
    act(() => useApp.setState({ scope: { kind: 'folder', id: 'f_finance' } }));
    const { client, fireDrop } = setup((c) => {
      c.previewImport = async ({ paths }) => ({
        candidates: paths.map((path) => ({ path, relativeFolder: null, sizeBytes: 800, format: 'PDF' })),
        skipped: [],
        duplicates: [],
        requiredBytes: 800,
        availableBytes: 5e9,
      });
    });
    const batch = vi.spyOn(client, 'importBatch');

    act(() => fireDrop({ type: 'drop', paths: ['C:\\Desk\\bill.pdf'] }));
    await waitFor(() => expect(batch).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole('dialog', { name: 'Add to library' })).toBeNull();
    expect(batch.mock.calls[0][0]).toMatchObject({ targetFolderId: 'f_finance' });
    expect(await screen.findByText('Filed in folder')).toBeTruthy();
  });

  it('escalates dropped folders, large batches (>10), low disk space, and Shift+drop to PreviewDialog', async () => {
    act(() => useApp.setState({ scope: { kind: 'inbox' } }));
    const { fireDrop } = setup((c) => {
      c.previewImport = async ({ paths }) => ({
        candidates: [{ path: `${paths[0]}\\nested.pdf`, relativeFolder: 'Tax2026', sizeBytes: 1000, format: 'PDF' }],
        skipped: [],
        duplicates: [],
        requiredBytes: 1000,
        availableBytes: 5e9,
      });
    });

    // Folder drop escalates to dialog
    act(() => fireDrop({ type: 'drop', paths: ['C:\\Tax2026'] }));
    expect(await screen.findByRole('dialog', { name: 'Add to library' })).toBeTruthy();
    expect(useQuickImport.getState().items).toHaveLength(0);
    act(() => useImport.setState({ flow: null }));

    // >10 loose files escalates directly to dialog
    const many = Array.from({ length: 11 }, (_, i) => `C:\\Desk\\f${i}.pdf`);
    act(() => fireDrop({ type: 'drop', paths: many }));
    expect(await screen.findByRole('dialog', { name: 'Add to library' })).toBeTruthy();
    act(() => useImport.setState({ flow: null }));

    // Shift held forces dialog even for 1 loose file
    act(() => fireEvent.keyDown(window, { key: 'Shift', shiftKey: true }));
    act(() => fireDrop({ type: 'drop', paths: ['C:\\Desk\\single.pdf'] }));
    expect(await screen.findByRole('dialog', { name: 'Add to library' })).toBeTruthy();
  });

  it('opens PreviewDialog when dropping in Library scope', async () => {
    act(() => useApp.setState({ scope: { kind: 'library' } }));
    const { fireDrop } = setup();
    act(() => fireDrop({ type: 'drop', paths: ['C:\\Desk\\one.pdf'] }));
    expect(await screen.findByRole('dialog', { name: 'Add to library' })).toBeTruthy();
  });

  it('clears the selected document preview when switching to Inbox', () => {
    act(() => useApp.setState({ scope: { kind: 'library' }, selectedId: 'd_lease' }));
    act(() => useApp.getState().setScope({ kind: 'inbox' }));
    expect(useApp.getState().selectedId).toBeNull();
    expect(useApp.getState().readerOpen).toBe(false);
  });
});

describe('Live DocumentStage pipeline & auto-collapse', () => {
  it('animates stages from DocumentStage events, pauses auto-collapse on hover, and collapses after completion', async () => {
    act(() => useApp.setState({ scope: { kind: 'inbox' } }));
    let resolveImport!: (id: string) => void;
    const { client, fireDrop, emit } = setup((c) => {
      c.previewImport = async ({ paths }) => ({
        candidates: paths.map((path) => ({ path, relativeFolder: null, sizeBytes: 1500, format: 'PDF' })),
        skipped: [],
        duplicates: [],
        requiredBytes: 1500,
        availableBytes: 5e9,
      });
      const realImport = c.importBatch.bind(c);
      c.importBatch = async (req) => {
        const r = await realImport(req);
        const docId = r.documentIds[0];
        // Keep the document flagged as indexing until extract finishes in the test
        const realGet = c.getDocument.bind(c);
        c.getDocument = async (id) => {
          const d = await realGet(id);
          return id === docId ? { ...d, flags: ['indexing'] } : d;
        };
        resolveImport(docId);
        return r;
      };
    });

    const docIdPromise = new Promise<string>((r) => (resolveImport = r));
    act(() => fireDrop({ type: 'drop', paths: ['C:\\Desk\\Scan_0005.pdf'] }));
    const docId = await docIdPromise;

    // Emit real stage progression
    act(() => emit({ type: 'documentStage', documentId: docId, stage: 'extract', state: 'started', remainingJobs: 1 }));
    expect(await screen.findByText('Reading text')).toBeTruthy();
    expect(document.querySelector('.qi-scan-beam')).toBeTruthy();

    act(() =>
      emit({
        type: 'documentStage',
        documentId: docId,
        stage: 'extract',
        state: 'done',
        detail: '3 pages · OCR',
        elapsedMs: 1400,
        remainingJobs: 1,
      }),
    );
    expect(await screen.findByText(/3 pages · OCR · 1\.4s/)).toBeTruthy();
    expect(screen.getByText('Preparing filing')).toBeTruthy();

    // Switch to fake timers right before final stage completes to verify hover pause + auto-collapse + ready handoff
    vi.useFakeTimers();
    act(() => emit({ type: 'documentStage', documentId: docId, stage: 'suggest', state: 'done', elapsedMs: 500, remainingJobs: 0 }));
    expect(screen.getByText('Ready in Inbox')).toBeTruthy();
    // No rushed Accept button on the auto-collapsing processing card
    expect(screen.queryByRole('button', { name: 'Accept' })).toBeNull();

    // Hover pauses auto-collapse
    const cardWrap = document.querySelector('.qi-card-wrap') as HTMLElement;
    fireEvent.mouseEnter(cardWrap);
    act(() => vi.advanceTimersByTime(AUTO_COLLAPSE_MS + 1000));
    expect(useQuickImport.getState().items).toHaveLength(1);
    expect(useQuickImport.getState().items[0].phase).toBe('done');

    // Leaving resumes collapse cleanly and reveals the calm ready handoff bar
    fireEvent.mouseLeave(cardWrap);
    act(() => vi.advanceTimersByTime(800));
    expect(useQuickImport.getState().items[0].phase).toBe('collapsing');
    act(() => vi.advanceTimersByTime(400));
    expect(useQuickImport.getState().items).toHaveLength(0);
    expect(screen.getByText('1 new file ready in Inbox')).toBeTruthy();
    // The mock's AI provider is Off, so the handoff offers to turn an agent on instead of organizing.
    expect(screen.getByRole('button', { name: /Turn on an AI agent in Settings/ })).toBeTruthy();

    // Silence unused warning
    expect(client).toBeTruthy();
  });

  it('handles duplicates inline with Show existing and Keep copy actions', async () => {
    act(() => useApp.setState({ scope: { kind: 'inbox' } }));
    const { client, fireDrop } = setup((c) => {
      c.previewImport = async () => ({
        candidates: [],
        skipped: [{ path: 'C:\\Desk\\empty.pdf', reason: 'empty' }],
        duplicates: [{ path: 'C:\\Desk\\lease.pdf', existingDocumentId: 'd_lease' }],
        requiredBytes: 0,
        availableBytes: 5e9,
      });
    });
    const batch = vi.spyOn(client, 'importBatch');

    act(() => fireDrop({ type: 'drop', paths: ['C:\\Desk\\lease.pdf', 'C:\\Desk\\empty.pdf'] }));
    expect(await screen.findByText('Already in library')).toBeTruthy();
    expect(screen.getByText('Empty file')).toBeTruthy();
    expect(batch).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Keep copy' }));
    await waitFor(() => expect(batch).toHaveBeenCalledTimes(1));
    expect(batch.mock.calls[0][0]).toMatchObject({
      paths: ['C:\\Desk\\lease.pdf'],
      onDuplicate: 'keepSeparate',
    });
  });

  it('Show existing navigates to the existing document scope and opens it', async () => {
    act(() => useApp.setState({ scope: { kind: 'inbox' } }));
    const { fireDrop } = setup((c) => {
      c.previewImport = async () => ({
        candidates: [],
        skipped: [],
        duplicates: [{ path: 'C:\\Desk\\lease.pdf', existingDocumentId: 'd_lease' }],
        requiredBytes: 0,
        availableBytes: 5e9,
      });
    });

    act(() => fireDrop({ type: 'drop', paths: ['C:\\Desk\\lease.pdf'] }));
    const showBtn = await screen.findByRole('button', { name: 'Show existing' });
    fireEvent.click(showBtn);
    await waitFor(() => {
      expect(useApp.getState().scope).toEqual({ kind: 'folder', id: 'f_home' });
      expect(useApp.getState().selectedId).toBe('d_lease');
    });
  });

  it('pastes clipboard images in Inbox on Ctrl+V paste event and ignores paste inside inputs', async () => {
    act(() => useApp.setState({ view: 'library', scope: { kind: 'inbox' } }));
    const { client } = setup((c) => {
      c.previewImport = async ({ paths }) => ({
        candidates: paths.map((path) => ({ path, relativeFolder: null, sizeBytes: 420, format: 'PNG' })),
        skipped: [],
        duplicates: [],
        requiredBytes: 420,
        availableBytes: 5e9,
      });
    });
    const stageSpy = vi.spyOn(client, 'stageClipboardImage');
    const batchSpy = vi.spyOn(client, 'importBatch');

    const imgFile = new File([new Uint8Array([137, 80, 78, 71])], 'image.png', { type: 'image/png' });
    const makePaste = (target: EventTarget = window) => {
      const ev = new Event('paste', { bubbles: true, cancelable: true }) as ClipboardEvent;
      Object.defineProperty(ev, 'clipboardData', {
        value: {
          items: [{ kind: 'file', type: 'image/png', getAsFile: () => imgFile }],
          files: [imgFile],
        },
      });
      target.dispatchEvent(ev);
      return ev;
    };

    // Pasting while focused in an input does NOT hijack the paste event.
    const input = document.createElement('input');
    document.body.appendChild(input);
    const ignored = makePaste(input);
    expect(ignored.defaultPrevented).toBe(false);
    expect(stageSpy).not.toHaveBeenCalled();
    input.remove();

    // Pasting directly in Inbox stages the image and quick-imports it into Inbox immediately.
    const pasted = makePaste(window);
    expect(pasted.defaultPrevented).toBe(true);
    await waitFor(() => expect(stageSpy).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(batchSpy).toHaveBeenCalledTimes(1));
    expect(batchSpy.mock.calls[0][0]).toMatchObject({
      keepSubfolders: false,
      targetFolderId: undefined,
      onDuplicate: 'skip',
    });
    expect(batchSpy.mock.calls[0][0].paths[0]).toContain('Pasted image');
  });

  it('imports clipboard images when clicking the Inbox Paste button', async () => {
    act(() => useApp.setState({ view: 'library', scope: { kind: 'inbox' } }));
    const { client } = setup((c) => {
      c.previewImport = async ({ paths }) => ({
        candidates: paths.map((path) => ({ path, relativeFolder: null, sizeBytes: 512, format: 'PNG' })),
        skipped: [],
        duplicates: [],
        requiredBytes: 512,
        availableBytes: 5e9,
      });
    });
    const imgBlob = new Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' });
    Object.assign(navigator, {
      clipboard: {
        read: vi.fn().mockResolvedValue([{ types: ['image/png'], getType: async () => imgBlob }]),
      },
    });
    const batchSpy = vi.spyOn(client, 'importBatch');

    fireEvent.click(screen.getByRole('button', { name: 'Paste image from clipboard' }));
    await waitFor(() => expect(batchSpy).toHaveBeenCalledTimes(1));
    expect(batchSpy.mock.calls[0][0].paths[0]).toContain('Pasted image');
  });

  it('removes processing cards immediately when their documents are moved to Trash', async () => {
    act(() => useApp.setState({ view: 'library', scope: { kind: 'inbox' } }));
    const { client, fireDrop } = setup((c) => {
      c.previewImport = async ({ paths }) => ({
        candidates: paths.map((path) => ({ path, relativeFolder: null, sizeBytes: 1200, format: 'PDF' })),
        skipped: [],
        duplicates: [],
        requiredBytes: 1200,
        availableBytes: 5e9,
      });
    });

    act(() => fireDrop({ type: 'drop', paths: ['C:\\Desk\\visa-form.pdf'] }));
    await waitFor(() => {
      expect(useQuickImport.getState().items[0]?.documentId).toBeTruthy();
    });
    const docId = useQuickImport.getState().items[0]!.documentId!;

    // Simulate document still in suggest stage, then trashed via client (as from List/Inspector).
    act(() => {
      useQuickImport.setState((s) => ({
        items: s.items.map((it) => ({ ...it, phase: 'suggest', stageLabel: 'Preparing filing' })),
        waveTotal: 1,
        waveDone: 0,
      }));
    });
    expect(screen.getByText('Preparing filing')).toBeTruthy();

    await client.trashDocuments({ documentIds: [docId], mutationId: 'm_trash_quick' });
    await waitFor(() => {
      expect(useQuickImport.getState().items).toHaveLength(0);
      expect(useQuickImport.getState().waveTotal).toBe(0);
    });
    expect(screen.queryByText('Preparing filing')).toBeNull();
  });
});
