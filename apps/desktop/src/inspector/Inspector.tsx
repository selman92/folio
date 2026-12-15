import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { useApp } from '../app/state';
import {
  isFolioError, mutationId, useCatalog, useClient, useDocument, useSettings, useSuggestion,
  type DocumentChange, type DocumentFlag, type DocumentRecord, type PersonLink,
} from '../client';
import { exportDocuments, focusList, trashOrRestore } from '../library/actions';
import { PurgeButton } from '../library/BatchBar';
import { Avatar, Button, CategoryPill, Chip, Icon, IconButton, OptionMenu, formatBytes, formatDocDate } from '../ui';
import { categoryOptions, folderOptions, folderPath, personOptions, tagOptions } from './names';
import { NotesSection } from './NotesSection';
import { Review } from './Review';
import { clearSuggestJob, isSuggestActive, startSuggestion, useSuggestProgress } from './suggestProgress';
import { SuggestSpinner, SuggestStatus, suggestButtonLabel } from './SuggestStatus';
import { useUpdateDocument } from './useUpdateDocument';
import './inspector.css';
import { MailSourceLine } from '../settings/MailSection';
import { TelegramSourceLine } from '../settings/TelegramSection';

const NONE = '__none';

/** Metadata for the selected document; an Inbox item with a suggestion shows the review panel instead. */
export function Inspector() {
  const selectedId = useApp((s) => s.selectedId);
  const selected = useApp((s) => s.selection.length);
  const { data: doc } = useDocument(selectedId);
  const inbox = doc?.reviewState === 'inbox';
  const suggestion = useSuggestion(inbox ? doc.id : null);
  if (selected > 1) return <MultiSelected count={selected} />;
  if (!doc) return null;
  if (inbox && suggestion.isPending) return <div className="insp"><InspectorHead doc={doc} /></div>;
  if (inbox && suggestion.data) return <Review key={suggestion.data.id} doc={doc} suggestion={suggestion.data} head={<InspectorHead doc={doc} />} />;
  return <DocumentInspector doc={doc} />;
}

/** A multi-selection: the batch bar acts on it, so the inspector only says how many. */
function MultiSelected({ count }: { count: number }) {
  const toggleInspector = useApp((s) => s.toggleInspector);
  return (
    <div className="insp">
      <div className="insp-head">
        <h2 className="insp-title grow">{count} documents selected</h2>
        <IconButton icon="close" label="Hide inspector" onClick={toggleInspector} />
      </div>
    </div>
  );
}

function InspectorHead({ doc, editable }: { doc: DocumentRecord; editable?: (title: string) => void }) {
  const toggleInspector = useApp((s) => s.toggleInspector);
  return (
    <div className="insp-head">
      <div className="grow">
        {editable ? (
          <TitleField key={`${doc.id}:${doc.version}`} title={doc.title} onSave={editable} />
        ) : (
          <h2 className="insp-title">{doc.title}</h2>
        )}
        <div className="insp-sub mono">
          {doc.originalFilename}
          {!editable && ` · ${formatBytes(doc.sizeBytes)}`}
        </div>
      </div>
      <IconButton icon="close" label="Hide inspector" onClick={toggleInspector} />
    </div>
  );
}

