import { create } from 'zustand';
import { useApp } from '../app/state';
import {
  isFolioError,
  mutationId,
  type DocumentRecord,
  type DocumentStageEvent,
  type ImportPreview,
  type Scope,
  type SkipReason,
  type Suggestion,
} from '../client';
import { errorText, hostClient, openFlow, toast, useImport } from './actions';

/** Loose files up to this count quick-import directly without opening PreviewDialog. */
export const QUICK_IMPORT_LIMIT = 10;
/** Calm dwell before a finished card folds smoothly into the Inbox list below. */
export const AUTO_COLLAPSE_MS = 2200;
/** Slightly longer dwell for skipped-file notices so the user can read the reason. */
const SKIP_COLLAPSE_MS = 4000;
/** Matches the CSS grid-row collapse transition in inboxIntake.css. */
const COLLAPSE_ANIM_MS = 320;
/** Short delay after pointer leaves a hovered finished card before folding it away. */
const UNHOVER_COLLAPSE_MS = 700;

export type QuickStageKey = 'import' | 'thumbnail' | 'extract' | 'suggest';

export type QuickItemPhase =
  | 'checking'
  | 'importing'
  | 'thumbnail'
  | 'extract'
  | 'suggest'
  | 'done'
  | 'collapsing'
  | 'duplicate'
  | 'skipped'
  | 'locked'
  | 'error';

export interface QuickImportItem {
  key: string;
  path: string;
  filename: string;
  format: string;
  documentId: string | null;
  /** Target folder ID when quick-dropped in a folder scope, null for Inbox. */
  folderId: string | null;
  phase: QuickItemPhase;
  stageLabel: string;
  completed: Partial<Record<QuickStageKey, boolean>>;
  /** Real telemetry from folio-core (e.g. "3 pages · 2,184 chars · OCR") or skip/error text. */
  telemetry: string | null;
  startedAt: number;
  finishedAt: number | null;
  existingDocumentId?: string;
  doc?: DocumentRecord;
  suggestion?: Suggestion | null;
  hovered: boolean;
}

/** Calm handoff banner shown after an Inbox quick-drop wave finishes processing. */
export interface ReadyNotice {
  count: number;
  lastDocumentId: string | null;
}

interface QuickImportState {
  items: QuickImportItem[];
  /** Total files in the current active quick-drop wave (for "Processing 2 of 5" progress). */
  waveTotal: number;
  /** Files in the current wave that have finished processing. */
  waveDone: number;
  /** Calm non-auto-collapsing handoff shown in Inbox after a quick-drop wave completes. */
  readyNotice: ReadyNotice | null;
  /** Paths currently being dragged over the window, or null when idle. */
  draggingPaths: string[] | null;
  /** Whether Shift is held during a drag (forces PreviewDialog even for loose files). */
  shiftHeld: boolean;
}

export const useQuickImport = create<QuickImportState>()(() => ({
  items: [],
  waveTotal: 0,
  waveDone: 0,
  readyNotice: null,
  draggingPaths: null,
  shiftHeld: false,
}));

const SKIP_LABEL: Record<SkipReason, string> = {
  unreadable: 'Could not be read',
  link: 'Shortcuts and links are skipped',
  tooLarge: 'File exceeds the 2 GB limit',
  hidden: 'Hidden or system file',
  empty: 'Empty file',
};

let keySeq = 0;
const nextKey = () => `qi_${++keySeq}`;

/** Stage events that arrive before importBatch resolves with documentIds. */
const bufferedStages = new Map<string, { events: DocumentStageEvent[]; ts: number }>();
const collapseTimers = new Map<string, ReturnType<typeof setTimeout>>();
const removeTimers = new Map<string, ReturnType<typeof setTimeout>>();

function clearTimers(key: string) {
  const c = collapseTimers.get(key);
  if (c) {
    clearTimeout(c);
    collapseTimers.delete(key);
  }
  const r = removeTimers.get(key);
  if (r) {
    clearTimeout(r);
    removeTimers.delete(key);
  }
}

