import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useApp } from '../app/state';
import {
  emptyFilters, isFolioError, queryKeys, useCatalog, useClient, useSettings,
  type DocumentChange, type DocumentRecord, type FieldKey, type Suggestion,
} from '../client';
import { useReader } from '../reader/readerState';
import { formatLocalBadge } from '../settings/aiProviderLabel';
import { Button, Checkbox, Icon, OptionMenu, formatDocDate } from '../ui';
import { categoryOptions, folderOptions, folderPath, personLabel, personOptions, tagOptions, type Catalog } from './names';
import { advanceReview, initialChecks, reviewRequest, type ReviewMode } from './reviewFlow';
import { clearSuggestJob, isSuggestActive, startSuggestion, useSuggestProgress } from './suggestProgress';
import { SuggestSpinner, SuggestStatus, suggestButtonLabel } from './SuggestStatus';

const LABEL: Record<FieldKey, string> = {
  title: 'Title', date: 'Date', folder: 'Folder', category: 'Category', tags: 'Tags', people: 'Person',
};

function providerBadge(provider?: string): string {
  if (!provider || provider === 'rules') return 'Basic rules';
  if (provider === 'cli:claude') return 'Claude Code';
  if (provider === 'cli:codex') return 'Codex';
  if (provider === 'cli:agy') return 'Antigravity';
  if (provider === 'cli:gemini') return 'Gemini CLI';
  if (provider === 'cli:opencode') return 'OpenCode';
  if (provider === 'cli:copilot') return 'GitHub Copilot';
  if (provider.startsWith('cli:')) return 'AI agent';
  const local = formatLocalBadge(provider);
  if (local) return local;
  return provider;
}

