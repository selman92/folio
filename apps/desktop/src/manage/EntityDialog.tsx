import { useEffect, useId, useRef, useState, type FormEvent, type RefObject } from 'react';
import { useApp, type ManageTarget } from '../app/state';
import {
  isFolioError, mutationId, useCatalog, useClient, useSidebar,
  type CatalogKind, type Category, type ChangeReceipt, type DocumentClient, type Filters, type Folder, type Person,
  type SavedView, type Scope, type SidebarSummary,
} from '../client';
import { filterChips } from '../library/filters';
import { Button, CategoryPill, Checkbox, Chip, Dialog, Icon, OptionMenu, type MenuOption } from '../ui';

const NOUN: Record<CatalogKind, string> = { folder: 'folder', category: 'category', tag: 'tag', person: 'person', savedView: 'saved view' };
type Facet = Exclude<CatalogKind, 'savedView'>;
const FILTER_KEY = { folder: 'folderIds', category: 'categoryIds', tag: 'tagIds', person: 'personIds' } as const;
const EXCLUDE_FILTER_KEY = {
  folder: 'excludeFolderIds',
  category: 'excludeCategoryIds',
  tag: 'excludeTagIds',
  person: 'excludePersonIds',
} as const;
const LOOKUP = { folder: 'folders', category: 'categories', tag: 'tags', person: 'people' } as const;
const FACETS: Facet[] = ['folder', 'category', 'tag', 'person'];

/** Any catalog entity; fields that a kind lacks are undefined. */
type Entity = { id: string; name: string } & Partial<Folder & Category & Person & SavedView>;

const listOf = (d: SidebarSummary, kind: CatalogKind): Entity[] =>
  ({ folder: d.folders, category: d.categories, tag: d.tags, person: d.people, savedView: d.savedViews })[kind];

/** folio-core `name_key`: names compare ignoring case and spacing. */
export const nameKey = (s: string) => s.trim().split(/\s+/).join(' ').toLowerCase();
const docs = (n: number) => `${n} document${n === 1 ? '' : 's'}`;
const errorText = (e: unknown) => (isFolioError(e) ? e.message : 'Something went wrong. Nothing was changed.');

/** "Home / Apartment". */
export function folderPath(id: string | null, folders: Folder[]): string {
  const names: string[] = [];
  for (let f = folders.find((x) => x.id === id); f && names.length <= folders.length; f = folders.find((x) => x.id === f!.parentId)) names.unshift(f.name);
  return names.join(' / ');
}

function within(id: string, ancestor: string, folders: Folder[]): boolean {
  for (let f = folders.find((x) => x.id === id), n = 0; f && n <= folders.length; f = folders.find((x) => x.id === f!.parentId), n++) {
    if (f.id === ancestor) return true;
  }
  return false;
}

/**
 * A person's name, plus the note (or aliases, or document count) when someone else shares it.
 * ponytail: two same-name people with no note, aliases or differing count still read alike; the edit view asks for a note.
 */
export function personLabel(p: Person, people: Person[]): string {
  if (!people.some((q) => q.id !== p.id && nameKey(q.name) === nameKey(p.name))) return p.name;
  return `${p.name} (${p.note || (p.aliases.length ? `also ${p.aliases.join(', ')}` : docs(p.documentCount))})`;
}

interface Draft { name: string; parentId: string | null; color: string | null; note: string; aliases: string[]; filters: Filters | null }

const draftOf = (e: Entity): Draft => ({
  name: e.name, parentId: e.parentId ?? null, color: e.color ?? null, note: e.note ?? '', aliases: e.aliases ?? [], filters: e.filters ?? null,
});

/** Every save sends the whole entity: the core resets an omitted parent, colour or note. */
function save(client: DocumentClient, kind: CatalogKind, id: string, d: Draft, name: string): Promise<Entity> {
  switch (kind) {
    case 'folder': return client.saveFolder({ id, name, parentId: d.parentId ?? undefined });
    case 'category': return client.saveCategory({ id, name, color: d.color ?? undefined });
    case 'tag': return client.saveTag({ id, name });
    case 'person': return client.savePerson({ id, name, note: d.note.trim() || undefined, aliases: d.aliases });
    case 'savedView': return client.saveSavedView({ id, name, filters: d.filters! });
  }
}