function DocumentInspector({ doc }: { doc: DocumentRecord }) {
  const client = useClient();
  const qc = useQueryClient();
  const catalog = useCatalog();
  const update = useUpdateDocument();
  const ai = useSettings().data?.ai;
  const aiOff = ai?.provider === 'off';
  const suggestJob = useSuggestProgress((s) => s.jobs[doc.id]);
  const suggesting = isSuggestActive(suggestJob);
  const save = (changes: DocumentChange[], message: string) => void update(doc, changes, message);
  const fail = (e: unknown) => useApp.getState().showToast(isFolioError(e) ? `Could not save: ${e.message}` : 'Could not save the change');

  const prevDocRef = useRef<{ id: string; version: number } | null>(null);
  useEffect(() => {
    const prev = prevDocRef.current;
    prevDocRef.current = { id: doc.id, version: doc.version };
    if (prev && prev.id === doc.id && prev.version !== doc.version) {
      const cur = useSuggestProgress.getState().jobs[doc.id];
      if (cur && !isSuggestActive(cur)) clearSuggestJob(doc.id);
    }
  }, [doc.id, doc.version]);

  const requestAi = () => void startSuggestion(client, qc, doc.id);

  const folder = doc.folderId ? folderPath(catalog, doc.folderId) : null;
  const category = doc.categoryId ? catalog.categories.get(doc.categoryId) : undefined;

  const setFolder = (folderId: string | null, name: string) =>
    folderId !== doc.folderId && save([{ op: 'setFolder', folderId }], folderId ? `Moved to ${name}` : 'Moved to Unfiled');
  const setCategory = (categoryId: string | null, name: string) =>
    categoryId !== doc.categoryId && save([{ op: 'setCategory', categoryId }], categoryId ? `Category set to ${name}` : 'Category cleared');
  const addTag = (id: string, name: string) => save([{ op: 'addTags', tagIds: [id] }], `Added tag “${name}”`);

  const trash = async () => {
    try {
      const receipt = await client.trashDocuments({ documentIds: [doc.id], mutationId: mutationId() });
      useApp.getState().showToast(`Moved “${doc.title}” to Trash`, receipt.undoId ?? undefined);
      useApp.getState().open(null);
      focusList();
    } catch (e) {
      fail(e);
    }
  };

  return (
    <div className="insp">
      <InspectorHead doc={doc} editable={(title) => save([{ op: 'setTitle', title }], `Renamed to “${title}”`)} />

      {doc.reviewState === 'inbox' && (
        <div className="insp-inbox">
          <span className="grow">No suggested filing</span>
          {aiOff ? (
            <button type="button" className="insp-ai-link" onClick={() => useApp.getState().openSettings('ai')}>
              Turn on an AI agent in Settings
            </button>
          ) : (
            <>
              <Button
                icon={suggesting ? undefined : 'spark'}
                className={suggesting ? 'insp-ai-btn is-running' : 'insp-ai-btn'}
                disabled={suggesting}
                aria-busy={suggesting || undefined}
                onClick={requestAi}
              >
                {suggesting && <SuggestSpinner />}
                {suggestButtonLabel(suggestJob, 'Suggest with AI')}
              </Button>
              <SuggestStatus documentId={doc.id} job={suggestJob} ai={ai} />
            </>
          )}
          <Button
            variant="accent"
            icon="check"
            onClick={() => save([{ op: 'setReviewState', reviewState: 'reviewed' }], `Marked “${doc.title}” reviewed`)}
          >
            Mark reviewed
          </Button>
        </div>
      )}

      <section className="insp-group" aria-label="Filing">
        <h3 className="insp-label">Filing</h3>
        <div className="insp-grid">
          <span className="insp-k">Folder</span>
          <OptionMenu
            label="Folders"
            searchable
            placeholder="Find or create…"
            options={[{ id: NONE, label: 'Unfiled' }, ...folderOptions(catalog)]}
            value={[doc.folderId ?? NONE]}
            onChange={([id]) => setFolder(id === NONE ? null : id, catalog.folders.get(id)?.name ?? '')}
            onCreate={(name) => client.saveFolder({ name }).then((f) => setFolder(f.id, f.name), fail)}
          >
            <button type="button" className="insp-v insp-pick" aria-label={`Folder: ${folder ?? 'Unfiled'}`}>
              {folder ? <><Icon name="folder" size={13} /><span className="trunc">{folder}</span></> : <span className="subtle">Unfiled</span>}
            </button>
          </OptionMenu>

          <span className="insp-k">Category</span>
          <OptionMenu
            label="Categories"
            searchable
            placeholder="Find or create…"
            options={[{ id: NONE, label: 'Uncategorized' }, ...categoryOptions(catalog)]}
            value={[doc.categoryId ?? NONE]}
            onChange={([id]) => setCategory(id === NONE ? null : id, catalog.categories.get(id)?.name ?? '')}
            onCreate={(name) => client.saveCategory({ name }).then((c) => setCategory(c.id, c.name), fail)}
          >
            <button type="button" className="insp-v insp-pick" aria-label={`Category: ${category?.name ?? 'Uncategorized'}`}>
              {category ? <CategoryPill name={category.name} color={category.color} /> : <span className="subtle">Uncategorized</span>}
            </button>
          </OptionMenu>

          <label className="insp-k" htmlFor={`date-${doc.id}`}>Date</label>
          <DateField key={`${doc.id}:${doc.version}`} id={`date-${doc.id}`} doc={doc} save={save} />

          <span className="insp-k">Format</span>
          <span className="insp-v mono insp-small">{doc.format} · {formatBytes(doc.sizeBytes)}</span>
        </div>
      </section>

      <section className="insp-group" aria-label="People">
        <h3 className="insp-label">People</h3>
        <div className="insp-chips">
          {doc.people.length === 0 && <span className="subtle insp-small">No people linked</span>}
          {doc.people.map((link) => (
            <PersonPill
              key={`${link.personId}:${link.role}`}
              link={link}
              name={catalog.people.get(link.personId)?.name ?? 'Unknown person'}
              save={save}
            />
          ))}
          <OptionMenu
            label="People"
            searchable
            placeholder="Find or create…"
            options={personOptions(catalog).filter((p) => !doc.people.some((l) => l.personId === p.id))}
            value={[]}
            onChange={([id]) => save([{ op: 'addPeople', people: [{ personId: id, role: null }] }], `Linked ${catalog.people.get(id)?.name ?? 'person'}`)}
            onCreate={(name) =>
              client.savePerson({ name, aliases: [] }).then((p) => save([{ op: 'addPeople', people: [{ personId: p.id, role: null }] }], `Linked ${p.name}`), fail)
            }
          >
            <Chip variant="add">Add person</Chip>
          </OptionMenu>
        </div>
      </section>

      <section className="insp-group" aria-label="Tags">
        <h3 className="insp-label">Tags</h3>
        <div className="insp-chips">
          {doc.tagIds.map((id) => {
            const name = catalog.tags.get(id)?.name ?? '…';
            return (
              <Chip key={id} removeLabel={`Remove tag ${name}`} onRemove={() => save([{ op: 'removeTags', tagIds: [id] }], `Removed tag “${name}”`)}>
                {name}
              </Chip>
            );
          })}
          <OptionMenu
            label="Tags"
            searchable
            placeholder="Find or create…"
            options={tagOptions(catalog).filter((t) => !doc.tagIds.includes(t.id))}
            value={[]}
            onChange={([id]) => addTag(id, catalog.tags.get(id)?.name ?? '')}
            onCreate={(name) => {
              const existing = [...catalog.tags.values()].find((t) => t.name.toLowerCase() === name.toLowerCase());
              if (!existing) client.saveTag({ name }).then((t) => addTag(t.id, t.name), fail);
              else if (!doc.tagIds.includes(existing.id)) addTag(existing.id, existing.name);
            }}
          >
            <Chip variant="add">Add tag</Chip>
          </OptionMenu>
        </div>
      </section>

      {/* Keyed: a draft or open editor belongs to one document. */}
      <NotesSection key={doc.id} documentId={doc.id} noteCount={doc.noteCount} readOnly={doc.trashedAt !== null} />

      <section className="insp-group insp-storage" aria-label="File">
        <h3 className="insp-label">File</h3>
        <p className="insp-integrity">
          <Icon name="shield" size={14} />
          <span>{integrity(doc.flags, doc.pageCount)}</span>
        </p>
        <MailSourceLine documentId={doc.id} />
        <TelegramSourceLine documentId={doc.id} />
        {doc.hasSourceScan && (
          <button
            type="button"
            className="insp-ai-link"
            onClick={() => void client.openSourceScan(doc.id).catch(fail)}
          >
            View original
          </button>
        )}
        {doc.trashedAt === null ? (
          <div className="insp-actions">
            <Button icon="download" className="grow" onClick={() => void exportDocuments(client, [doc.id])}>Export</Button>
            <Button icon="trash" aria-label="Move to Trash" title="Move to Trash" onClick={() => void trash()} />
          </div>
        ) : (
          <div className="insp-actions">
            <Button icon="check" className="grow" onClick={() => void trashOrRestore(client, [doc.id], true)}>Restore</Button>
            <PurgeButton ids={[doc.id]} />
          </div>
        )}
      </section>
    </div>
  );
}

