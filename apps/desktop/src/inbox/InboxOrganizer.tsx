import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useApp } from '../app/state';
import {
  emptyFilters, isFolioError, mutationId, queryKeys, useCatalog, useClient, useSettings,
  type DocDate, type DocumentChange, type DocumentRecord, type FieldKey, type Scope, type Suggestion,
} from '../client';
import { categoryOptions, folderOptions, folderPath, tagOptions } from '../inspector/names';
import { TITLE_LANGUAGES, titleLanguageLabel } from '../settings/AiSection';
import { activeAiDisplayName } from '../settings/aiProviderLabel';
import { secureAi } from '../settings/shared';
import { Button, CategoryPill, Checkbox, Chip, Icon, OptionMenu, formatDocDate } from '../ui';
import './organizer.css';

const NONE = '__none';
const MAX_ORGANIZE_DOCS = 500;
const IPC_CONCURRENCY = 8;
const POLL_BATCH_SIZE = 12;

/** Runs async work with bounded concurrency so large batches never starve Tauri's blocking pool. */
async function mapPool<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T) => Promise<R>,
  cancelled?: () => boolean,
): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (next < items.length) {
      if (cancelled?.()) return;
      const idx = next++;
      out[idx] = await fn(items[idx]);
    }
  });
  await Promise.all(workers);
  return out;
}

type RowState = 'analyzing' | 'ready' | 'idle' | 'applied' | 'skipped' | 'error';
type FilterMode = 'all' | 'changes' | 'new' | 'unchanged';
type DensityMode = 'full' | 'compact';

interface RowDraft {
  doc: DocumentRecord;
  suggestion: Suggestion | null;
  /** Previous suggestion ID being superseded during re-analysis or rules -> AI upgrade. */
  previousSuggestionId?: string | null;
  state: RowState;
  title: string;
  categoryId: string | null;
  newCategory: string | null;
  folderId: string | null;
  newFolder: string | null;
  tagIds: string[];
  newTags: string[];
  /** The suggested document date, applied with the rest unless the user removes it. */
  date: DocDate | null;
  checked: boolean;
  error?: string;
}

function fieldOf(s: Suggestion | null, key: FieldKey) {
  return s?.fields.find((x) => x.key === key);
}

function suggestedTitle(s: Suggestion | null, fallback: string): string {
  const f = fieldOf(s, 'title');
  return f && f.change.op === 'setTitle' ? f.change.title : fallback;
}

function suggestedCategory(s: Suggestion | null, fallback: string | null): { id: string | null; create: string | null } {
  const f = fieldOf(s, 'category');
  if (!f || f.change.op !== 'setCategory') return { id: fallback, create: null };
  return f.change.categoryId ? { id: f.change.categoryId, create: null } : { id: null, create: f.createNames?.[0] ?? null };
}

function suggestedFolder(s: Suggestion | null, fallback: string | null): { id: string | null; create: string | null } {
  const f = fieldOf(s, 'folder');
  if (!f || f.change.op !== 'setFolder') return { id: fallback, create: null };
  return f.change.folderId ? { id: f.change.folderId, create: null } : { id: null, create: f.createNames?.[0] ?? null };
}

function suggestedTags(s: Suggestion | null, fallback: string[]): { ids: string[]; create: string[] } {
  const f = fieldOf(s, 'tags');
  if (!f || f.change.op !== 'addTags') return { ids: [...fallback], create: [] };
  const merged = [...new Set([...fallback, ...f.change.tagIds])];
  return { ids: merged, create: [...(f.createNames ?? [])] };
}

/** A preselected (verified) date suggestion; it is shown and applied unless removed. */
function suggestedDate(s: Suggestion | null): DocDate | null {
  const f = fieldOf(s, 'date');
  return f?.preselected && f.change.op === 'setDate' ? f.change.date : null;
}