export function resetQuickImport() {
  for (const key of collapseTimers.keys()) clearTimers(key);
  for (const key of removeTimers.keys()) clearTimers(key);
  bufferedStages.clear();
  useQuickImport.setState({
    items: [],
    waveTotal: 0,
    waveDone: 0,
    readyNotice: null,
    draggingPaths: null,
    shiftHeld: false,
  });
}

export function clearReadyNotice() {
  if (useQuickImport.getState().readyNotice) {
    useQuickImport.setState({ readyNotice: null });
  }
}

export function setDraggingPaths(paths: string[] | null) {
  useQuickImport.setState({ draggingPaths: paths });
}

export function setShiftHeld(shiftHeld: boolean) {
  if (useQuickImport.getState().shiftHeld !== shiftHeld) {
    useQuickImport.setState({ shiftHeld });
  }
}

function baseName(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).pop() || path;
}

function inferFormat(path: string): string {
  const name = baseName(path);
  const dot = name.lastIndexOf('.');
  if (dot <= 0 || dot === name.length - 1) return 'FILE';
  return name.slice(dot + 1, dot + 6).toUpperCase();
}

function normPath(path: string): string {
  return path.replace(/\\/g, '/').toLowerCase();
}

function isInFlight(phase: QuickItemPhase): boolean {
  return phase === 'checking' || phase === 'importing' || phase === 'thumbnail' || phase === 'extract' || phase === 'suggest';
}

function updateItem(key: string, fn: (item: QuickImportItem) => QuickImportItem) {
  useQuickImport.setState((s) => ({
    items: s.items.map((it) => (it.key === key ? fn(it) : it)),
  }));
}

function removeKeys(keys: Set<string>) {
  for (const k of keys) clearTimers(k);
  useQuickImport.setState((s) => {
    const items = s.items.filter((it) => !keys.has(it.key));
    const resetWave = items.length === 0;
    return {
      items,
      waveTotal: resetWave ? 0 : s.waveTotal,
      waveDone: resetWave ? 0 : s.waveDone,
    };
  });
}

export function removeQuickDocuments(documentIds: string[]) {
  if (!documentIds.length) return;
  const targets = new Set(documentIds);
  for (const id of targets) bufferedStages.delete(id);
  const state = useQuickImport.getState();
  const removed = state.items.filter((it) => it.documentId !== null && targets.has(it.documentId));
  if (!removed.length) return;
  for (const it of removed) clearTimers(it.key);
  const removedKeys = new Set(removed.map((it) => it.key));
  const removedTotal = removed.filter((it) => it.phase !== 'duplicate' && it.phase !== 'skipped').length;
  const removedDone = removed.filter((it) => it.phase === 'done').length;
  const removedInboxDone = removed.filter((it) => it.phase === 'done' && it.folderId === null).length;
  useQuickImport.setState((s) => {
    const items = s.items.filter((it) => !removedKeys.has(it.key));
    const resetWave = items.length === 0;
    const nextReadyCount = (s.readyNotice?.count ?? 0) - removedInboxDone;
    return {
      items,
      waveTotal: resetWave ? 0 : Math.max(0, s.waveTotal - removedTotal),
      waveDone: resetWave ? 0 : Math.max(0, s.waveDone - removedDone),
      readyNotice: nextReadyCount > 0 && s.readyNotice ? { ...s.readyNotice, count: nextReadyCount } : null,
    };
  });
}

export function dismissQuickItem(key: string) {
  const item = useQuickImport.getState().items.find((it) => it.key === key);
  if (!item) return;
  clearTimers(key);
  if (item.phase === 'collapsing') return;
  updateItem(key, (it) => ({ ...it, phase: 'collapsing' }));
  const timer = setTimeout(() => {
    removeTimers.delete(key);
    useQuickImport.setState((s) => {
      const items = s.items.filter((it) => it.key !== key);
      const resetWave = items.length === 0;
      return {
        items,
        waveTotal: resetWave ? 0 : s.waveTotal,
        waveDone: resetWave ? 0 : s.waveDone,
      };
    });
  }, COLLAPSE_ANIM_MS);
  removeTimers.set(key, timer);
}