/** "Suggested filing": evidence, one checkbox per proposed field, apply / mark reviewed / skip. */
export function Review({ doc, suggestion, head }: { doc: DocumentRecord; suggestion: Suggestion; head: ReactNode }) {
  const client = useClient();
  const qc = useQueryClient();
  const catalog = useCatalog();
  const ai = useSettings().data?.ai;
  const sort = useApp((s) => s.sort);
  const setEvidence = useReader((s) => s.setEvidence);
  const [checked, setChecked] = useState(() => initialChecks(suggestion));
  const [edits, setEdits] = useState<Partial<Record<FieldKey, DocumentChange>>>({});
  const [tagPick, setTagPick] = useState<TagPick>(() => initialTagPick(suggestion));
  const [editing, setEditing] = useState<FieldKey | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const suggestJob = useSuggestProgress((s) => s.jobs[doc.id]);
  const reanalyzing = isSuggestActive(suggestJob);
  const fromRules = !suggestion.provider || suggestion.provider === 'rules';

  useEffect(() => {
    const cur = useSuggestProgress.getState().jobs[doc.id];
    if (cur && isSuggestActive(cur) && cur.previousSuggestionId && cur.previousSuggestionId !== suggestion.id) {
      clearSuggestJob(doc.id);
    }
  }, [doc.id, suggestion.id]);

  useEffect(() => {
    setEvidence({ documentId: doc.id, items: suggestion.evidence });
    return () => setEvidence(null);
  }, [doc.id, suggestion, setEvidence]);

  const tagsField = suggestion.fields.find((f) => f.key === 'tags');
  const proposedTags = proposedTagsOf(tagsField);

  const setFieldChecked = (key: FieldKey, on: boolean) =>
    setChecked((c) => {
      const next = new Set(c);
      if (on) next.add(key);
      else next.delete(key);
      return next;
    });

  const toggle = (key: FieldKey, on = !checked.has(key)) => {
    setFieldChecked(key, on);
    if (key === 'tags') {
      if (on) {
        // Re-checking Tags with nothing picked restores all proposed tags.
        setTagPick((p) => (p.ids.length || p.newNames.length ? p : { ids: [...proposedTags.ids], newNames: [...proposedTags.newNames] }));
      } else {
        setTagPick({ ids: [], newNames: [] });
      }
    }
  };

  const toggleExistingTag = (id: string) => {
    setTagPick((p) => {
      const has = p.ids.includes(id);
      const ids = has ? p.ids.filter((x) => x !== id) : [...p.ids, id];
      setFieldChecked('tags', ids.length + p.newNames.length > 0);
      return { ...p, ids };
    });
  };

  const toggleNewTag = (name: string) => {
    setTagPick((p) => {
      const has = p.newNames.includes(name);
      const newNames = has ? p.newNames.filter((x) => x !== name) : [...p.newNames, name];
      setFieldChecked('tags', p.ids.length + newNames.length > 0);
      return { ...p, newNames };
    });
  };

  const pickCatalogTags = (ids: string[]) => {
    setTagPick((p) => {
      setFieldChecked('tags', ids.length + p.newNames.length > 0);
      return { ...p, ids };
    });
  };

  const edit = (key: FieldKey, change: DocumentChange) => {
    setEdits((e) => ({ ...e, [key]: change }));
    setFieldChecked(key, true);
  };

  const decide = async (mode: ReviewMode, keys: Set<FieldKey> = checked) => {
    setBusy(true);
    setNotice('');
    try {
      // Inbox order before the decision, to find the next item.
      const list = { scope: { kind: 'inbox' }, filters: emptyFilters(), sort, limit: 200 } as const;
      const inbox = await qc.ensureQueryData({ queryKey: queryKeys.documents(list), queryFn: () => client.listDocuments(list) });
      const ids = inbox.items.map((d) => d.id);

      // Resolve custom tag subsets (create only the new suggested tags the user actually selected).
      const finalEdits: Partial<Record<FieldKey, DocumentChange>> = { ...edits };
      const finalKeys = new Set(keys);
      if (mode === 'apply' && finalKeys.has('tags') && tagsField) {
        const useAllProposed =
          !checked.has('tags') && tagPick.ids.length === 0 && tagPick.newNames.length === 0;
        if (!useAllProposed && !sameTagPick(tagPick, proposedTags)) {
          const combined = [...tagPick.ids];
          for (const name of tagPick.newNames) {
            const created = await client.saveTag({ name });
            if (!combined.includes(created.id)) combined.push(created.id);
          }
          if (combined.length > 0) {
            finalEdits.tags = { op: 'addTags', tagIds: combined };
          } else {
            finalKeys.delete('tags');
          }
        }
      }

      const res = await client.reviewSuggestion(reviewRequest(suggestion, doc.version, mode, finalKeys, finalEdits));
      if (res.status === 'conflict') {
        qc.setQueryData(queryKeys.document(doc.id), res.current);
        const fresh = await qc.fetchQuery({ queryKey: queryKeys.suggestion(doc.id), queryFn: () => client.getSuggestion(doc.id), staleTime: 0 });
        if (fresh) {
          setChecked(initialChecks(fresh));
          setTagPick(initialTagPick(fresh));
        }
        setEdits({});
        setNotice('This document changed elsewhere. The suggestion was reloaded: check it and decide again.');
        return;
      }
      qc.setQueryData(queryKeys.document(doc.id), res.document);
      const title = res.document.title;
      const message = mode === 'apply' ? `Filed “${title}” from Inbox` : mode === 'keep' ? `Marked “${title}” reviewed` : `Skipped “${title}”`;
      useApp.getState().showToast(message, res.undoId);
      advanceReview(ids, doc.id);
    } catch (e) {
      setNotice(isFolioError(e) ? `Could not save: ${e.message}` : 'Could not save the review');
    } finally {
      setBusy(false);
    }
  };

  const selectableKeys = suggestion.fields.filter((f) => f.key !== 'people').map((f) => f.key);
  const allSelected = selectableKeys.length > 0 && selectableKeys.every((k) => checked.has(k));
  const allToApply = new Set<FieldKey>([...checked, ...selectableKeys]);
  const toggleAll = () => {
    if (allSelected) {
      setChecked(new Set());
      setTagPick({ ids: [], newNames: [] });
    } else {
      setChecked(new Set(selectableKeys));
      if (tagsField) {
        setTagPick((p) => (p.ids.length || p.newNames.length ? p : { ids: [...proposedTags.ids], newNames: [...proposedTags.newNames] }));
      }
    }
  };

  return (
    <div className="insp">
      {head}

      <div className={fromRules ? 'insp-review is-rules' : 'insp-review'}>
        <div className="insp-review-head">
          <Icon name="spark" size={14} /> Suggested filing
          <span className="subtle" style={{ marginLeft: 'auto', fontWeight: 450 }}>{providerBadge(suggestion.provider)}</span>
        </div>
        {selectableKeys.length > 0 && !allSelected && (
          <button type="button" className="insp-ai-link" onClick={toggleAll}>
            Select all suggestions ({selectableKeys.length})
          </button>
        )}
        {fromRules && (
          ai?.provider === 'cli' || ai?.provider === 'local' ? (
            <>
              <Button
                icon={reanalyzing ? undefined : 'spark'}
                className={reanalyzing ? 'insp-ai-btn is-running' : 'insp-ai-btn'}
                disabled={reanalyzing}
                aria-busy={reanalyzing || undefined}
                onClick={() => void startSuggestion(client, qc, doc.id, { previousSuggestionId: suggestion.id })}
              >
                {reanalyzing && <SuggestSpinner />}
                {suggestButtonLabel(suggestJob, 'Suggest with AI', 'Analyzing with AI…')}
              </Button>
              <SuggestStatus documentId={doc.id} job={suggestJob} ai={ai} />
            </>
          ) : (
            <button type="button" className="insp-ai-link" onClick={() => useApp.getState().openSettings('ai')}>
              Turn on an AI agent in Settings
            </button>
          )
        )}
      </div>

      <div className="insp-props" role="group" aria-label="Suggested fields">
        {suggestion.fields.map((f) => {
          const edited = edits[f.key];
          const change = edited ?? f.change;
          const createNames = edited ? [] : (f.createNames ?? []);
          const next = describe(change, catalog, createNames);
          const now = replaced(change, doc, catalog);
          const note = f.key === 'people' ? (f.note ?? 'Confirm this is the right person before linking') : f.note;
          if (change.op === 'addTags') {
            const allExistingIds = [...new Set([...proposedTags.ids, ...tagPick.ids])];
            const totalCount = allExistingIds.length + proposedTags.newNames.length;
            const pickedCount = tagPick.ids.length + tagPick.newNames.length;
            const pickedNewCount = tagPick.newNames.length;
            const partial = pickedCount > 0 && pickedCount < totalCount;
            return (
              <div key={f.key} className="insp-prop insp-prop-tags">
                <Checkbox className="insp-prop-check" checked={checked.has(f.key)} onChange={() => toggle(f.key)}>
                  <span className="insp-prop-k">
                    {LABEL[f.key]}
                    {partial && <span className="insp-prop-count"> · {pickedCount} of {totalCount}</span>}
                  </span>
                </Checkbox>
                <SuggestedTags
                  existingIds={allExistingIds}
                  newNames={proposedTags.newNames}
                  selectedIds={tagPick.ids}
                  selectedNewNames={tagPick.newNames}
                  catalog={catalog}
                  onToggleId={toggleExistingTag}
                  onToggleNew={toggleNewTag}
                />
                <p className="insp-prop-note is-quiet insp-tags-hint">
                  {pickedNewCount > 0
                    ? `Creates ${pickedNewCount === 1 ? '1 new tag' : `${pickedNewCount} new tags`}`
                    : pickedCount === 0
                      ? 'Click tags to pick individually'
                      : null}
                </p>
                <FieldEditor
                  label={LABEL[f.key]}
                  change={{ op: 'addTags', tagIds: tagPick.ids }}
                  catalog={catalog}
                  onChange={(c) => c.op === 'addTags' && pickCatalogTags(c.tagIds)}
                  onInline={() => setEditing(f.key)}
                />
              </div>
            );
          }

          return (
            <div key={f.key} className="insp-prop">
              <Checkbox className="insp-prop-check" checked={checked.has(f.key)} onChange={() => toggle(f.key)}>
                <span className="insp-prop-k">{LABEL[f.key]}</span>
                {now !== null && now !== next ? (
                  <span className="insp-prop-v insp-prop-swap">
                    <span className="sr-only">from </span>
                    <span className="insp-prop-old">{now}</span>
                    <Icon name="right" size={12} />
                    <span className="sr-only"> to </span>
                    <FieldValue change={change} createNames={createNames} fallback={next} />
                  </span>
                ) : (
                  <span className="insp-prop-v">
                    <FieldValue change={change} createNames={createNames} fallback={next} />
                  </span>
                )}
                {note && <span className="insp-prop-note">{note}</span>}
              </Checkbox>
              <FieldEditor
                label={LABEL[f.key]}
                change={change}
                catalog={catalog}
                onChange={(c) => edit(f.key, c)}
                onInline={() => setEditing(f.key)}
              />
              {editing === f.key && (
                <InlineEdit change={change} onDone={(c) => (setEditing(null), c && edit(f.key, c))} />
              )}
            </div>
          );
        })}
      </div>

      <div className="insp-decide">
        {!allSelected && selectableKeys.length > 0 ? (
          <>
            <Button variant="accent" icon="spark" disabled={busy} onClick={() => void decide('apply', allToApply)}>
              Apply all ({allToApply.size})
            </Button>
            {checked.size > 0 && (
              <Button icon="check" disabled={busy} onClick={() => void decide('apply')}>
                Apply selected
              </Button>
            )}
          </>
        ) : (
          <Button variant="accent" icon="check" disabled={busy || checked.size === 0} onClick={() => void decide('apply')}>
            Apply selected
          </Button>
        )}
        <Button disabled={busy} onClick={() => void decide('keep')}>Mark reviewed</Button>
        <button type="button" className="insp-skip" disabled={busy} onClick={() => void decide('skip')}>Skip</button>
      </div>
      <p className="insp-notice" role="status">{notice}</p>
    </div>
  );
}

