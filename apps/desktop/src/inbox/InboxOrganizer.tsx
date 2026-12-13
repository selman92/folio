import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useApp } from '../app/state';
import {
  emptyFilters, isFolioError, mutationId, queryKeys, useCatalog, useClient, useSettings,
  type DocDate, type DocumentChange, type DocumentRecord, type FieldKey, type Scope, type Suggestion,
} from '../client';
import { categoryOptions, folderOptions, folderPath, tagOptions } from '../inspector/names';
import { agentName, TITLE_LANGUAGES, titleLanguageLabel } from '../settings/AiSection';
import { secureAi } from '../settings/shared';
import { Button, CategoryPill, Checkbox, Chip, Dialog, Icon, OptionMenu, formatDocDate } from '../ui';
import './organizer.css';

const NONE = '__none';

type RowState = 'analyzing' | 'ready' | 'idle' | 'applied' | 'skipped' | 'error';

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
  /** Display name of the folder when reorganizing an existing folder. */
  scopeLabel?: string;
}

/**
 * AI-assisted organizer for the Inbox or an existing folder: walks through every document,
 * suggests a short explanatory name (in the user's preferred language), category, folder,
 * and tags, lets the user edit any field inline, and applies items individually or in one
 * batch. Automatically closes once all items have been applied or skipped.
 */