function scheduleCollapse(key: string, delayMs: number) {
  clearTimers(key);
  const timer = setTimeout(() => {
    collapseTimers.delete(key);
    const cur = useQuickImport.getState().items.find((it) => it.key === key);
    if (!cur || cur.hovered) return;
    if (cur.phase !== 'done' && cur.phase !== 'skipped') return;
    dismissQuickItem(key);
  }, delayMs);
  collapseTimers.set(key, timer);
}

export function setQuickItemHovered(key: string, hovered: boolean) {
  const cur = useQuickImport.getState().items.find((it) => it.key === key);
  if (!cur || cur.hovered === hovered) return;
  updateItem(key, (it) => ({ ...it, hovered }));
  if (hovered) {
    const c = collapseTimers.get(key);
    if (c) {
      clearTimeout(c);
      collapseTimers.delete(key);
    }
  } else if (cur.phase === 'done' || cur.phase === 'skipped') {
    scheduleCollapse(key, UNHOVER_COLLAPSE_MS);
  }
}

function markDone(key: string, patch?: Partial<QuickImportItem>) {
  const cur = useQuickImport.getState().items.find((it) => it.key === key);
  if (!cur || cur.phase === 'collapsing' || cur.phase === 'locked') return;
  const alreadyDone = cur.phase === 'done';
  useQuickImport.setState((s) => {
    const nextItems = s.items.map((it) =>
      it.key === key
        ? {
            ...it,
            ...patch,
            phase: 'done' as const,
            stageLabel: it.folderId ? 'Filed in folder' : 'Ready in Inbox',
            finishedAt: it.finishedAt ?? Date.now(),
          }
        : it,
    );
    const doneNow = !alreadyDone;
    const isInboxItem = cur.folderId === null;
    const prevNotice = s.readyNotice;
    const readyNotice =
      doneNow && isInboxItem
        ? { count: (prevNotice?.count ?? 0) + 1, lastDocumentId: cur.documentId ?? prevNotice?.lastDocumentId ?? null }
        : prevNotice;
    return {
      items: nextItems,
      waveDone: doneNow ? s.waveDone + 1 : s.waveDone,
      readyNotice,
    };
  });
  if (!alreadyDone) {
    scheduleCollapse(key, AUTO_COLLAPSE_MS);
  }
}

async function hydrateItem(key: string, documentId: string, alsoSuggestion = false) {
  let client;
  try {
    client = hostClient();
  } catch {
    return;
  }
  try {
    const [doc, suggestion] = await Promise.all([
      client.getDocument(documentId).catch(() => null),
      alsoSuggestion ? client.getSuggestion(documentId).catch(() => null) : Promise.resolve(undefined),
    ]);
    const cur = useQuickImport.getState().items.find((it) => it.key === key);
    if (!cur || cur.phase === 'collapsing') return;

    // Trashing cancels all background jobs in SQLite, so remove the stale card immediately.
    if (!doc || doc.trashedAt !== null) {
      removeQuickDocuments([documentId]);
      return;
    }

    const locked = !!doc.flags.includes('needsPassword');
    updateItem(key, (it) => ({
      ...it,
      format: doc?.format ?? it.format,
      doc: doc ?? it.doc,
      suggestion: suggestion !== undefined ? suggestion : it.suggestion,
      ...(locked
        ? {
            phase: 'locked' as const,
            stageLabel: 'Password required',
            telemetry: 'Unlock this PDF to read and index its text',
            finishedAt: it.finishedAt ?? Date.now(),
          }
        : {}),
    }));
    if (locked) clearTimers(key);
  } catch {
    // Non-fatal: the list view still reflects the document independently.
  }
}