interface TagPick {
  ids: string[];
  newNames: string[];
}

function proposedTagsOf(field: Suggestion['fields'][number] | undefined): TagPick {
  if (!field || field.change.op !== 'addTags') return { ids: [], newNames: [] };
  return { ids: field.change.tagIds, newNames: field.createNames ?? [] };
}

function initialTagPick(s: Suggestion): TagPick {
  const field = s.fields.find((f) => f.key === 'tags');
  if (!field || !field.preselected) return { ids: [], newNames: [] };
  return proposedTagsOf(field);
}

function sameTagPick(a: TagPick, b: TagPick): boolean {
  if (a.ids.length !== b.ids.length || a.newNames.length !== b.newNames.length) return false;
  const aIds = new Set(a.ids);
  const aNew = new Set(a.newNames);
  return b.ids.every((id) => aIds.has(id)) && b.newNames.every((n) => aNew.has(n));
}

/** Individually toggleable tag pills: click any pill to include/exclude it from the suggestion. */
function SuggestedTags({
  existingIds,
  newNames,
  selectedIds,
  selectedNewNames,
  catalog,
  onToggleId,
  onToggleNew,
}: {
  existingIds: string[];
  newNames: string[];
  selectedIds: string[];
  selectedNewNames: string[];
  catalog: Catalog;
  onToggleId: (id: string) => void;
  onToggleNew: (name: string) => void;
}) {
  const existing = existingIds.map((id) => ({ id, name: catalog.tags.get(id)?.name ?? '…' }));
  if (!existing.length && !newNames.length) {
    return <span className="insp-prop-v insp-tags-empty">No tags</span>;
  }
  return (
    <div className="insp-tag-pills" role="group" aria-label="Suggested tags">
      {existing.map((t) => {
        const on = selectedIds.includes(t.id);
        return (
          <button
            key={t.id}
            type="button"
            className={`insp-tag-pill${on ? ' is-on' : ' is-off'}`}
            aria-pressed={on}
            onClick={() => onToggleId(t.id)}
          >
            <Icon name={on ? 'check' : 'tag'} size={10} />
            <span>{t.name}</span>
          </button>
        );
      })}
      {newNames.map((name) => {
        const on = selectedNewNames.includes(name);
        return (
          <button
            key={`new:${name}`}
            type="button"
            className={`insp-tag-pill is-new${on ? ' is-on' : ' is-off'}`}
            aria-pressed={on}
            title={on ? 'New tag, created when applied' : 'Click to create and add this new tag'}
            onClick={() => onToggleNew(name)}
          >
            <span className="insp-tag-plus" aria-hidden="true">{on ? '✓' : '+'}</span>
            <span>{name}</span>
            <span className="sr-only"> (new tag)</span>
          </button>
        );
      })}
    </div>
  );
}

