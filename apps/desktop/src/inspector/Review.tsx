import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useApp } from '../app/state';
import {
  emptyFilters, isFolioError, queryKeys, useCatalog, useClient, useSettings,
  type DocumentChange, type DocumentRecord, type FieldKey, type Suggestion,
} from '../client';
import { useReader } from '../reader/readerState';
import { Button, Checkbox, Icon, OptionMenu, formatDocDate } from '../ui';
import { categoryOptions, folderOptions, folderPath, personLabel, personOptions, tagOptions, type Catalog } from './names';
import { advanceReview, initialChecks, reviewRequest, type ReviewMode } from './reviewFlow';

const LABEL: Record<FieldKey, string> = {
  title: 'Rename to', date: 'Date', folder: 'Folder', category: 'Category', tags: 'Tags', people: 'Person',
};

function providerBadge(provider?: string): string {
  if (!provider || provider === 'rules') return 'Basic rules (not AI)';
  if (provider === 'cli:claude') return 'Claude Code';
  if (provider === 'cli:codex') return 'Codex';
  if (provider.startsWith('cli:')) return 'AI agent';
  return provider;
}

/** "Suggested filing": evidence, one checkbox per proposed field, apply / keep / skip. */
export function Review({ doc, suggestion, head }: { doc: DocumentRecord; suggestion: Suggestion; head: ReactNode }) {
  const client = useClient();
  const qc = useQueryClient();
  const catalog = useCatalog();
  const ai = useSettings().data?.ai;
  const sort = useApp((s) => s.sort);
  const setEvidence = useReader((s) => s.setEvidence);
  const [checked, setChecked] = useState(() => initialChecks(suggestion));
  const [edits, setEdits] = useState<Partial<Record<FieldKey, DocumentChange>>>({});
  const [editing, setEditing] = useState<FieldKey | null>(null);
  const [busy, setBusy] = useState(false);
  const [reanalyzing, setReanalyzing] = useState(false);
  const [notice, setNotice] = useState('');
  const fromRules = !suggestion.provider || suggestion.provider === 'rules';

  useEffect(() => {
    setEvidence({ documentId: doc.id, items: suggestion.evidence });
    return () => setEvidence(null);
  }, [doc.id, suggestion, setEvidence]);

  const toggle = (key: FieldKey, on = !checked.has(key)) =>
    setChecked((c) => {
      const next = new Set(c);
      if (on) next.add(key);
      else next.delete(key);
      return next;
    });
  const edit = (key: FieldKey, change: DocumentChange) => {
    setEdits((e) => ({ ...e, [key]: change }));
    toggle(key, true);
  };

  const decide = async (mode: ReviewMode) => {
    setBusy(true);
    setNotice('');
    try {
      // Inbox order before the decision, to find the next item.
      const list = { scope: { kind: 'inbox' }, filters: emptyFilters(), sort, limit: 200 } as const;
      const inbox = await qc.ensureQueryData({ queryKey: queryKeys.documents(list), queryFn: () => client.listDocuments(list) });
      const ids = inbox.items.map((d) => d.id);
      const res = await client.reviewSuggestion(reviewRequest(suggestion, doc.version, mode, checked, edits));
      if (res.status === 'conflict') {
        qc.setQueryData(queryKeys.document(doc.id), res.current);
        const fresh = await qc.fetchQuery({ queryKey: queryKeys.suggestion(doc.id), queryFn: () => client.getSuggestion(doc.id), staleTime: 0 });
        if (fresh) setChecked(initialChecks(fresh));
        setEdits({});
        setNotice('This document changed elsewhere. The suggestion was reloaded: check it and decide again.');
        return;
      }
      qc.setQueryData(queryKeys.document(doc.id), res.document);
      const title = res.document.title;
      const message = mode === 'apply' ? `Filed "${title}" from Inbox` : mode === 'keep' ? `Kept "${title}" as-is` : `Skipped "${title}" for now`;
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
  const toggleAll = () => setChecked(allSelected ? new Set() : new Set(selectableKeys));

  return (
    <div className="insp">
      {head}

      <div className="insp-review">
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
          ai?.provider === 'cli' ? (
            <Button
              icon="spark"
              disabled={reanalyzing}
              onClick={() => {
                setReanalyzing(true);
                void client.requestSuggestion(doc.id).finally(() => setReanalyzing(false));
              }}
            >
              {reanalyzing ? 'Analyzing with AI…' : 'Re-analyze with AI'}
            </Button>
          ) : (
            <button type="button" className="insp-ai-link" onClick={() => useApp.getState().openSettings('ai')}>
              Generated by basic rules, not AI. Turn on Claude Code or Codex in Settings →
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
                    <span>{next}</span>
                  </span>
                ) : (
                  <span className="insp-prop-v">{next}</span>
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
        <Button variant="accent" icon="check" disabled={busy || checked.size === 0} onClick={() => void decide('apply')}>
          Apply selected
        </Button>
        <Button disabled={busy} onClick={() => void decide('keep')}>Keep in library as-is</Button>
        <button type="button" className="insp-skip" disabled={busy} onClick={() => void decide('skip')}>Skip for now</button>
      </div>
      <p className="insp-notice" role="status">{notice}</p>
    </div>
  );
}

/** The value a field would set, for display. */
function describe(c: DocumentChange, cat: Catalog, createNames: string[] = []): string {
  switch (c.op) {
    case 'setTitle': return c.title;
    case 'setFolder': return c.folderId ? folderPath(cat, c.folderId) : createNames[0] ? `${createNames[0]} (new)` : 'Unfiled';
    case 'setCategory': return c.categoryId ? (cat.categories.get(c.categoryId)?.name ?? 'Unknown category') : createNames[0] ? `${createNames[0]} (new)` : 'None';
    case 'setDate': return formatDocDate(c.date, 'long');
    case 'addTags': {
      const parts = [
        ...c.tagIds.map((id) => cat.tags.get(id)?.name ?? '…'),
        ...createNames.map((n) => `${n} (new)`),
      ];
      return parts.join(' · ') || 'No tags';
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