function integrity(flags: DocumentFlag[], pageCount: number): string {
  const text = flags.includes('needsPassword') ? 'Locked, not searchable'
    : flags.includes('indexing') ? 'Still indexing'
    : flags.includes('poorScan') ? 'Partly searchable'
    : flags.includes('ocrUnavailable') ? 'Not searchable: OCR unavailable'
    : pageCount === 0 ? 'No text'
    : 'Searchable';
  return flags.includes('originalMissing') ? `Original missing · ${text}` : text;
}

/** The display title as an editable heading. Enter or leaving saves, Escape reverts. */
function TitleField({ title, onSave }: { title: string; onSave: (title: string) => void }) {
  const cancelled = useRef(false);
  return (
    <textarea
      className="insp-title insp-title-input"
      rows={1}
      defaultValue={title}
      aria-label="Title"
      spellCheck={false}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          e.currentTarget.blur();
        } else if (e.key === 'Escape') {
          e.stopPropagation();
          cancelled.current = true;
          e.currentTarget.value = title;
          e.currentTarget.blur();
        }
      }}
      onBlur={(e) => {
        if (cancelled.current) return void (cancelled.current = false);
        const next = e.currentTarget.value.replace(/\s+/g, ' ').trim();
        if (!next) e.currentTarget.value = title;
        else if (next !== title) onSave(next);
      }}
    />
  );
}