function sameList(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

function rowCreatesLabels(r: RowDraft): boolean {
  return Boolean(r.newCategory || r.newFolder || r.newTags.length > 0);
}

function draftFrom(doc: DocumentRecord, s: Suggestion | null, state: RowState, previousSuggestionId: string | null = null): RowDraft {
  const cat = suggestedCategory(s, doc.categoryId);
  const folder = suggestedFolder(s, doc.folderId);
  const tags = suggestedTags(s, doc.tagIds);
  return {
    doc,
    suggestion: s,
    previousSuggestionId,
    state,
    title: suggestedTitle(s, doc.title),
    categoryId: cat.id,
    newCategory: cat.create,
    folderId: folder.id,
    newFolder: folder.create,
    tagIds: tags.ids,
    newTags: tags.create,
    date: suggestedDate(s),
    checked: state === 'ready',
  };
}

export interface OrganizerProps {
  onClose: () => void;
  /** Scope to organize; defaults to the Inbox. */
  scope?: Scope;
  /** Display name of the folder or category when reorganizing an existing scope. */
  scopeLabel?: string;
  /** Explicit selection of document IDs to re-analyze and organize instead of listing a scope. */
  documentIds?: string[];
}

/**
 * Full-canvas List View AI Organize Mode for Inbox, a folder, a category, or selected documents.
 * Shows every document's before/after diff (title, category, folder, tags, date)
 * at a glance so 50+ files can be scanned and applied in one click, with optional
 * single-row inline editing only for exceptions.
 */
export function InboxOrganizer({ onClose, scope, scopeLabel, documentIds }: OrganizerProps) {
  const client = useClient();
  const qc = useQueryClient();
  const catalog = useCatalog();
  const settings = useSettings().data;
  const hideThumbnails = settings?.hideThumbnails ?? false;
  const openDoc = useApp((s) => s.open);
  const ai = settings?.ai;
  const aiOff = !ai || ai.provider === 'off';
  const rulesOnly = ai?.provider === 'rules';

  const selectedIds = useMemo(
    () => (documentIds?.length ? [...new Set(documentIds)].slice(0, MAX_ORGANIZE_DOCS) : []),
    [documentIds],
  );
  const isSelection = selectedIds.length > 0;
  const scopedKind = !isSelection && (scope?.kind === 'folder' || scope?.kind === 'category') ? scope.kind : null;
  const scopedId = scopedKind && scope && 'id' in scope ? scope.id : null;
  const isScoped = scopedKind !== null;
  const scopeNoun = scopedKind === 'category' ? 'category' : 'folder';
  const scopeName =
    scopeLabel?.trim() ||
    (scopedKind === 'folder' && scopedId ? catalog.folders.get(scopedId)?.name : undefined) ||
    (scopedKind === 'category' && scopedId ? catalog.categories.get(scopedId)?.name : undefined) ||
    (scopedKind === 'category' ? 'Category' : 'Folder');
  const targetScope = useMemo<Scope>(
    () => (scopedKind && scopedId ? ({ kind: scopedKind, id: scopedId } as Scope) : { kind: 'inbox' }),
    [scopedKind, scopedId],
  );

  const [rows, setRows] = useState<RowDraft[]>([]);
  const [loading, setLoading] = useState(true);
  const [applyingAll, setApplyingAll] = useState(false);
  const [notice, setNotice] = useState('');
  const [filterMode, setFilterMode] = useState<FilterMode>('all');
  const [density, setDensity] = useState<DensityMode>('full');
  const [searchQuery, setSearchQuery] = useState('');
  const [editingId, setEditingId] = useState<string | null>(null);
  const runId = useRef(0);
  const queuedRun = useRef(0);
  const refreshInFlight = useRef(false);
  const pendingEventIds = useRef<Set<string>>(new Set());
  const pollOffset = useRef(0);
  const rowsRef = useRef<RowDraft[]>(rows);
  rowsRef.current = rows;
  const closedRef = useRef(false);

  // Cancel any in-flight load/requestSuggestion loop immediately on unmount.
  useEffect(() => () => { runId.current += 1; }, []);

  const refreshPending = useCallback(async (activeRun: number, ids?: string[]) => {
    if (activeRun !== runId.current) return;
    if (ids?.length) {
      for (const docId of ids) pendingEventIds.current.add(docId);
    }
    if (refreshInFlight.current) return;

    const analyzing = rowsRef.current.filter((r) => r.state === 'analyzing').map((r) => r.doc.id);
    if (analyzing.length === 0) {
      pendingEventIds.current.clear();
      return;
    }

    refreshInFlight.current = true;
    try {
      const analyzingSet = new Set(analyzing);
      const eventIds = [...pendingEventIds.current].filter((id) => analyzingSet.has(id));
      pendingEventIds.current.clear();

      const allQueued = queuedRun.current === activeRun;
      const queueIdle = allQueued ? (await client.getLibraryStatus()).pendingJobs === 0 : false;
      if (activeRun !== runId.current) return;

      let targets: string[];
      if (queueIdle) {
        targets = analyzing;
      } else if (eventIds.length > 0) {
        targets = eventIds;
      } else if (!ids) {
        // Fallback poll while workers are busy: inspect a small rolling slice instead of all rows.
        const start = pollOffset.current % analyzing.length;
        pollOffset.current = (start + POLL_BATCH_SIZE) % analyzing.length;
        targets = analyzing.slice(start, start + POLL_BATCH_SIZE);
      } else {
        targets = [];
      }
      if (targets.length === 0) return;

      const results = await mapPool(
        targets,
        IPC_CONCURRENCY,
        async (docId) => ({ docId, suggestion: await client.getSuggestion(docId) }),
        () => activeRun !== runId.current,
      );
      if (activeRun !== runId.current) return;
      const byId = new Map(results.filter(Boolean).map((x) => [x.docId, x.suggestion]));
      setRows((cur) =>
        cur.map((r) => {
          if (r.state !== 'analyzing' || !byId.has(r.doc.id)) return r;
          const s = byId.get(r.doc.id) ?? null;
          if (s && (!r.previousSuggestionId || s.id !== r.previousSuggestionId)) {
            return draftFrom(r.doc, s, 'ready');
          }
          if (queueIdle) {
            return s ? draftFrom(r.doc, s, 'ready') : draftFrom(r.doc, null, 'idle');
          }
          return r;
        }),
      );
    } finally {
      refreshInFlight.current = false;
      if (activeRun === runId.current && pendingEventIds.current.size > 0) {
        void refreshPending(activeRun);
      }
    }
  }, [client]);

  const loadScope = useCallback(async (forceSuggest: boolean) => {
    const id = ++runId.current;
    queuedRun.current = 0;
    pendingEventIds.current.clear();
    pollOffset.current = 0;
    setLoading(true);
    setNotice('');
    setEditingId(null);
    try {
      const items: DocumentRecord[] = [];
      if (isSelection) {
        const fetched = await mapPool(
          selectedIds,
          IPC_CONCURRENCY,
          (docId) => client.getDocument(docId).catch(() => null),
          () => id !== runId.current,
        );
        if (id !== runId.current) return;
        for (const doc of fetched) {
          if (doc && !doc.trashedAt) items.push(doc);
        }
      } else {
        let cursor: string | null = null;
        do {
          const page = await client.listDocuments({
            scope: targetScope,
            filters: emptyFilters(),
            sort: isScoped ? 'title' : 'recentlyAdded',
            cursor: cursor ?? undefined,
            limit: 200,
          });
          if (id !== runId.current) return;
          items.push(...page.items);
          cursor = page.nextCursor;
        } while (cursor && items.length < MAX_ORGANIZE_DOCS);
      }

      const existing = await mapPool(
        items,
        IPC_CONCURRENCY,
        async (doc) => ({ doc, suggestion: await client.getSuggestion(doc.id) }),
        () => id !== runId.current,
      );
      if (id !== runId.current) return;

      const needsUpgrade = (s: Suggestion | null) =>
        forceSuggest ||
        !s ||
        ((ai?.provider === 'cli' || ai?.provider === 'local') && (!s.provider || s.provider === 'rules'));

      const initial: RowDraft[] = existing.map(({ doc, suggestion }) => {
        const upgrade = needsUpgrade(suggestion);
        const usable = upgrade ? null : suggestion;
        const state: RowState = usable ? 'ready' : aiOff ? 'idle' : 'analyzing';
        return draftFrom(doc, usable, state, upgrade ? (suggestion?.id ?? null) : null);
      });
      rowsRef.current = initial;
      setRows(initial);
      setLoading(false);

      if (aiOff) return;

      const toRun = existing.filter((x) => needsUpgrade(x.suggestion));
      for (const { doc } of toRun) {
        if (id !== runId.current) return;
        try {
          await client.requestSuggestion(doc.id);
        } catch (e) {
          if (id !== runId.current) return;
          const msg = isFolioError(e) ? e.message : 'Could not analyze';
          setRows((prev) => prev.map((r) => (r.doc.id === doc.id ? { ...r, state: 'error', error: msg } : r)));
        }
      }
      if (id !== runId.current) return;
      queuedRun.current = id;
      await refreshPending(id, toRun.map((x) => x.doc.id));
    } catch (e) {
      if (id !== runId.current) return;
      setNotice(
        isFolioError(e)
          ? e.message
          : isSelection
            ? 'Could not load selected documents'
            : isScoped
              ? `Could not load “${scopeName}”`
              : 'Could not load Inbox items',
      );
      setLoading(false);
    }
  }, [client, aiOff, ai?.provider, targetScope, isSelection, selectedIds, isScoped, scopeName, refreshPending]);

  useEffect(() => {
    if (!settings) return;
    void loadScope(false);
  }, [settings?.ai.provider, loadScope]);

  const hasAnalyzing = rows.some((r) => r.state === 'analyzing');
  useEffect(() => {
    if (!hasAnalyzing) return;
    const activeRun = runId.current;
    const off = client.subscribe((e) => {
      if (e.type === 'documentsChanged') {
        void refreshPending(activeRun, e.documentIds);
      }
    });
    const timer = setInterval(() => void refreshPending(activeRun), 2000);
    return () => {
      off();
      clearInterval(timer);
    };
  }, [hasAnalyzing, client, refreshPending]);

  const changeLanguage = async (titleLanguage: string) => {
    if (!settings) return;
    setNotice('');
    try {
      const next = secureAi(settings, { ...settings, ai: { ...settings.ai, titleLanguage } });
      const stored = await client.updateSettings(next);
      qc.setQueryData(queryKeys.settings, stored);
      const targetText = isSelection ? 'selected documents' : isScoped ? `“${scopeName}”` : 'the Inbox';
      setNotice(
        titleLanguage
          ? `Title language set to ${titleLanguageLabel(titleLanguage)}. Analyzing ${targetText} again…`
          : `Title language set to match each document. Analyzing ${targetText} again…`,
      );
      if (stored.ai.provider !== 'off') {
        await loadScope(true);
      }
    } catch (e) {
      setNotice(isFolioError(e) ? e.message : 'Could not update language preference');
    }
  };

  const applyRow = async (row: RowDraft, showToast = true): Promise<boolean> => {
    const trimmedTitle = row.title.trim() || row.doc.title;
    try {
      let undoId: string | undefined;
      if (row.suggestion) {
        const s = row.suggestion;
        const acceptedKeys: FieldKey[] = [];
        const edits: DocumentChange[] = [];
        const extra: DocumentChange[] = [];

        // Title
        const titleF = fieldOf(s, 'title');
        if (titleF) {
          acceptedKeys.push('title');
          if (trimmedTitle !== suggestedTitle(s, row.doc.title)) edits.push({ op: 'setTitle', title: trimmedTitle });
        } else if (trimmedTitle !== row.doc.title) {
          extra.push({ op: 'setTitle', title: trimmedTitle });
        }

        // Category
        const catF = fieldOf(s, 'category');
        const sugCat = suggestedCategory(s, row.doc.categoryId);
        if (catF) {
          if (row.categoryId === sugCat.id && row.newCategory === sugCat.create) {
            acceptedKeys.push('category');
          } else if (row.categoryId !== null) {
            acceptedKeys.push('category');
            edits.push({ op: 'setCategory', categoryId: row.categoryId });
          } else if (row.newCategory) {
            const created = await client.saveCategory({ name: row.newCategory });
            acceptedKeys.push('category');
            edits.push({ op: 'setCategory', categoryId: created.id });
          } else if (row.doc.categoryId !== null) {
            acceptedKeys.push('category');
            edits.push({ op: 'setCategory', categoryId: null });
          }
        } else if (row.categoryId !== row.doc.categoryId) {
          extra.push({ op: 'setCategory', categoryId: row.categoryId });
        }

        // Folder
        const folderF = fieldOf(s, 'folder');
        const sugFolder = suggestedFolder(s, row.doc.folderId);
        if (folderF) {
          if (row.folderId === sugFolder.id && row.newFolder === sugFolder.create) {
            acceptedKeys.push('folder');
          } else if (row.folderId !== null) {
            acceptedKeys.push('folder');
            edits.push({ op: 'setFolder', folderId: row.folderId });
          } else if (row.newFolder) {
            const created = await client.saveFolder({ name: row.newFolder });
            acceptedKeys.push('folder');
            edits.push({ op: 'setFolder', folderId: created.id });
          } else if (row.doc.folderId !== null) {
            acceptedKeys.push('folder');
            edits.push({ op: 'setFolder', folderId: null });
          }
        } else if (row.folderId !== row.doc.folderId) {
          extra.push({ op: 'setFolder', folderId: row.folderId });
        }

        // Tags
        const tagsF = fieldOf(s, 'tags');
        const sugTags = suggestedTags(s, row.doc.tagIds);
        if (tagsF) {
          if (sameList(row.tagIds, sugTags.ids) && sameList(row.newTags, sugTags.create)) {
            acceptedKeys.push('tags');
          } else {
            const addedIds = row.tagIds.filter((id) => !row.doc.tagIds.includes(id));
            for (const name of row.newTags) {
              const t = await client.saveTag({ name });
              if (!addedIds.includes(t.id)) addedIds.push(t.id);
            }
            if (addedIds.length > 0) {
              acceptedKeys.push('tags');
              edits.push({ op: 'addTags', tagIds: addedIds });
            }
          }
        } else {
          const addedIds = row.tagIds.filter((id) => !row.doc.tagIds.includes(id));
          for (const name of row.newTags) {
            const t = await client.saveTag({ name });
            if (!addedIds.includes(t.id)) addedIds.push(t.id);
          }
          if (addedIds.length > 0) extra.push({ op: 'addTags', tagIds: addedIds });
        }

        if (row.date) acceptedKeys.push('date');

        const res = await client.reviewSuggestion({
          suggestionId: s.id,
          expectedVersion: row.doc.version,
          acceptedKeys,
          edits,
          markReviewed: true,
          mutationId: mutationId(),
        });
        if (res.status === 'conflict') {
          setRows((prev) => prev.map((r) => (r.doc.id === row.doc.id ? { ...r, doc: res.current, error: 'Document changed elsewhere' } : r)));
          return false;
        }
        if (extra.length > 0) {
          const updated = await client.updateDocument({
            documentId: res.document.id,
            expectedVersion: res.document.version,
            changes: extra,
            mutationId: mutationId(),
          });
          if (updated.status === 'updated') undoId = updated.undoId;
        } else {
          undoId = res.undoId;
        }
      } else {
        const changes: DocumentChange[] = [{ op: 'setReviewState', reviewState: 'reviewed' }];
        if (trimmedTitle !== row.doc.title) changes.push({ op: 'setTitle', title: trimmedTitle });
        if (row.categoryId !== row.doc.categoryId) changes.push({ op: 'setCategory', categoryId: row.categoryId });
        if (row.folderId !== row.doc.folderId) changes.push({ op: 'setFolder', folderId: row.folderId });
        const addedTags = row.tagIds.filter((id) => !row.doc.tagIds.includes(id));
        if (addedTags.length > 0) changes.push({ op: 'addTags', tagIds: addedTags });
        const res = await client.updateDocument({
          documentId: row.doc.id,
          expectedVersion: row.doc.version,
          changes,
          mutationId: mutationId(),
        });
        if (res.status === 'conflict') return false;
        undoId = res.undoId;
      }

      setRows((prev) => prev.map((r) => (r.doc.id === row.doc.id ? { ...r, state: 'applied', checked: false } : r)));
      setEditingId((cur) => (cur === row.doc.id ? null : cur));
      if (showToast) {
        useApp.getState().showToast(`Organized “${trimmedTitle}”`, undoId);
        void qc.invalidateQueries();
      }
      return true;
    } catch (e) {
      const msg = isFolioError(e) ? e.message : 'Could not apply';
      setRows((prev) => prev.map((r) => (r.doc.id === row.doc.id ? { ...r, state: 'error', error: msg } : r)));
      return false;
    }
  };

  const skipRow = async (row: RowDraft) => {
    if (row.suggestion) {
      try {
        await client.reviewSuggestion({
          suggestionId: row.suggestion.id,
          expectedVersion: row.doc.version,
          acceptedKeys: [],
          edits: [],
          markReviewed: false,
          mutationId: mutationId(),
        });
      } catch {
        // Leave quiet if already stale.
      }
    }
    setRows((prev) => prev.map((r) => (r.doc.id === row.doc.id ? { ...r, state: 'skipped', checked: false } : r)));
    setEditingId((cur) => (cur === row.doc.id ? null : cur));
  };

  const applyAllSelected = async () => {
    const targets = rows.filter((r) => r.checked && (r.state === 'ready' || r.state === 'idle'));
    if (targets.length === 0) return;
    setApplyingAll(true);
    setEditingId(null);
    let applied = 0;
    for (const row of targets) {
      if (await applyRow(row, false)) applied++;
    }
    if (applied > 0) {
      const noun = applied === 1 ? 'document' : 'documents';
      useApp.getState().showToast(
        isSelection
          ? `Organized ${applied} selected ${noun}`
          : isScoped
            ? `Organized ${applied} ${noun} in “${scopeName}”`
            : `Organized ${applied} ${noun} from Inbox`,
      );
    }
    void qc.invalidateQueries();
    setApplyingAll(false);
  };

  const allDone =
    !loading &&
    !applyingAll &&
    rows.length > 0 &&
    rows.every((r) => r.state === 'applied' || r.state === 'skipped');

  useEffect(() => {
    if (!allDone || closedRef.current) return;
    closedRef.current = true;
    onClose();
  }, [allDone, onClose]);

  const updateRow = (docId: string, patch: Partial<RowDraft>) =>
    setRows((prev) => prev.map((r) => (r.doc.id === docId ? { ...r, ...patch } : r)));

  const stats = useMemo(() => {
    const total = rows.length;
    const ready = rows.filter((r) => r.state === 'ready').length;
    const idle = rows.filter((r) => r.state === 'idle').length;
    const analyzing = rows.filter((r) => r.state === 'analyzing').length;
    const applied = rows.filter((r) => r.state === 'applied').length;
    const withNewLabels = rows.filter((r) => r.state !== 'applied' && r.state !== 'skipped' && rowCreatesLabels(r)).length;
    const selectedRows = rows.filter((r) => r.checked && (r.state === 'ready' || r.state === 'idle'));
    const selected = selectedRows.length;
    const newCats = new Set(selectedRows.map((r) => r.newCategory).filter(Boolean)).size;
    const newFolders = new Set(selectedRows.map((r) => r.newFolder).filter(Boolean)).size;
    const newTags = new Set(selectedRows.flatMap((r) => r.newTags)).size;
    const done = total - analyzing;
    const pct = total > 0 ? Math.round((done / total) * 100) : 100;
    return { total, ready, idle, analyzing, applied, withNewLabels, selected, newCats, newFolders, newTags, pct };
  }, [rows]);

  const createsSummary = useMemo(() => {
    const parts: string[] = [];
    if (stats.newFolders > 0) parts.push(`${stats.newFolders} ${stats.newFolders === 1 ? 'folder' : 'folders'}`);
    if (stats.newCats > 0) parts.push(`${stats.newCats} ${stats.newCats === 1 ? 'category' : 'categories'}`);
    if (stats.newTags > 0) parts.push(`${stats.newTags} ${stats.newTags === 1 ? 'tag' : 'tags'}`);
    return parts.length > 0 ? `Creates ${parts.join(', ')} on apply` : '';
  }, [stats.newFolders, stats.newCats, stats.newTags]);

  const visibleRows = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return rows.filter((r) => {
      if (filterMode === 'changes' && r.state !== 'ready') return false;
      if (filterMode === 'unchanged' && r.state !== 'idle') return false;
      if (filterMode === 'new' && !rowCreatesLabels(r)) return false;
      if (!q) return true;
      const catName = r.categoryId ? catalog.categories.get(r.categoryId)?.name ?? '' : (r.newCategory ?? '');
      const fldName = r.folderId ? folderPath(catalog, r.folderId) ?? '' : (r.newFolder ?? '');
      const tagStr = [
        ...r.tagIds.map((id) => `#${catalog.tags.get(id)?.name ?? ''}`),
        ...r.newTags.map((n) => `#${n}`),
      ].join(' ');
      const hay = `${r.doc.title} ${r.doc.originalFilename} ${r.title} ${catName} ${fldName} ${tagStr}`.toLowerCase();
      return hay.includes(q);
    });
  }, [rows, filterMode, searchQuery, catalog]);

  const selectableVisible = useMemo(
    () => visibleRows.filter((r) => r.state === 'ready' || r.state === 'idle'),
    [visibleRows],
  );
  const allVisibleSelected = selectableVisible.length > 0 && selectableVisible.every((r) => r.checked);

  const toggleSelectAllVisible = (checked: boolean) => {
    const ids = new Set(selectableVisible.map((r) => r.doc.id));
    setRows((prev) => prev.map((r) => (ids.has(r.doc.id) ? { ...r, checked } : r)));
  };

  const providerLabel = !ai
    ? ''
    : ai.provider === 'cli' || ai.provider === 'local'
      ? (activeAiDisplayName(ai) ?? '')
      : ai.provider === 'rules'
        ? 'Basic rules'
        : 'Off';

  const catOptions = [{ id: NONE, label: 'Uncategorized' }, ...categoryOptions(catalog)];
  const fldOptions = [{ id: NONE, label: 'Unfiled' }, ...folderOptions(catalog)];
  const allTagOptions = tagOptions(catalog);
  const headingTitle = isSelection ? 'Organize selected' : isScoped ? `Organize “${scopeName}”` : 'Organize Inbox';

  return (
    <section className="org-view" aria-label={headingTitle}>
      <header className="org-head">
        <div className="org-head-left">
          <div className="org-crumb">
            <span>{isSelection ? 'Library' : scopedKind === 'category' ? 'Categories' : scopedKind === 'folder' ? 'Folders' : 'Inbox'}</span>
            {(isSelection || isScoped) && (
              <>
                <span aria-hidden="true">/</span>
                <span className="trunc">{isSelection ? 'Selected' : scopeName}</span>
              </>
            )}
            <span aria-hidden="true">·</span>
            <span className="org-crumb-accent">Organize</span>
          </div>
          <h1 className="org-title">
            <span className="trunc">{headingTitle}</span>
            {!loading && stats.total > 0 && <span className="org-count mono">{stats.total}</span>}
          </h1>
        </div>

        <div className="org-head-right">
          {!aiOff && rows.length > 0 && (
            <div className="org-density" role="group" aria-label="Row density">
              <button
                type="button"
                className={`org-density-btn${density === 'full' ? ' is-active' : ''}`}
                aria-pressed={density === 'full'}
                onClick={() => setDensity('full')}
              >
                Full
              </button>
              <button
                type="button"
                className={`org-density-btn${density === 'compact' ? ' is-active' : ''}`}
                aria-pressed={density === 'compact'}
                onClick={() => setDensity('compact')}
              >
                Compact
              </button>
            </div>
          )}
          {!aiOff && (
            <label className="org-lang">
              <span>Title language</span>
              <select
                aria-label="Title language"
                value={ai.titleLanguage === 'auto' ? '' : ai.titleLanguage}
                onChange={(e) => void changeLanguage(e.target.value)}
              >
                {TITLE_LANGUAGES.map((l) => (
                  <option key={l.code || 'auto'} value={l.code}>{l.label}</option>
                ))}
              </select>
            </label>
          )}
          <Button onClick={onClose}>Done</Button>
        </div>
      </header>

      {aiOff ? (
        <div className="org-body-pad">
          <div className="org-empty">
            <p className="org-empty-title">AI suggestions are off</p>
            <p>Turn on an AI agent in Settings.</p>
            {/* The organizer stays open behind Settings and reloads once a provider is on. */}
            <Button variant="accent" icon="spark" onClick={() => useApp.getState().openSettings('ai')}>
              Open AI settings
            </Button>
          </div>
        </div>
      ) : (
        <>
          <div className="org-bar-wrap">
            <div className="org-bar">
              <div className="org-bar-top">
                <div className="org-bar-summary">
                  <span className="org-bar-title">
                    <Icon name="spark" size={14} /> {providerLabel}
                  </span>
                  <span className="org-bar-stat">
                    {loading
                      ? (isSelection ? 'Loading selected documents…' : isScoped ? `Loading “${scopeName}”…` : 'Loading Inbox…')
                      : stats.analyzing > 0
                        ? `Analyzing… ${stats.total - stats.analyzing} of ${stats.total}`
                        : `${stats.ready} ready${stats.applied > 0 ? ` · ${stats.applied} organized` : ''}${stats.idle > 0 ? ` · ${stats.idle} unchanged` : ''}`}
                  </span>
                  {createsSummary && <span className="org-creates-pill">{createsSummary}</span>}
                </div>

                <div className="org-bar-actions">
                  {rulesOnly && (
                    <Button icon="spark" onClick={() => useApp.getState().openSettings('ai')}>
                      Turn on an AI agent in Settings
                    </Button>
                  )}
                  <Button disabled={loading || applyingAll} onClick={() => void loadScope(true)}>
                    Re-analyze
                  </Button>
                  <Button
                    variant="accent"
                    icon="check"
                    disabled={applyingAll || stats.selected === 0}
                    onClick={() => void applyAllSelected()}
                  >
                    {applyingAll ? 'Applying…' : `Apply all (${stats.selected})`}
                  </Button>
                </div>
              </div>

              {stats.analyzing > 0 && (
                <div className="org-progress" role="progressbar" aria-valuenow={stats.pct} aria-valuemin={0} aria-valuemax={100}>
                  <div className="org-progress-fill" style={{ width: `${stats.pct}%` }} />
                </div>
              )}

              {!loading && rows.length > 0 && (
                <div className="org-bar-filters">
                  <div className="org-filter-pills" role="tablist" aria-label="Filter suggestions">
                    <button
                      type="button"
                      role="tab"
                      aria-selected={filterMode === 'all'}
                      className={`org-filter-pill${filterMode === 'all' ? ' is-active' : ''}`}
                      onClick={() => setFilterMode('all')}
                    >
                      All <span className="mono">{stats.total}</span>
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={filterMode === 'changes'}
                      className={`org-filter-pill${filterMode === 'changes' ? ' is-active' : ''}`}
                      onClick={() => setFilterMode('changes')}
                    >
                      Has changes <span className="mono">{stats.ready}</span>
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={filterMode === 'new'}
                      className={`org-filter-pill${filterMode === 'new' ? ' is-active' : ''}`}
                      onClick={() => setFilterMode('new')}
                    >
                      New labels <span className="mono">{stats.withNewLabels}</span>
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={filterMode === 'unchanged'}
                      className={`org-filter-pill${filterMode === 'unchanged' ? ' is-active' : ''}`}
                      onClick={() => setFilterMode('unchanged')}
                    >
                      Unchanged <span className="mono">{stats.idle}</span>
                    </button>
                  </div>

                  <input
                    className="org-search"
                    type="search"
                    aria-label="Filter documents or tags"
                    placeholder="Filter documents or #tags…"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                  />
                </div>
              )}
            </div>
          </div>

          {notice && <p className="org-notice" role="status">{notice}</p>}

          {loading ? (
            <div className="org-body-pad">
              <p className="subtle">{isSelection ? 'Loading selected documents…' : isScoped ? `Loading “${scopeName}”…` : 'Loading Inbox…'}</p>
            </div>
          ) : rows.length === 0 ? (
            <div className="org-body-pad">
              <div className="org-empty">
                <p className="org-empty-title">{isSelection ? 'No selected documents' : isScoped ? `This ${scopeNoun} is empty` : 'Inbox is clear'}</p>
                <p>
                  {isSelection
                    ? 'The selected documents are no longer available.'
                    : isScoped
                      ? `There are no documents in this ${scopeNoun} right now.`
                      : 'There are no documents waiting in the Inbox right now.'}
                </p>
              </div>
            </div>
          ) : (
            <div className="org-table-shell">
              <div className="org-table">
                <div className="org-thead org-tgrid">
                  <div className="org-col-check">
                    <Checkbox
                      checked={allVisibleSelected}
                      disabled={selectableVisible.length === 0 || applyingAll}
                      aria-label="Select all visible suggestions"
                      onChange={(e) => toggleSelectAllVisible(e.target.checked)}
                    />
                  </div>
                  <span>Document, AI suggestion &amp; tags</span>
                  <span className="org-col-cat">Category</span>
                  <span className="org-col-folder">Folder</span>
                  <span className="org-col-actions-head">Action</span>
                </div>

                {visibleRows.length === 0 ? (
                  <div className="org-no-matches">
                    <span>No documents match this filter.</span>
                    <Button
                      onClick={() => {
                        setFilterMode('all');
                        setSearchQuery('');
                      }}
                    >
                      Show all
                    </Button>
                  </div>
                ) : (
                  <div
                    className={`org-list${density === 'compact' ? ' is-compact' : ''}`}
                    role="list"
                    aria-label={isSelection ? 'Selected suggestions' : isScoped ? `${scopeName} suggestions` : 'Inbox suggestions'}
                  >
                    {visibleRows.map((row) => {
                      const done = row.state === 'applied' || row.state === 'skipped';
                      const analyzing = row.state === 'analyzing';
                      const editable = !done && !analyzing;
                      const isEditing = editingId === row.doc.id && editable;

                      const currentCat = row.doc.categoryId ? catalog.categories.get(row.doc.categoryId) : undefined;
                      const cat = row.categoryId ? catalog.categories.get(row.categoryId) : undefined;
                      const catChanged = row.categoryId !== row.doc.categoryId || Boolean(row.newCategory);

                      const currentFolder = row.doc.folderId ? folderPath(catalog, row.doc.folderId) : null;
                      const folder = row.folderId ? folderPath(catalog, row.folderId) : null;
                      const folderChanged = row.folderId !== row.doc.folderId || Boolean(row.newFolder);

                      const titleChanged = row.title.trim() !== '' && row.title.trim() !== row.doc.title.trim();
                      const existingTagIds = row.tagIds.filter((tid) => row.doc.tagIds.includes(tid));
                      const suggestedTagIds = row.tagIds.filter((tid) => !row.doc.tagIds.includes(tid));
                      const hasTagsOrDate = existingTagIds.length > 0 || suggestedTagIds.length > 0 || row.newTags.length > 0 || Boolean(row.date);
                      const thumbUrl = hideThumbnails || row.doc.flags.includes('previewUnavailable') ? null : row.doc.thumbnailUrl;

                      const openEdit = () => {
                        if (!editable) return;
                        setEditingId((cur) => (cur === row.doc.id ? null : row.doc.id));
                      };

                      return (
                        <div
                          key={row.doc.id}
                          className={`org-item${isEditing ? ' is-editing' : ''}`}
                          role="listitem"
                          data-state={done ? 'done' : row.state}
                        >
                          <div className="org-trow org-tgrid">
                            <div className="org-col-check">
                              <Checkbox
                                checked={row.checked}
                                disabled={!editable}
                                aria-label={`Select ${row.doc.title}`}
                                onChange={(e) => updateRow(row.doc.id, { checked: e.target.checked })}
                              />
                            </div>

                            <div className="org-doc-cell">
                              {density === 'full' && (
                                <button
                                  type="button"
                                  className="org-thumb"
                                  title={`Preview ${row.doc.title}`}
                                  aria-label={`Preview ${row.doc.title}`}
                                  onClick={() => openDoc(row.doc.id)}
                                >
                                  {thumbUrl ? (
                                    <img src={thumbUrl} alt="" decoding="async" draggable={false} />
                                  ) : (
                                    <span className="mono">{row.doc.format}</span>
                                  )}
                                </button>
                              )}

                              <div className="org-doc-body">
                                {density === 'compact' ? (
                                  <div className="org-compact-line">
                                    {analyzing ? (
                                      <>
                                        <span className="org-orig-title trunc">{row.doc.title}</span>
                                        <span className="org-status">Analyzing…</span>
                                      </>
                                    ) : titleChanged ? (
                                      <>
                                        <button type="button" className="org-suggest-btn trunc" disabled={!editable} onClick={openEdit}>
                                          {row.title}
                                        </button>
                                        <span className="org-orig-file mono trunc" title={row.doc.originalFilename}>
                                          ← {row.doc.originalFilename}
                                        </span>
                                      </>
                                    ) : (
                                      <>
                                        <button type="button" className="org-orig-btn trunc" disabled={!editable} onClick={openEdit}>
                                          {row.doc.title}
                                        </button>
                                        <span className="org-orig-file mono trunc" title={row.doc.originalFilename}>
                                          {row.doc.originalFilename}
                                        </span>
                                      </>
                                    )}
                                  </div>
                                ) : (
                                  <>
                                    <div className="org-orig">
                                      <span
                                        className={`org-orig-title trunc${titleChanged ? ' is-replaced' : ''}`}
                                        title={row.doc.title}
                                      >
                                        {row.doc.title}
                                      </span>
                                      <span className="org-orig-file mono trunc" title={row.doc.originalFilename}>
                                        {row.doc.originalFilename}
                                      </span>
                                    </div>

                                    {analyzing ? (
                                      <span className="org-status">Analyzing…</span>
                                    ) : row.state === 'error' ? (
                                      <span className="set-error">{row.error}</span>
                                    ) : titleChanged ? (
                                      <button
                                        type="button"
                                        className="org-suggest-btn"
                                        disabled={!editable}
                                        onClick={openEdit}
                                      >
                                        <span aria-hidden="true">↳</span>
                                        <span className="trunc">{row.title}</span>
                                      </button>
                                    ) : row.state === 'idle' ? (
                                      <span className="org-status">No changes suggested</span>
                                    ) : (
                                      <button
                                        type="button"
                                        className="org-status-btn"
                                        disabled={!editable}
                                        onClick={openEdit}
                                      >
                                        Title unchanged
                                      </button>
                                    )}
                                  </>
                                )}

                                {editable && (hasTagsOrDate || density === 'full') && (
                                  <div className="org-tags-strip" aria-label={`Tags for ${row.doc.title}`}>
                                    {existingTagIds.map((tid) => {
                                      const name = catalog.tags.get(tid)?.name ?? '…';
                                      return (
                                        <span key={`ex:${tid}`} className="org-tag org-tag-existing">
                                          #{name}
                                        </span>
                                      );
                                    })}
                                    {suggestedTagIds.map((tid) => {
                                      const name = catalog.tags.get(tid)?.name ?? '…';
                                      return (
                                        <span key={`sug:${tid}`} className="org-tag org-tag-suggested">
                                          <span>+#{name}</span>
                                          <button
                                            type="button"
                                            className="org-tag-x"
                                            aria-label={`Remove tag ${name}`}
                                            onClick={() => updateRow(row.doc.id, { tagIds: row.tagIds.filter((x) => x !== tid) })}
                                          >
                                            ×
                                          </button>
                                        </span>
                                      );
                                    })}
                                    {row.newTags.map((name) => (
                                      <span key={`new:${name}`} className="org-tag org-tag-new">
                                        <span>+#{name}</span>
                                        <span className="org-tag-new-label">new</span>
                                        <button
                                          type="button"
                                          className="org-tag-x"
                                          aria-label={`Remove suggested tag ${name}`}
                                          onClick={() => updateRow(row.doc.id, { newTags: row.newTags.filter((x) => x !== name) })}
                                        >
                                          ×
                                        </button>
                                      </span>
                                    ))}
                                    {row.date && (
                                      <span className="org-tag org-tag-date mono">
                                        <Icon name="clock" size={11} />
                                        <span>{formatDocDate(row.date, 'long')}</span>
                                        <button
                                          type="button"
                                          className="org-tag-x"
                                          aria-label={`Do not set the date of ${row.doc.title}`}
                                          onClick={() => updateRow(row.doc.id, { date: null })}
                                        >
                                          ×
                                        </button>
                                      </span>
                                    )}
                                    {density === 'full' && (
                                      <button
                                        type="button"
                                        className="org-tag-add"
                                        onClick={() => setEditingId(row.doc.id)}
                                      >
                                        + tag
                                      </button>
                                    )}
                                  </div>
                                )}

                                <div className="org-mobile-meta">
                                  {cat ? (
                                    <CategoryPill name={cat.name} color={cat.color} />
                                  ) : row.newCategory ? (
                                    <span className="org-new-badge">
                                      <span>{row.newCategory}</span>
                                      <span className="org-new-pill">new</span>
                                    </span>
                                  ) : null}
                                  {folderChanged && (folder || row.newFolder) && (
                                    <span className="org-mobile-folder">
                                      → {folder ?? row.newFolder}
                                      {row.newFolder && <span className="org-new-pill">new</span>}
                                    </span>
                                  )}
                                </div>
                              </div>
                            </div>

                            <div className="org-col-cat">
                              {catChanged && currentCat && (
                                <span className="org-old-val trunc">{currentCat.name}</span>
                              )}
                              <button
                                type="button"
                                className="org-cell-btn"
                                disabled={!editable}
                                onClick={openEdit}
                              >
                                {cat ? (
                                  <CategoryPill name={cat.name} color={cat.color} />
                                ) : row.newCategory ? (
                                  <span className="org-new-badge">
                                    <span className="trunc">{row.newCategory}</span>
                                    <span className="org-new-pill">new</span>
                                  </span>
                                ) : (
                                  <span className="subtle">Uncategorized</span>
                                )}
                              </button>
                            </div>

                            <div className="org-col-folder">
                              <button
                                type="button"
                                className="org-cell-btn"
                                disabled={!editable}
                                onClick={openEdit}
                              >
                                {folderChanged ? (
                                  <span className="org-folder-diff">
                                    <span className="org-folder-arrow" aria-hidden="true">→</span>
                                    <span className="trunc">{folder ?? row.newFolder ?? 'Unfiled'}</span>
                                    {row.newFolder && <span className="org-new-pill">new</span>}
                                  </span>
                                ) : (
                                  <span className="subtle trunc">
                                    {isScoped ? 'Same folder' : (currentFolder ?? 'Unfiled')}
                                  </span>
                                )}
                              </button>
                            </div>

                            <div className="org-col-actions">
                              {row.state === 'applied' ? (
                                <span className="org-badge-ok">Organized</span>
                              ) : row.state === 'skipped' ? (
                                <span className="org-status">Skipped</span>
                              ) : analyzing ? (
                                <span className="org-status">…</span>
                              ) : (
                                <>
                                  <button
                                    type="button"
                                    className={`org-act-btn${isEditing ? ' is-open' : ''}`}
                                    disabled={applyingAll}
                                    onClick={openEdit}
                                  >
                                    {isEditing ? 'Close' : 'Edit'}
                                  </button>
                                  <button
                                    type="button"
                                    className="org-act-apply"
                                    aria-label="Apply"
                                    title="Apply this document"
                                    disabled={applyingAll}
                                    onClick={() => void applyRow(row)}
                                  >
                                    <Icon name="check" size={13} />
                                  </button>
                                  <button
                                    type="button"
                                    className="org-act-skip"
                                    aria-label="Skip"
                                    title="Skip this document"
                                    disabled={applyingAll}
                                    onClick={() => void skipRow(row)}
                                  >
                                    <Icon name="close" size={12} />
                                  </button>
                                </>
                              )}
                            </div>
                          </div>

                          {isEditing && (
                            <div
                              className="org-editor"
                              onKeyDown={(e) => {
                                if (e.key === 'Escape') {
                                  e.stopPropagation();
                                  setEditingId(null);
                                }
                              }}
                            >
                              <div className="org-editor-fields">
                                <label className="org-editor-field">
                                  <span>Title</span>
                                  <input
                                    className="org-name-input"
                                    type="text"
                                    aria-label={`Title for ${row.doc.title}`}
                                    value={row.title}
                                    placeholder="Title"
                                    onChange={(e) =>
                                      updateRow(row.doc.id, {
                                        title: e.target.value,
                                        checked: true,
                                        state: row.state === 'idle' ? 'ready' : row.state,
                                      })
                                    }
                                  />
                                </label>

                                <div className="org-editor-field">
                                  <span>Category</span>
                                  <OptionMenu
                                    label={`Category for ${row.doc.title}`}
                                    searchable
                                    placeholder="Find or create…"
                                    options={catOptions}
                                    value={[row.categoryId ?? NONE]}
                                    onChange={([id]) =>
                                      updateRow(row.doc.id, {
                                        categoryId: id === NONE ? null : id,
                                        newCategory: null,
                                        checked: true,
                                        state: row.state === 'idle' ? 'ready' : row.state,
                                      })
                                    }
                                    onCreate={(name) =>
                                      void client.saveCategory({ name }).then((c) => {
                                        updateRow(row.doc.id, { categoryId: c.id, newCategory: null, checked: true, state: 'ready' });
                                      })
                                    }
                                  >
                                    <button
                                      type="button"
                                      className="org-cat-pick"
                                      aria-label={`Suggested category for ${row.doc.title}: ${cat?.name ?? row.newCategory ?? 'Uncategorized'}`}
                                    >
                                      {cat ? (
                                        <CategoryPill name={cat.name} color={cat.color} />
                                      ) : row.newCategory ? (
                                        <span className="org-new-badge">
                                          <span className="trunc">{row.newCategory}</span>
                                          <span className="org-new-pill">new</span>
                                        </span>
                                      ) : (
                                        <span className="subtle">Category…</span>
                                      )}
                                      <span aria-hidden="true" className="subtle">▾</span>
                                    </button>
                                  </OptionMenu>
                                </div>

                                <div className="org-editor-field">
                                  <span>Folder</span>
                                  <OptionMenu
                                    label={`Folder for ${row.doc.title}`}
                                    searchable
                                    placeholder="Find or create…"
                                    options={fldOptions}
                                    value={[row.folderId ?? NONE]}
                                    onChange={([id]) =>
                                      updateRow(row.doc.id, {
                                        folderId: id === NONE ? null : id,
                                        newFolder: null,
                                        checked: true,
                                        state: row.state === 'idle' ? 'ready' : row.state,
                                      })
                                    }
                                    onCreate={(name) =>
                                      void client.saveFolder({ name }).then((f) => {
                                        updateRow(row.doc.id, { folderId: f.id, newFolder: null, checked: true, state: 'ready' });
                                      })
                                    }
                                  >
                                    <button
                                      type="button"
                                      className="org-cat-pick"
                                      aria-label={`Suggested folder for ${row.doc.title}: ${folder ?? row.newFolder ?? 'Unfiled'}`}
                                    >
                                      {folder ? (
                                        <span className="flex trunc"><Icon name="folder" size={12} /><span className="trunc">{folder}</span></span>
                                      ) : row.newFolder ? (
                                        <span className="org-new-badge">
                                          <Icon name="folder" size={12} />
                                          <span className="trunc">{row.newFolder}</span>
                                          <span className="org-new-pill">new</span>
                                        </span>
                                      ) : (
                                        <span className="subtle">Folder…</span>
                                      )}
                                      <span aria-hidden="true" className="subtle">▾</span>
                                    </button>
                                  </OptionMenu>
                                </div>

                                <div className="org-editor-btns">
                                  <Button onClick={() => setEditingId(null)}>Done</Button>
                                </div>
                              </div>

                              <div className="org-editor-tags">
                                <span className="org-editor-tags-label">Tags</span>
                                {row.tagIds.map((tid) => {
                                  const name = catalog.tags.get(tid)?.name ?? '…';
                                  const isExisting = row.doc.tagIds.includes(tid);
                                  return isExisting ? (
                                    <Chip key={tid} icon="tag">{name}</Chip>
                                  ) : (
                                    <Chip
                                      key={tid}
                                      icon="tag"
                                      removeLabel={`Remove tag ${name}`}
                                      onRemove={() => updateRow(row.doc.id, { tagIds: row.tagIds.filter((x) => x !== tid) })}
                                    >
                                      {name}
                                    </Chip>
                                  );
                                })}
                                {row.newTags.map((name) => (
                                  <Chip
                                    key={`new:${name}`}
                                    icon="tag"
                                    variant="filter"
                                    removeLabel={`Remove suggested tag ${name}`}
                                    onRemove={() => updateRow(row.doc.id, { newTags: row.newTags.filter((x) => x !== name) })}
                                  >
                                    {name} (new)
                                  </Chip>
                                ))}
                                <OptionMenu
                                  label={`Add tag for ${row.doc.title}`}
                                  searchable
                                  placeholder="Find or create…"
                                  options={allTagOptions.filter((t) => !row.tagIds.includes(t.id))}
                                  value={[]}
                                  onChange={([id]) =>
                                    updateRow(row.doc.id, {
                                      tagIds: [...row.tagIds, id],
                                      checked: true,
                                      state: row.state === 'idle' ? 'ready' : row.state,
                                    })
                                  }
                                  onCreate={(name) =>
                                    void client.saveTag({ name }).then((t) => {
                                      if (!row.tagIds.includes(t.id)) {
                                        updateRow(row.doc.id, {
                                          tagIds: [...row.tagIds, t.id],
                                          checked: true,
                                          state: row.state === 'idle' ? 'ready' : row.state,
                                        });
                                      }
                                    })
                                  }
                                >
                                  <Chip variant="add">Tag</Chip>
                                </OptionMenu>
                              </div>
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
          )}
        </>
      )}
    </section>
  );
}