/** Displays a folder/category creation with a clean "New" badge instead of literal "(new)". */
function FieldValue({ change, createNames, fallback }: {
  change: DocumentChange;
  createNames: string[];
  fallback: string;
}) {
  const isNewCatalog =
    (change.op === 'setFolder' && !change.folderId && !!createNames[0]) ||
    (change.op === 'setCategory' && !change.categoryId && !!createNames[0]);
  if (isNewCatalog) {
    return (
      <span className="insp-new-val">
        <span>{createNames[0]}</span>
        <span className="insp-new-pill">New</span>
      </span>
    );
  }
  return <span>{fallback}</span>;
}

/** The value a field would set, for display. */
function describe(c: DocumentChange, cat: Catalog, createNames: string[] = []): string {
  switch (c.op) {
    case 'setTitle': return c.title;
    case 'setFolder': return c.folderId ? folderPath(cat, c.folderId) : createNames[0] ? createNames[0] : 'Unfiled';
    case 'setCategory': return c.categoryId ? (cat.categories.get(c.categoryId)?.name ?? 'Unknown category') : createNames[0] ? createNames[0] : 'Uncategorized';
    case 'setDate': return formatDocDate(c.date, 'long');
    case 'addTags': {
      const parts = [
        ...c.tagIds.map((id) => cat.tags.get(id)?.name ?? '…'),
        ...createNames,
      ];
      return parts.join(', ') || 'No tags';
    }
    case 'addPeople': return c.people.map((p) => personLabel(cat, p)).join(', ') || 'Nobody';
    default: return '';
  }
}