// ponytail: always a full day; month/year precision shows as the 1st until the date model gets its own control.
/** The date as text ("Dec 12, 2026" / "Add date"); a click opens the native picker, or shows the field where there is none. */
function DateField({ id, doc, save }: { id: string; doc: DocumentRecord; save: (c: DocumentChange[], m: string) => void }) {
  const current = doc.date?.value ?? '';
  const input = useRef<HTMLInputElement>(null);
  const [typing, setTyping] = useState(false);
  useEffect(() => {
    if (typing) input.current?.focus();
  }, [typing]);
  const commit = (value: string) => {
    if (value === current) return;
    save([{ op: 'setDate', date: value ? { value, precision: 'day', source: 'user' } : null }], value ? `Dated ${value}` : 'Date removed');
  };
  const open = () => {
    try {
      input.current!.showPicker();
    } catch {
      setTyping(true); // no showPicker (older webview) or it refused: type the date instead
    }
  };
  const shown = doc.date ? formatDocDate(doc.date, 'long') : null;
  return (
    <span className="insp-date-field">
      {!typing && (
        <button type="button" id={id} className="insp-v insp-pick" aria-label={`Date: ${shown ?? 'none'}`} onClick={open}>
          {shown ?? <span className="subtle">Add date</span>}
        </button>
      )}
      <input
        ref={input}
        id={typing ? id : undefined}
        type="date"
        className={typing ? 'insp-v insp-date mono' : 'insp-date-native'}
        tabIndex={typing ? undefined : -1}
        aria-hidden={typing ? undefined : true}
        aria-label="Date"
        defaultValue={current}
        onChange={(e) => !typing && commit(e.currentTarget.value)}
        onBlur={(e) => {
          if (!typing) return;
          setTyping(false);
          commit(e.currentTarget.value);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter') e.currentTarget.blur();
          if (e.key === 'Escape') {
            e.stopPropagation();
            e.currentTarget.value = current;
            e.currentTarget.blur();
          }
        }}
      />
    </span>
  );
}

function PersonPill({ link, name, save }: { link: PersonLink; name: string; save: (c: DocumentChange[], m: string) => void }) {
  const [editing, setEditing] = useState(false);
  const cancelled = useRef(false);
  const commit = (value: string) => {
    setEditing(false);
    if (cancelled.current) return void (cancelled.current = false);
    const role = value.trim() || null;
    if (role === link.role) return;
    save(
      [{ op: 'removePeople', people: [link] }, { op: 'addPeople', people: [{ personId: link.personId, role }] }],
      role ? `${name} is now ${role}` : `Removed ${name}'s role`,
    );
  };
  return (
    <span className="insp-person">
      <Avatar name={name} seed={link.personId} size={18} />
      <span className="trunc">{name}</span>
      {editing ? (
        <input
          className="insp-role-input"
          autoFocus
          defaultValue={link.role ?? ''}
          placeholder="Role"
          aria-label={`Role of ${name}`}
          onBlur={(e) => commit(e.currentTarget.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') e.currentTarget.blur();
            if (e.key === 'Escape') {
              e.stopPropagation();
              cancelled.current = true;
              e.currentTarget.blur();
            }
          }}
        />
      ) : (
        <button
          type="button"
          className={`insp-role${link.role ? '' : ' empty'}`}
          aria-label={link.role ? `Change role of ${name}, now ${link.role}` : `Add a role for ${name}`}
          onClick={() => setEditing(true)}
        >
          {link.role ?? 'Add role'}
        </button>
      )}
      <button
        type="button"
        className="insp-person-remove"
        aria-label={`Unlink ${name}${link.role ? ` (${link.role})` : ''}`}
        title="Unlink"
        onClick={() => save([{ op: 'removePeople', people: [link] }], `Unlinked ${name}`)}
      >
        <Icon name="close" size={11} />
      </button>
    </span>
  );
}