function applyStageEvent(key: string, ev: DocumentStageEvent) {
  const cur = useQuickImport.getState().items.find((it) => it.key === key);
  if (!cur || cur.phase === 'collapsing') return;

  if (ev.stage === 'import') {
    if (ev.state === 'done') {
      updateItem(key, (it) => ({
        ...it,
        completed: { ...it.completed, import: true },
        phase: ev.remainingJobs > 0 ? 'thumbnail' : it.phase,
        stageLabel: ev.remainingJobs > 0 ? 'Preparing preview' : it.stageLabel,
      }));
      if (ev.remainingJobs === 0) {
        markDone(key);
        void hydrateItem(key, ev.documentId, true);
      }
    }
    return;
  }

  if (ev.stage === 'thumbnail') {
    if (ev.state === 'started') {
      updateItem(key, (it) => ({
        ...it,
        completed: { ...it.completed, import: true },
        phase: it.phase === 'extract' || it.phase === 'suggest' ? it.phase : 'thumbnail',
        stageLabel: it.phase === 'extract' || it.phase === 'suggest' ? it.stageLabel : 'Drawing preview',
      }));
    } else if (ev.state === 'done') {
      updateItem(key, (it) => ({
        ...it,
        completed: { ...it.completed, import: true, thumbnail: true },
        ...(it.phase === 'thumbnail' && ev.remainingJobs > 0 ? { phase: 'extract', stageLabel: 'Reading text' } : {}),
      }));
      void hydrateItem(key, ev.documentId, ev.remainingJobs === 0);
      if (ev.remainingJobs === 0) markDone(key);
    }
    return;
  }

  if (ev.stage === 'extract' || ev.stage === 'ocr') {
    if (ev.state === 'started') {
      updateItem(key, (it) => ({
        ...it,
        completed: { ...it.completed, import: true },
        phase: 'extract',
        stageLabel: ev.stage === 'ocr' ? 'Recognizing text' : 'Reading text',
      }));
    } else if (ev.state === 'done') {
      const dur = ev.elapsedMs && ev.elapsedMs >= 100 ? `${(ev.elapsedMs / 1000).toFixed(1)}s` : null;
      const telemetry = [ev.detail, dur].filter(Boolean).join(' · ') || cur.telemetry;
      updateItem(key, (it) => ({
        ...it,
        completed: { ...it.completed, import: true, extract: true },
        telemetry,
        ...(ev.remainingJobs > 0 ? { phase: 'suggest', stageLabel: 'Preparing filing' } : {}),
      }));
      void hydrateItem(key, ev.documentId, ev.remainingJobs === 0);
      if (ev.remainingJobs === 0) markDone(key);
    } else if (ev.state === 'failed') {
      clearTimers(key);
      updateItem(key, (it) => ({
        ...it,
        phase: 'error',
        stageLabel: ev.stage === 'ocr' ? 'Text recognition failed' : 'Could not read text',
        telemetry: ev.detail ?? 'Check the document or try again',
        finishedAt: Date.now(),
      }));
    }
    return;
  }

  if (ev.stage === 'index') {
    if (ev.state === 'done' && ev.remainingJobs === 0) {
      markDone(key);
      void hydrateItem(key, ev.documentId, true);
    }
    return;
  }

  if (ev.stage === 'suggest') {
    if (ev.state === 'started') {
      updateItem(key, (it) => ({
        ...it,
        completed: { ...it.completed, import: true, extract: true },
        phase: 'suggest',
        stageLabel: 'Preparing filing',
      }));
    } else if (ev.state === 'done' || ev.state === 'failed') {
      updateItem(key, (it) => ({
        ...it,
        completed: { ...it.completed, import: true, extract: true, suggest: true },
      }));
      void hydrateItem(key, ev.documentId, true);
      if (ev.remainingJobs === 0) markDone(key);
    }
  }
}