/** Nothing in app state may point at a removed entity: move the scope, retarget or drop filter chips. */
function afterRemoval(kind: CatalogKind, id: string, into: string | null, parentId: string | null) {
  const s = useApp.getState();
  if ('id' in s.scope && s.scope.kind === kind && s.scope.id === id) {
    const next = into ?? (kind === 'folder' ? parentId : null);
    s.setScope(next ? ({ kind, id: next } as Scope) : { kind: 'library' });
    return;
  }
  if (kind === 'savedView') return;
  const key = FILTER_KEY[kind];
  const exKey = EXCLUDE_FILTER_KEY[kind];
  const hasPos = s.filters[key].includes(id);
  const hasEx = s.filters[exKey].includes(id);
  if (!hasPos && !hasEx) return;
  const rewrite = (list: string[]) => [...new Set(list.flatMap((x) => (x !== id ? [x] : into ? [into] : [])))];
  s.setFilters({
    ...s.filters,
    ...(hasPos ? { [key]: rewrite(s.filters[key]) } : {}),
    ...(hasEx ? { [exKey]: rewrite(s.filters[exKey]) } : {}),
  });
}

/** Rename, edit, merge and delete for the entity `state.manage` names. */
export function EntityDialog({ target }: { target: ManageTarget }) {
  const { data } = useSidebar();
  const setManage = useApp((s) => s.setManage);
  if (!data) return null;
  const entity = listOf(data, target.kind).find((x) => x.id === target.id);
  if (!entity) {
    const close = () => setManage(null);
    return (
      <Dialog title={`This ${NOUN[target.kind]} no longer exists`} onClose={close} footer={<Button onClick={close}>Close</Button>}>
        <p>It was merged or deleted. No document was deleted with it.</p>
      </Dialog>
    );
  }
  return <Manage kind={target.kind} entity={entity} data={data} initialStep={target.step} />;
}

type Step = { action: 'edit' } | { action: 'merge'; into: string } | { action: 'delete' };
type Note = { ok?: string; error?: string; mergeInto?: string } | null;
/** A dry run for one step (`key` = merge target, or '' for delete). */
type Preview = { key: string; receipt?: ChangeReceipt; error?: string };