export function InboxOrganizer({ onClose, scope, scopeLabel }: OrganizerProps) {
  const client = useClient();
  const qc = useQueryClient();
  const catalog = useCatalog();
  const settings = useSettings().data;
  const ai = settings?.ai;
  const aiOff = !ai || ai.provider === 'off';
  const rulesOnly = ai?.provider === 'rules';

  const folderId = scope?.kind === 'folder' ? scope.id : null;
  const isFolder = folderId !== null;
  const folderName = scopeLabel?.trim() || 'Folder';
  const targetScope = useMemo<Scope>(
    () => (folderId ? { kind: 'folder', id: folderId } : { kind: 'inbox' }),
    [folderId],
  );

  const [rows, setRows] = useState<RowDraft[]>([]);
  const [loading, setLoading] = useState(true);
  const [applyingAll, setApplyingAll] = useState(false);
  const [notice, setNotice] = useState('');
  const runId = useRef(0);
  const queuedRun = useRef(0);
  const rowsRef = useRef<RowDraft[]>(rows);
  rowsRef.current = rows;
  const closedRef = useRef(false);

  const refreshPending = useCallback(async (activeRun: number, ids?: string[]) => {
    if (activeRun !== runId.current) return;
    const analyzingSet = new Set(rowsRef.current.filter((r) => r.state === 'analyzing').map((r) => r.doc.id));
    if (analyzingSet.size === 0) return;

    const allQueued = queuedRun.current === activeRun;
    // Check queue status before reading suggestions so if pendingJobs === 0,
    // any suggestion written by the finished job is guaranteed to be visible.
    const queueIdle = allQueued ? (await client.getLibraryStatus()).pendingJobs === 0 : false;
    if (activeRun !== runId.current) return;

    const targets = queueIdle
      ? [...analyzingSet]
      : ids
        ? ids.filter((id) => analyzingSet.has(id))
        : [...analyzingSet];
    if (targets.length === 0) return;

    const results = await Promise.all(
      targets.map(async (docId) => ({ docId, suggestion: await client.getSuggestion(docId) })),
    );
    if (activeRun !== runId.current) return;
    const byId = new Map(results.map((x) => [x.docId, x.suggestion]));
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
  }, [client]);

  const loadScope = useCallback(async (forceSuggest: boolean) => {
    const id = ++runId.current;
    queuedRun.current = 0;
    setLoading(true);
    setNotice('');
    try {
      const page = await client.listDocuments({
        scope: targetScope,
        filters: emptyFilters(),
        sort: isFolder ? 'title' : 'recentlyAdded',
        limit: 200,
      });
      if (id !== runId.current) return;
      const items = page.items;
      const existing = await Promise.all(
        items.map(async (doc) => ({ doc, suggestion: await client.getSuggestion(doc.id) })),
      );
      if (id !== runId.current) return;

      // If a real AI CLI agent is enabled, automatically upgrade any stale 'rules' suggestion.
      const needsUpgrade = (s: Suggestion | null) =>
        forceSuggest || !s || (ai?.provider === 'cli' && (!s.provider || s.provider === 'rules'));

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
      setNotice(isFolioError(e) ? e.message : isFolder ? `Could not load “${folderName}”` : 'Could not load Inbox items');
      setLoading(false);
    }
  }, [client, aiOff, ai?.provider, targetScope, isFolder, folderName, refreshPending]);

  useEffect(() => {
    if (!settings) return;
    void loadScope(false);
  }, [settings?.ai.provider, loadScope]);

  const analyzingCount = rows.filter((r) => r.state === 'analyzing').length;
  useEffect(() => {
    if (analyzingCount === 0) return;
    const activeRun = runId.current;
    const off = client.subscribe((e) => {
      if (e.type === 'documentsChanged') {
        void refreshPending(activeRun, e.documentIds);
      }
    });
    const timer = setInterval(() => void refreshPending(activeRun), 1200);
    return () => {
      off();
      clearInterval(timer);
    };
  }, [analyzingCount, client, refreshPending]);

  const changeLanguage = async (titleLanguage: string) => {
    if (!settings) return;
    setNotice('');
    try {
      const next = secureAi(settings, { ...settings, ai: { ...settings.ai, titleLanguage } });
      const stored = await client.updateSettings(next);
      qc.setQueryData(queryKeys.settings, stored);
      setNotice(
        titleLanguage
          ? `Name language set to ${titleLanguageLabel(titleLanguage)}. Re-analyzing ${isFolder ? `“${folderName}”` : 'Inbox'}…`
          : `Name language set to match each document. Re-analyzing ${isFolder ? `“${folderName}”` : 'Inbox'}…`,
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

        // Category (reuse suggestion's auto-create if unchanged, else pass edit or extra)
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

        // Folder (reuse suggestion's auto-create if unchanged, else pass edit or extra)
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

        // Tags (reuse suggestion's auto-create if unchanged, else resolve & send edit/extra)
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
      if (showToast) {
        useApp.getState().showToast(`Organized "${trimmedTitle}"`, undoId);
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
  };

  const applyAllSelected = async () => {
    const targets = rows.filter((r) => r.checked && (r.state === 'ready' || r.state === 'idle'));
    if (targets.length === 0) return;
    setApplyingAll(true);
    let applied = 0;
    for (const row of targets) {
      if (await applyRow(row, false)) applied++;
    }
    if (applied > 0) {
      useApp.getState().showToast(
        isFolder
          ? `Organized ${applied} ${applied === 1 ? 'document' : 'documents'} in “${folderName}”`
          : `Organized ${applied} ${applied === 1 ? 'document' : 'documents'} from Inbox`,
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
    const selected = rows.filter((r) => r.checked && (r.state === 'ready' || r.state === 'idle')).length;
    const done = total - analyzing;
    const pct = total > 0 ? Math.round((done / total) * 100) : 100;
    return { total, ready, idle, analyzing, applied, selected, pct };
  }, [rows]);

  const providerLabel = !ai
    ? ''
    : ai.provider === 'cli'
      ? agentName(ai.cliPreset, ai.cliCommand)
      : ai.provider === 'rules'
        ? 'Built-in rules (on device)'
        : 'Off';

  const catOptions = [{ id: NONE, label: 'None' }, ...categoryOptions(catalog)];
  const fldOptions = [{ id: NONE, label: 'Unfiled' }, ...folderOptions(catalog)];
  const allTagOptions = tagOptions(catalog);

  return (
    <Dialog
      title={isFolder ? `Reorganize “${folderName}” with AI` : 'AI Inbox Organizer'}
      onClose={onClose}
      wide
      className="org-dialog"
      footer={
        <div className="org-foot">
          <div className="org-foot-left">
            {!aiOff && stats.total > 0 && (
              <>
                <span>
                  {stats.analyzing > 0
                    ? `Analyzing… ${stats.total - stats.analyzing} of ${stats.total}`
                    : `${stats.ready} ready${stats.applied > 0 ? ` · ${stats.applied} organized` : ''}${stats.idle > 0 ? ` · ${stats.idle} unchanged` : ''}`}
                </span>
                <Button disabled={loading || applyingAll} onClick={() => void loadScope(true)}>
                  Re-analyze
                </Button>
              </>
            )}
          </div>
          <div className="org-foot-right">
            <Button onClick={onClose}>Close</Button>
            {!aiOff && (
              <Button
                variant="accent"
                icon="check"
                disabled={applyingAll || stats.selected === 0}
                onClick={() => void applyAllSelected()}
              >
                {applyingAll ? 'Applying…' : `Apply selected (${stats.selected})`}
              </Button>
            )}
          </div>
        </div>
      }
    >
      {aiOff ? (
        <div className="org-empty">
          <p className="org-empty-title">AI suggestions are currently off</p>
          <p>
            Turn on an installed AI agent (such as Claude Code or Codex) in Settings so Folio can read each{' '}
            {isFolder ? 'document in this folder' : 'Inbox file'} and suggest a short name, category, folder, and tags
            in your preferred language.
          </p>
          <Button
            variant="accent"
            icon="spark"
            onClick={() => {
              onClose();
              useApp.getState().openSettings('ai');
            }}
          >
            Open AI settings
          </Button>
        </div>
      ) : (
        <>
          <div className="org-bar">
            <div className="org-bar-info">
              <span className="org-bar-title">
                <Icon name="spark" size={14} /> {providerLabel}
              </span>
              <span className="org-bar-sub">
                {rulesOnly
                  ? 'Basic pattern rules only (not an AI model) — cannot read and understand PDF meaning.'
                  : isFolder
                    ? 'Suggests a short name, category, folder, and tags for each document in this folder. New labels are created only when you apply.'
                    : 'Suggests a short name, category, folder, and tags for each Inbox item. New labels are created only when you apply.'}
              </span>
            </div>
            <div className="org-bar-controls">
              {rulesOnly && (
                <Button
                  variant="accent"
                  icon="spark"
                  onClick={() => {
                    onClose();
                    useApp.getState().openSettings('ai');
                  }}
                >
                  Switch to AI agent
                </Button>
              )}
              <label className="org-lang">
                <span>Name language</span>
                <select
                  aria-label="Name language"
                  value={ai.titleLanguage === 'auto' ? '' : ai.titleLanguage}
                  onChange={(e) => void changeLanguage(e.target.value)}
                >
                  {TITLE_LANGUAGES.map((l) => (
                    <option key={l.code || 'auto'} value={l.code}>{l.label}</option>
                  ))}
                </select>
              </label>
            </div>
          </div>

          {stats.analyzing > 0 && (
            <div className="org-progress" role="progressbar" aria-valuenow={stats.pct} aria-valuemin={0} aria-valuemax={100}>
              <div className="org-progress-fill" style={{ width: `${stats.pct}%` }} />
            </div>
          )}

          {notice && <p className="insp-notice" role="status">{notice}</p>}

          {loading ? (
            <p className="subtle">{isFolder ? `Loading “${folderName}”…` : 'Loading Inbox…'}</p>
          ) : rows.length === 0 ? (
            <div className="org-empty">
              <p className="org-empty-title">{isFolder ? 'This folder is empty' : 'Inbox is clear'}</p>
              <p>
                {isFolder
                  ? 'There are no documents in this folder right now.'
                  : 'There are no documents waiting in the Inbox right now.'}
              </p>
            </div>
          ) : (
            <div className="org-list" role="list" aria-label={isFolder ? `${folderName} suggestions` : 'Inbox suggestions'}>
              {rows.map((row) => {
                const done = row.state === 'applied' || row.state === 'skipped';
                const cat = row.categoryId ? catalog.categories.get(row.categoryId) : undefined;
                const folder = row.folderId ? folderPath(catalog, row.folderId) : null;
                return (
                  <div key={row.doc.id} className="org-row" role="listitem" data-state={done ? 'done' : row.state}>
                    <div className="org-row-check">
                      <Checkbox
                        checked={row.checked}
                        disabled={done || row.state === 'analyzing'}
                        aria-label={`Select ${row.doc.title}`}
                        onChange={(e) => updateRow(row.doc.id, { checked: e.target.checked })}
                      />
                    </div>

                    <div className="org-row-main">
                      <div className="org-row-orig">
                        <span className="org-row-orig-name" title={row.doc.title}>
                          Current: {row.doc.title}
                        </span>
                        <span className="mono">{row.doc.originalFilename}</span>
                      </div>

                      <div className="org-row-fields">
                        <input
                          className="org-name-input"
                          type="text"
                          aria-label={`Suggested name for ${row.doc.title}`}
                          value={row.title}
                          disabled={done || row.state === 'analyzing'}
                          placeholder={row.state === 'analyzing' ? 'Analyzing document…' : 'Document name'}
                          onChange={(e) => updateRow(row.doc.id, { title: e.target.value, checked: true, state: row.state === 'idle' ? 'ready' : row.state })}
                        />

                        <OptionMenu
                          label={`Category for ${row.doc.title}`}
                          searchable
                          placeholder="Choose or create category…"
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
                              updateRow(row.doc.id, { categoryId: c.id, newCategory: null, checked: true });
                            })
                          }
                        >
                          <button
                            type="button"
                            className="org-cat-pick"
                            disabled={done || row.state === 'analyzing'}
                            aria-label={`Suggested category for ${row.doc.title}: ${cat?.name ?? row.newCategory ?? 'None'}`}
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

                        <OptionMenu
                          label={`Folder for ${row.doc.title}`}
                          searchable
                          placeholder="Choose or create folder…"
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
                              updateRow(row.doc.id, { folderId: f.id, newFolder: null, checked: true });
                            })
                          }
                        >
                          <button
                            type="button"
                            className="org-cat-pick"
                            disabled={done || row.state === 'analyzing'}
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

                      {!done && row.state !== 'analyzing' && (
                        <div className="org-tags-row" aria-label={`Tags for ${row.doc.title}`}>
                          {row.tagIds.map((tid) => {
                            const name = catalog.tags.get(tid)?.name ?? '…';
                            return (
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
                          {row.date && (
                            <Chip
                              icon="clock"
                              removeLabel={`Do not set the date of ${row.doc.title}`}
                              onRemove={() => updateRow(row.doc.id, { date: null })}
                            >
                              {formatDocDate(row.date, 'long')}
                            </Chip>
                          )}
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
                            placeholder="Find or create tag…"
                            options={allTagOptions.filter((t) => !row.tagIds.includes(t.id))}
                            value={[]}
                            onChange={([id]) => updateRow(row.doc.id, { tagIds: [...row.tagIds, id], checked: true })}
                            onCreate={(name) =>
                              void client.saveTag({ name }).then((t) => {
                                if (!row.tagIds.includes(t.id)) updateRow(row.doc.id, { tagIds: [...row.tagIds, t.id], checked: true });
                              })
                            }
                          >
                            <Chip variant="add">Tag</Chip>
                          </OptionMenu>
                        </div>
                      )}

                      <div className="org-row-meta">
                        {row.state === 'analyzing' && <span className="org-status">Analyzing…</span>}
                        {row.state === 'ready' && <span className="org-status org-status-ready">Suggested</span>}
                        {row.state === 'idle' && <span className="org-status">No changes suggested</span>}
                        {row.state === 'applied' && <span className="org-status org-status-ready">Organized</span>}
                        {row.state === 'skipped' && <span className="org-status">Skipped</span>}
                        {row.state === 'error' && <span className="set-error">{row.error}</span>}
                      </div>
                    </div>

                    <div className="org-row-actions">
                      {!done && (
                        <>
                          <Button
                            variant="accent"
                            disabled={applyingAll || row.state === 'analyzing'}
                            onClick={() => void applyRow(row)}
                          >
                            Apply
                          </Button>
                          <Button
                            disabled={applyingAll}
                            onClick={() => void skipRow(row)}
                          >
                            Skip
                          </Button>
                        </>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </>
      )}
    </Dialog>
  );
}