/** Called from ClientProvider's EventBridge on every FolioEvent::DocumentStage. */
export function handleDocumentStageEvent(ev: DocumentStageEvent) {
  const item = useQuickImport.getState().items.find((it) => it.documentId === ev.documentId);
  if (item) {
    applyStageEvent(item.key, ev);
    return;
  }
  // Buffer briefly in case the stage event arrived before importBatch's receipt returned.
  const now = Date.now();
  const entry = bufferedStages.get(ev.documentId) ?? { events: [], ts: now };
  entry.events.push(ev);
  entry.ts = now;
  bufferedStages.set(ev.documentId, entry);
  if (bufferedStages.size > 64) {
    for (const [id, v] of bufferedStages) {
      if (now - v.ts > 30_000) bufferedStages.delete(id);
    }
  }
}

/** Called from ClientProvider's EventBridge when documents change. */
export function handleDocumentsChanged(documentIds: string[]) {
  const items = useQuickImport.getState().items;
  if (!items.length) return;
  const changed = new Set(documentIds);
  for (const item of items) {
    if (item.documentId && changed.has(item.documentId) && item.phase !== 'collapsing') {
      void hydrateItem(item.key, item.documentId, item.phase === 'done' || item.phase === 'suggest');
    }
  }
}

function shouldEscalateToDialog(paths: string[], preview: ImportPreview): boolean {
  if (preview.candidates.some((c) => c.relativeFolder !== null)) return true;
  const totalFound = preview.candidates.length + preview.duplicates.length + preview.skipped.length;
  if (totalFound > QUICK_IMPORT_LIMIT) return true;
  if (preview.availableBytes !== null && preview.requiredBytes > preview.availableBytes) return true;
  const inputSet = new Set(paths.map(normPath));
  const foundPaths = [
    ...preview.candidates.map((c) => c.path),
    ...preview.duplicates.map((d) => d.path),
    ...preview.skipped.map((s) => s.path),
  ];
  if (foundPaths.some((p) => !inputSet.has(normPath(p)))) return true;
  return false;
}

/**
 * Option A quick import: runs previewImport silently; escalates to PreviewDialog for folders,
 * large batches (> 10), or low disk space; otherwise imports immediately with live per-file cards.
 */