/** The current value a field would replace; null when the field only adds or is empty now. */
function replaced(c: DocumentChange, doc: DocumentRecord, cat: Catalog): string | null {
  switch (c.op) {
    case 'setTitle': return doc.title;
    case 'setFolder': return doc.folderId ? folderPath(cat, doc.folderId) : null;
    case 'setCategory': return doc.categoryId ? (cat.categories.get(doc.categoryId)?.name ?? null) : null;
    case 'setDate': return doc.date ? formatDocDate(doc.date, 'long') : null;
    default: return null;
  }
}

/** "Change": a picker for catalog fields, an inline input for title and date. */
function FieldEditor({ label, change, catalog, onChange, onInline }: {
  label: string;
  change: DocumentChange;
  catalog: Catalog;
  onChange: (c: DocumentChange) => void;
  onInline: () => void;
}) {
  const trigger = (
    <button type="button" className="insp-prop-edit" aria-label={`Change ${label}`}>
      Change
    </button>
  );
  switch (change.op) {
    case 'setFolder':
      return (
        <OptionMenu label="Folders" searchable options={folderOptions(catalog)} value={change.folderId ? [change.folderId] : []}
          onChange={([id]) => onChange({ op: 'setFolder', folderId: id })}>
          {trigger}
        </OptionMenu>
      );
    case 'setCategory':
      return (
        <OptionMenu label="Categories" searchable options={categoryOptions(catalog)} value={change.categoryId ? [change.categoryId] : []}
          onChange={([id]) => onChange({ op: 'setCategory', categoryId: id })}>
          {trigger}
        </OptionMenu>
      );
    case 'addTags':
      return (
        <OptionMenu label="Tags" searchable multiple options={tagOptions(catalog)} value={change.tagIds}
          onChange={(ids) => onChange({ op: 'addTags', tagIds: ids })}>
          {trigger}
        </OptionMenu>
      );
    case 'addPeople': {
      const role = change.people[0]?.role ?? null;
      return (
        <OptionMenu label="People" searchable options={personOptions(catalog)} value={change.people.map((p) => p.personId)}
          onChange={([id]) => onChange({ op: 'addPeople', people: [{ personId: id, role }] })}>
          {trigger}
        </OptionMenu>
      );
    }
    case 'setTitle':
    case 'setDate':
      return (
        <button type="button" className="insp-prop-edit" aria-label={`Change ${label}`} onClick={onInline}>
          Change
        </button>
      );
    default:
      return null;
  }
}

/** Title or date input under its row. Enter or leaving keeps the value, Escape drops it. */
function InlineEdit({ change, onDone }: { change: DocumentChange; onDone: (c: DocumentChange | null) => void }) {
  const done = useRef(false);
  const finish = (c: DocumentChange | null) => {
    if (done.current) return;
    done.current = true;
    onDone(c);
  };
  const read = (value: string): DocumentChange | null => {
    const v = value.trim();
    if (change.op === 'setTitle') return v ? { op: 'setTitle', title: v } : null;
    return { op: 'setDate', date: v ? { value: v, precision: 'day', source: 'user' } : null };
  };
  return (
    <input
      className="insp-prop-input"
      type={change.op === 'setDate' ? 'date' : 'text'}
      autoFocus
      defaultValue={change.op === 'setTitle' ? change.title : change.op === 'setDate' ? (change.date?.value ?? '') : ''}
      aria-label={change.op === 'setTitle' ? 'New title' : 'Document date'}
      onBlur={(e) => finish(read(e.currentTarget.value))}
      onKeyDown={(e) => {
        if (e.key === 'Enter') finish(read(e.currentTarget.value));
        if (e.key === 'Escape') {
          e.stopPropagation();
          finish(null);
        }
      }}
    />
  );
}