function Manage({ kind, entity, data, initialStep }: { kind: CatalogKind; entity: Entity; data: SidebarSummary; initialStep?: 'edit' | 'merge' | 'delete' }) {
  const client = useClient();
  const catalog = useCatalog();
  const close = () => useApp.getState().setManage(null);
  const formId = useId();
  const [step, setStep] = useState<Step>(() =>
    initialStep === 'delete' ? { action: 'delete' } : initialStep === 'merge' ? { action: 'merge', into: '' } : { action: 'edit' },
  );
  const [draft, setDraft] = useState(() => draftOf(entity));
  const [note, setNote] = useState<Note>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [busy, setBusy] = useState(false);
  const [alias, setAlias] = useState('');
  const stepStart = useRef<HTMLElement>(null);
  const firstStep = useRef(true);
  const noun = NOUN[kind];
  const list = listOf(data, kind);
  const nameOf = (id: string) => list.find((x) => x.id === id)?.name ?? '';

  // Keyboard and screen-reader users follow the step; the Dialog only focuses on open.
  useEffect(() => {
    if (firstStep.current) {
      firstStep.current = false;
      if (initialStep === 'delete') void dryRun(null);
    } else {
      stepStart.current?.focus();
    }
  }, [step.action]);

  const edit = (patch: Partial<Draft>) => {
    setDraft((d) => ({ ...d, ...patch }));
    setNote(null);
  };

  const dryRun = async (into: string | null) => {
    const key = into ?? '';
    setPreview({ key });
    try {
      const receipt = await client.deleteEntity({ kind, id: entity.id, replaceWith: into ?? undefined, dryRun: true, mutationId: mutationId() });
      setPreview((p) => (p?.key === key ? { key, receipt } : p));
    } catch (e) {
      setPreview((p) => (p?.key === key ? { key, error: errorText(e) } : p));
    }
  };

  const startMerge = (into = '') => {
    setNote(null);
    setStep({ action: 'merge', into });
    if (into) void dryRun(into);
    else setPreview(null);
  };
  const startDelete = () => {
    setNote(null);
    setStep({ action: 'delete' });
    void dryRun(null);
  };
  const back = () => {
    setPreview(null);
    setNote(null);
    setStep({ action: 'edit' });
  };

  const into = step.action === 'merge' ? step.into : null;
  const ready = !!preview?.receipt && preview.key === (into ?? '') && step.action !== 'edit';

  const confirm = async () => {
    const expected = preview?.receipt?.documentIds.length;
    setBusy(true);
    try {
      const r = await client.deleteEntity({ kind, id: entity.id, replaceWith: into ?? undefined, dryRun: false, mutationId: mutationId() });
      afterRemoval(kind, entity.id, into, entity.parentId ?? null);
      const n = r.documentIds.length;
      let message = into
        ? `Merged “${entity.name}” into “${nameOf(into)}”. ${docs(n)} changed.`
        : `Deleted ${noun} “${entity.name}”.${kind === 'savedView' ? '' : ` ${docs(n)} changed.`}`;
      if (expected !== undefined && n !== expected) message += ` The preview counted ${expected}: the library changed in between.`;
      const s = useApp.getState();
      s.showToast(message, r.undoId ?? undefined);
      s.setManage(null);
    } catch (e) {
      setBusy(false);
      setNote({ error: errorText(e) });
    }
  };

  // ---- Edit ----------------------------------------------------------------
  const missing = draft.filters
    ? FACETS.flatMap((k) => draft.filters![FILTER_KEY[k]].filter((id) => !catalog[LOOKUP[k]].has(id)).map(() => k))
    : [];
  const dirty = JSON.stringify(draft) !== JSON.stringify(draftOf(entity));

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const name = draft.name.trim().split(/\s+/).join(' ');
    if (!name) return setNote({ error: 'Enter a name.' });
    const twin = (kind === 'tag' || kind === 'category') && list.find((x) => x.id !== entity.id && nameKey(x.name) === nameKey(name));
    if (twin) return setNote({ error: `A ${noun} named “${twin.name}” already exists.`, mergeInto: twin.id });
    const sibling = kind === 'folder' && data.folders.find((f) => f.id !== entity.id && f.parentId === draft.parentId && nameKey(f.name) === nameKey(name));
    if (sibling) {
      return setNote({ error: `A folder named “${sibling.name}” is already ${draft.parentId ? `in “${folderPath(draft.parentId, data.folders)}”` : 'at the top level'}.` });
    }
    setBusy(true);
    try {
      const saved = await save(client, kind, entity.id, draft, name);
      setDraft(draftOf(saved));
      setNote({ ok: saved.name !== entity.name ? `Renamed to “${saved.name}”.` : 'Saved.' });
    } catch (err) {
      setNote({ error: errorText(err) });
    } finally {
      setBusy(false);
    }
  };

  const addAlias = () => {
    const a = alias.trim().split(/\s+/).join(' ');
    if (a && ![draft.name, ...draft.aliases].some((x) => nameKey(x) === nameKey(a))) edit({ aliases: [...draft.aliases, a] });
    setAlias('');
  };

  const twins = kind === 'person' ? data.people.filter((p) => p.id !== entity.id && nameKey(p.name) === nameKey(entity.name)) : [];
  const parentOptions = data.folders.filter((f) => !within(f.id, entity.id, data.folders));
  const meta = [
    kind !== 'savedView' && docs(entity.documentCount ?? 0),
    kind === 'folder' && (entity.parentId ? `in ${folderPath(entity.parentId, data.folders)}` : 'top level'),
    kind === 'person' && entity.aliases?.length && `also known as ${entity.aliases.join(', ')}`,
  ].filter(Boolean).join(' · ');

  const editBody = (
    <form id={formId} className="mng-form" onSubmit={submit} noValidate>
      {meta && <p className="mng-meta">{meta}</p>}
      {kind === 'person' && (
        <p className="mng-callout">
          <Icon name="shield" size={15} />
          <span>A person is a reference in your catalog, not an account. Linking them to documents never invites them or gives anyone access.</span>
        </p>
      )}
      {kind === 'savedView' && entity.broken && <BrokenNote missing={missing} />}
      <label className="mng-field">
        <span>Name</span>
        <input
          ref={stepStart as RefObject<HTMLInputElement>}
          className="mng-input"
          value={draft.name}
          required
          aria-invalid={!!note?.error}
          onChange={(e) => edit({ name: e.target.value })}
        />
      </label>
      {kind === 'folder' && (
        <label className="mng-field">
          <span>Location</span>
          <select className="mng-input" value={draft.parentId ?? ''} onChange={(e) => edit({ parentId: e.target.value || null })}>
            <option value="">Top level</option>
            {parentOptions.map((f) => <option key={f.id} value={f.id}>{folderPath(f.id, data.folders)}</option>)}
          </select>
        </label>
      )}
      {kind === 'category' && (
        <label className="mng-field">
          <span>Colour</span>
          <span className="mng-inline">
            <input type="color" className="mng-color" value={draft.color ?? '#8f8d86'} onChange={(e) => edit({ color: e.target.value })} />
            <CategoryPill name={draft.name || entity.name} color={draft.color} />
          </span>
        </label>
      )}
      {kind === 'person' && (
        <>
          <label className="mng-field">
            <span>Note</span>
            <input
              className="mng-input"
              value={draft.note}
              placeholder="Tells people with the same name apart, e.g. “Ada’s aunt, Izmir”"
              onChange={(e) => edit({ note: e.target.value })}
            />
          </label>
          {twins.length > 0 && (
            <p className="mng-callout mng-warn" role="note">
              <Icon name="alert" size={15} />
              <span>
                Also named “{entity.name}”: {twins.map((t) => personLabel(t, data.people)).join('; ')}.
                {!draft.note.trim() && ' Add a note so you can tell them apart.'}
              </span>
            </p>
          )}
          <fieldset className="mng-field">
            <legend>Aliases</legend>
            {draft.aliases.length > 0 && (
              <div className="mng-chips">
                {draft.aliases.map((a) => (
                  <Chip key={a} removeLabel={`Remove alias ${a}`} onRemove={() => edit({ aliases: draft.aliases.filter((x) => x !== a) })}>{a}</Chip>
                ))}
              </div>
            )}
            <span className="mng-inline">
              <input
                className="mng-input"
                aria-label="New alias"
                placeholder="Another name on documents, e.g. A. Kaya"
                value={alias}
                onChange={(e) => setAlias(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key !== 'Enter') return;
                  e.preventDefault(); // adds the alias instead of saving the form
                  addAlias();
                }}
              />
              <Button onClick={addAlias} disabled={!alias.trim()}>Add alias</Button>
            </span>
          </fieldset>
        </>
      )}
      {kind === 'savedView' && draft.filters && (
        <FilterEditor filters={draft.filters} data={data} onChange={(filters) => edit({ filters })} />
      )}
      {kind === 'savedView' && missing.length > 0 && (
        <p className="mng-hint">Remove the missing {missing.length === 1 ? 'reference' : 'references'} to save, or delete the view.</p>
      )}
    </form>
  );

  // ---- Merge and delete ------------------------------------------------------
  const targets = list.filter((x) => x.id !== entity.id && !(kind === 'folder' && within(x.id, entity.id, data.folders)));
  const label = (x: Entity) => (kind === 'folder' ? folderPath(x.id, data.folders) : kind === 'person' ? personLabel(x as Person, data.people) : x.name);
  const views = kind === 'savedView' ? [] : data.savedViews.filter((v) => v.filters[FILTER_KEY[kind]].includes(entity.id));
  const viewNames = views.map((v) => `“${v.name}”`).join(', ');

  const consequence = (count: number): string => {
    const n = docs(count);
    const s = (one: string, many: string) => (count === 1 ? one : many);
    const a = `“${entity.name}”`;
    const subfolders = data.folders.some((f) => f.parentId === entity.id);
    if (into) {
      const b = `“${label(list.find((x) => x.id === into)!)}”`;
      return {
        folder: `${n} in ${a} ${s('moves', 'move')} to ${b}${subfolders ? ', and its subfolders move with them' : ''}. ${a} is then removed. No document is deleted.`,
        category: `${n} ${s('changes', 'change')} category from ${a} to ${b}. ${a} is then removed.`,
        tag: `${n} tagged ${a} ${s('is', 'are')} tagged ${b} instead. ${a} is then removed.`,
        person: `${n} linked to ${a} ${s('is', 'are')} linked to ${b} instead, with the same roles. ${a} and its aliases become aliases of ${b}.`,
        savedView: '',
      }[kind];
    }
    const parent = entity.parentId ? `“${folderPath(entity.parentId, data.folders)}”` : 'the top level';
    return {
      folder: `${n} in ${a}${subfolders ? ' and its subfolders' : ''} ${s('moves', 'move')} to ${parent}. No document is deleted.`,
      category: `${n} ${s('loses', 'lose')} the category ${a} and ${s('keeps', 'keep')} everything else.`,
      tag: `${a} is removed from ${n}, which ${s('keeps', 'keep')} everything else.`,
      person: `${n} ${s('is', 'are')} unlinked from ${a}. No document is deleted.`,
      savedView: 'Only the view is removed. No document changes.',
    }[kind];
  };

  const previewBox = step.action !== 'edit' && (into || step.action === 'delete') && (
    <div className="mng-preview">
      {preview?.error ? (
        <p className="mng-error" role="alert"><Icon name="alert" size={14} />{preview.error}</p>
      ) : (
        <div role="status">
          {!ready ? (
            <p className="subtle">Counting affected documents…</p>
          ) : (
            <>
              <p className="mng-big">
                <strong>{preview!.receipt!.documentIds.length}</strong>
                {preview!.receipt!.documentIds.length === 1 ? 'document changes' : 'documents change'}
              </p>
              <p>{consequence(preview!.receipt!.documentIds.length)}</p>
              {views.length > 0 && (
                <p>
                  {into
                    ? `Saved ${views.length === 1 ? 'view' : 'views'} ${viewNames} will use “${nameOf(into)}” instead.`
                    : `Saved ${views.length === 1 ? 'view' : 'views'} ${viewNames} will be marked broken and show nothing, never more.`}
                </p>
              )}
              <p className="subtle">You can undo this from the notice that follows.</p>
            </>
          )}
        </div>
      )}
    </div>
  );

  const stepBody =
    step.action === 'merge' ? (
      <>
        <h3 className="mng-step" tabIndex={-1} ref={stepStart as RefObject<HTMLHeadingElement>}>Merge “{entity.name}” into another {noun}</h3>
        <label className="mng-field">
          <span>Merge into</span>
          <select className="mng-input" value={step.into} onChange={(e) => startMerge(e.target.value)}>
            <option value="" disabled>Choose a {noun}…</option>
            {targets.map((x) => <option key={x.id} value={x.id}>{label(x)}</option>)}
          </select>
        </label>
        {previewBox}
      </>
    ) : step.action === 'delete' ? (
      <>
        <h3 className="mng-step" tabIndex={-1} ref={stepStart as RefObject<HTMLHeadingElement>}>Delete {noun} “{entity.name}”?</h3>
        {previewBox}
      </>
    ) : editBody;

  const footer =
    step.action === 'edit' ? (
      <>
        {kind !== 'savedView' && <Button onClick={() => startMerge()} disabled={!targets.length}>Merge into…</Button>}
        <Button className="mng-danger" onClick={startDelete}>Delete…</Button>
        <span className="mng-spacer" />
        <Button onClick={close}>Close</Button>
        <Button variant="primary" type="submit" form={formId} disabled={!dirty || busy || missing.length > 0}>Save</Button>
      </>
    ) : (
      <>
        <Button onClick={back} disabled={busy}>Back</Button>
        <span className="mng-spacer" />
        <Button className="mng-danger" onClick={() => void confirm()} disabled={!ready || busy}>
          {into ? `Merge into “${nameOf(into)}”` : `Delete ${noun}`}
        </Button>
      </>
    );

  return (
    <Dialog title={`${noun[0].toUpperCase()}${noun.slice(1)} “${entity.name}”`} onClose={close} footer={footer}>
      {stepBody}
      <div className="mng-note">
        {note?.ok && <p className="mng-ok" role="status"><Icon name="check" size={14} />{note.ok}</p>}
        {note?.error && (
          <div className="mng-error" role="alert">
            <Icon name="alert" size={14} />
            <span>{note.error}</span>
            {note.mergeInto && (
              <button type="button" className="mng-link" onClick={() => startMerge(note.mergeInto)}>
                Merge into “{nameOf(note.mergeInto)}” instead…
              </button>
            )}
          </div>
        )}
      </div>
    </Dialog>
  );
}