export async function runQuickImport(paths: string[], folderId: string | null): Promise<void> {
  if (!paths.length) return;
  const client = hostClient();

  const now = Date.now();
  const optimistic: QuickImportItem[] = paths.map((path) => ({
    key: nextKey(),
    path,
    filename: baseName(path),
    format: inferFormat(path),
    documentId: null,
    folderId,
    phase: 'checking',
    stageLabel: 'Inspecting',
    completed: {},
    telemetry: null,
    startedAt: now,
    finishedAt: null,
    hovered: false,
  }));
  const optKeys = new Set(optimistic.map((o) => o.key));
  useQuickImport.setState((s) => {
    const hadActive = s.items.some((it) => isInFlight(it.phase));
    return {
      items: [...optimistic, ...s.items],
      waveTotal: hadActive ? s.waveTotal : 0,
      waveDone: hadActive ? s.waveDone : 0,
      readyNotice: hadActive ? s.readyNotice : null,
    };
  });

  let preview: ImportPreview;
  try {
    preview = await client.previewImport({ paths });
  } catch (e) {
    removeKeys(optKeys);
    toast(errorText('Could not inspect the dropped files', e));
    return;
  }

  if (shouldEscalateToDialog(paths, preview)) {
    removeKeys(optKeys);
    openFlow({ step: 'preview', paths, folder: preview.candidates.some((c) => c.relativeFolder !== null), folderId });
    return;
  }

  if (!preview.candidates.length && !preview.duplicates.length && !preview.skipped.length) {
    removeKeys(optKeys);
    toast('Nothing new to add');
    return;
  }

  const keyByPath = new Map(optimistic.map((o) => [normPath(o.path), o.key]));
  const usedKeys = new Set<string>();
  const ensureKey = (path: string, format?: string): string => {
    const existing = keyByPath.get(normPath(path));
    if (existing) {
      usedKeys.add(existing);
      return existing;
    }
    const created: QuickImportItem = {
      key: nextKey(),
      path,
      filename: baseName(path),
      format: format ?? inferFormat(path),
      documentId: null,
      folderId,
      phase: 'checking',
      stageLabel: 'Inspecting',
      completed: {},
      telemetry: null,
      startedAt: now,
      finishedAt: null,
      hovered: false,
    };
    usedKeys.add(created.key);
    useQuickImport.setState((s) => ({ items: [created, ...s.items] }));
    return created.key;
  };

  for (const s of preview.skipped) {
    const k = ensureKey(s.path);
    updateItem(k, (it) => ({
      ...it,
      phase: 'skipped',
      stageLabel: 'Skipped',
      telemetry: SKIP_LABEL[s.reason] ?? 'Skipped',
      finishedAt: Date.now(),
    }));
    scheduleCollapse(k, SKIP_COLLAPSE_MS);
  }

  for (const d of preview.duplicates) {
    const k = ensureKey(d.path);
    updateItem(k, (it) => ({
      ...it,
      phase: 'duplicate',
      stageLabel: 'Already in library',
      existingDocumentId: d.existingDocumentId,
      telemetry: 'Exact file already exists',
      finishedAt: Date.now(),
    }));
  }

  const candidateKeys: { key: string; path: string }[] = [];
  for (const c of preview.candidates) {
    const k = ensureKey(c.path, c.format);
    candidateKeys.push({ key: k, path: c.path });
    updateItem(k, (it) => ({
      ...it,
      format: c.format,
      phase: 'importing',
      stageLabel: 'Adding to library',
    }));
  }

  if (candidateKeys.length > 0) {
    useQuickImport.setState((s) => ({ waveTotal: s.waveTotal + candidateKeys.length }));
  }

  const staleKeys = new Set([...optKeys].filter((k) => !usedKeys.has(k)));
  if (staleKeys.size) removeKeys(staleKeys);

  if (!candidateKeys.length) return;

  try {
    const receipt = await client.importBatch({
      paths: candidateKeys.map((c) => c.path),
      keepSubfolders: false,
      targetFolderId: folderId ?? undefined,
      onDuplicate: 'skip',
      idempotencyKey: mutationId(),
    });
    useImport.setState({ batchId: receipt.batchId });

    for (let i = 0; i < candidateKeys.length; i++) {
      const { key } = candidateKeys[i];
      const docId = receipt.documentIds[i];
      if (!docId) {
        updateItem(key, (it) => ({
          ...it,
          phase: 'skipped',
          stageLabel: 'Not imported',
          finishedAt: Date.now(),
        }));
        scheduleCollapse(key, SKIP_COLLAPSE_MS);
        continue;
      }

      updateItem(key, (it) => ({
        ...it,
        documentId: docId,
        completed: { ...it.completed, import: true },
        phase: it.phase === 'importing' ? 'thumbnail' : it.phase,
        stageLabel: it.phase === 'importing' ? 'Drawing preview' : it.stageLabel,
      }));

      const buffered = bufferedStages.get(docId);
      if (buffered) {
        bufferedStages.delete(docId);
        for (const ev of buffered.events) applyStageEvent(key, ev);
      }

      void hydrateAfterImport(key, docId, !!buffered);
    }
  } catch (e) {
    const msg = isFolioError(e) ? e.message : 'Import could not complete';
    for (const { key } of candidateKeys) {
      updateItem(key, (it) => ({
        ...it,
        phase: 'error',
        stageLabel: 'Import failed',
        telemetry: msg,
        finishedAt: Date.now(),
      }));
    }
  }
}

async function hydrateAfterImport(key: string, docId: string, hadStageEvents: boolean) {
  await hydrateItem(key, docId, true);
  const cur = useQuickImport.getState().items.find((it) => it.key === key);
  if (!cur || cur.phase === 'done' || cur.phase === 'collapsing' || cur.phase === 'locked' || cur.phase === 'error') return;
  if (!hadStageEvents && cur.doc && !cur.doc.flags.includes('indexing')) {
    markDone(key, { completed: { import: true, thumbnail: !!cur.doc.thumbnailUrl, extract: true } });
  }
}

/** Inline action on a duplicate card: import as a separate document sharing stored bytes. */
export async function keepDuplicateCopy(key: string): Promise<void> {
  const item = useQuickImport.getState().items.find((it) => it.key === key);
  if (!item || item.phase !== 'duplicate') return;
  const client = hostClient();
  useQuickImport.setState((s) => ({ waveTotal: s.waveTotal + 1 }));
  updateItem(key, (it) => ({
    ...it,
    phase: 'importing',
    stageLabel: 'Adding separate copy',
    telemetry: null,
    startedAt: Date.now(),
    finishedAt: null,
  }));
  try {
    const receipt = await client.importBatch({
      paths: [item.path],
      keepSubfolders: false,
      targetFolderId: item.folderId ?? undefined,
      onDuplicate: 'keepSeparate',
      idempotencyKey: mutationId(),
    });
    const docId = receipt.documentIds[0];
    if (!docId) {
      dismissQuickItem(key);
      return;
    }
    updateItem(key, (it) => ({
      ...it,
      documentId: docId,
      completed: { import: true },
      phase: 'thumbnail',
      stageLabel: 'Drawing preview',
    }));
    const buffered = bufferedStages.get(docId);
    if (buffered) {
      bufferedStages.delete(docId);
      for (const ev of buffered.events) applyStageEvent(key, ev);
    }
    void hydrateAfterImport(key, docId, !!buffered);
  } catch (e) {
    updateItem(key, (it) => ({
      ...it,
      phase: 'error',
      stageLabel: 'Could not add copy',
      telemetry: isFolioError(e) ? e.message : 'Import failed',
      finishedAt: Date.now(),
    }));
  }
}

/** Inline action on a duplicate card: navigate to the scope holding the existing document and open it. */
export async function showExistingDocument(key: string): Promise<void> {
  const item = useQuickImport.getState().items.find((it) => it.key === key);
  const existingId = item?.existingDocumentId;
  if (!existingId) return;
  dismissQuickItem(key);
  let targetScope: Scope = { kind: 'library' };
  try {
    const doc = await hostClient().getDocument(existingId);
    if (doc.trashedAt !== null) targetScope = { kind: 'trash' };
    else if (doc.reviewState === 'inbox') targetScope = { kind: 'inbox' };
    else if (doc.folderId) targetScope = { kind: 'folder', id: doc.folderId };
  } catch {
    // Fall back to Library scope if lookup fails.
  }
  const app = useApp.getState();
  if (JSON.stringify(app.scope) !== JSON.stringify(targetScope)) {
    app.setScope(targetScope);
  }
  app.open(existingId);
}

/** Inline action on an error card: retry failed jobs for that document. */
export async function retryQuickItem(key: string): Promise<void> {
  const item = useQuickImport.getState().items.find((it) => it.key === key);
  if (!item?.documentId) return;
  const client = hostClient();
  updateItem(key, (it) => ({
    ...it,
    phase: 'extract',
    stageLabel: 'Retrying',
    telemetry: null,
    finishedAt: null,
  }));
  try {
    await client.retryFailed({ documentIds: [item.documentId] });
  } catch (e) {
    updateItem(key, (it) => ({
      ...it,
      phase: 'error',
      stageLabel: 'Retry failed',
      telemetry: isFolioError(e) ? e.message : 'Could not retry',
      finishedAt: Date.now(),
    }));
  }
}