/** Says which references a broken view lost; the view shows nothing until they are removed. */
function BrokenNote({ missing }: { missing: Facet[] }) {
  const what = missing.length ? missing.map((k) => `a ${NOUN[k]}`).join(', ').replace(/, ([^,]*)$/, ' and $1') : 'something';
  return (
    <p className="mng-callout mng-warn" role="note">
      <Icon name="alert" size={15} />
      <span>
        This view is broken: {what} it uses no longer {missing.length > 1 ? 'exist' : 'exists'}. It shows no documents rather than more.
        {missing.length ? ' Remove the missing filter below and save, or delete the view.' : ' Save it again to check it, or delete it.'}
      </span>
    </p>
  );
}

const PREFIX = { f: 'folderIds', c: 'categoryIds', t: 'tagIds', p: 'personIds' } as const;

/** A saved view's query, in the library's filter model: removable chips, an add menu, a date range. */
function FilterEditor({ filters, data, onChange }: { filters: Filters; data: SidebarSummary; onChange: (f: Filters) => void }) {
  const catalog = useCatalog();
  const chips = filterChips(filters, catalog).filter((c) => c.key !== 'date');
  const options: MenuOption[] = [
    ...data.folders.map((f) => ({ id: `f:${f.id}`, label: folderPath(f.id, data.folders), icon: 'folder' as const, hint: 'Folder' })),
    ...data.categories.map((c) => ({ id: `c:${c.id}`, label: c.name, color: c.color ?? undefined, hint: 'Category' })),
    ...data.tags.map((t) => ({ id: `t:${t.id}`, label: t.name, icon: 'tag' as const, hint: 'Tag' })),
    ...data.people.map((p) => ({ id: `p:${p.id}`, label: personLabel(p, data.people), hint: 'Person' })),
  ];
  const entries = Object.entries(PREFIX) as [keyof typeof PREFIX, (typeof PREFIX)[keyof typeof PREFIX]][];
  const value = entries.flatMap(([p, k]) => filters[k].map((id) => `${p}:${id}`));
  const change = (ids: string[]) =>
    onChange({ ...filters, ...Object.fromEntries(entries.map(([p, k]) => [k, ids.filter((x) => x.startsWith(`${p}:`)).map((x) => x.slice(2))])) });

  return (
    <fieldset className="mng-field">
      <legend>Filters</legend>
      <div className="mng-chips">
        {chips.map((c) => (
          <Chip key={c.key} variant="filter" icon={c.icon} color={c.color} removeLabel={`Remove filter ${c.label}`} onRemove={() => onChange(c.without)}>
            {c.label}
          </Chip>
        ))}
        <OptionMenu label="Add filter" options={options} value={value} onChange={change} multiple searchable placeholder="Folder, category, tag, person…">
          <Chip variant="add" onClick={() => {}}>Add filter</Chip>
        </OptionMenu>
      </div>
      <span className="mng-inline">
        <label className="mng-field grow">
          <span>From</span>
          <input type="date" className="mng-input" value={filters.dateFrom ?? ''} max={filters.dateTo ?? undefined} onChange={(e) => onChange({ ...filters, dateFrom: e.target.value || null })} />
        </label>
        <label className="mng-field grow">
          <span>To</span>
          <input type="date" className="mng-input" value={filters.dateTo ?? ''} min={filters.dateFrom ?? undefined} onChange={(e) => onChange({ ...filters, dateTo: e.target.value || null })} />
        </label>
      </span>
      {filters.tagIds.length > 1 && (
        <Checkbox checked={filters.matchAllTags} onChange={(e) => onChange({ ...filters, matchAllTags: e.target.checked })}>Require every tag</Checkbox>
      )}
      {filters.personIds.length > 1 && (
        <Checkbox checked={filters.matchAllPeople} onChange={(e) => onChange({ ...filters, matchAllPeople: e.target.checked })}>Require every person</Checkbox>
      )}
    </fieldset>
  );
}
