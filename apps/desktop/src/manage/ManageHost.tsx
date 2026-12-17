import { useState, type ReactNode } from 'react';
import { create } from 'zustand';
import { useApp } from '../app/state';
import { isFolioError, useClient, useSidebar, type CatalogKind } from '../client';
import { NameInput, togglePinWithToast } from '../library/LibraryHead';
import { Button, Dialog, Icon, IconButton } from '../ui';
import { EntityDialog, folderPath } from './EntityDialog';
import './manage.css';

/** The taxonomy list lives here: `state.manage` can only name one entity. */
const useList = create<{ open: boolean }>(() => ({ open: false }));
export const openCatalogList = () => useList.setState({ open: true });

/**
 * Catalog management, open while `state.manage` names an entity (or the list is open).
 * An entity opened from the list returns to it when closed.
 */
export function ManageHost() {
  const target = useApp((s) => s.manage);
  const list = useList((s) => s.open);
  if (target) return <EntityDialog key={`${target.kind}:${target.id}`} target={target} />;
  return list ? <CatalogList /> : null;
}

/** Above this many folders, categories and tags together, the list gets a search field. */
const SEARCH_AT = 8;

interface Row {
  id: string;
  /** What the row shows and search matches: a folder's full path, otherwise the name. */
  label: string;
  /** The entity's own name, for pin toasts. */
  name: string;
  documentCount: number;
  lead: ReactNode;
}

const docs = (n: number) => `${n} ${n === 1 ? 'document' : 'documents'}`;

/** Every folder, category and tag with its document count: a row opens its dialog; folders and categories pin. */
function CatalogList() {
  const { data } = useSidebar();
  const client = useClient();
  const setManage = useApp((s) => s.setManage);
  const showToast = useApp((s) => s.showToast);
  const pinnedItems = useApp((s) => s.pinnedItems);
  const [q, setQ] = useState('');
  const [creating, setCreating] = useState<'folder' | 'category' | null>(null);
  const close = () => useList.setState({ open: false });
  const needle = q.trim().toLowerCase();

  const allFolders = data?.folders ?? [];
  const folders: Row[] = allFolders
    .map((f) => ({ id: f.id, label: folderPath(f.id, allFolders), name: f.name, documentCount: f.documentCount, lead: <Icon name="folder" size={14} /> }))
    .sort((a, b) => a.label.localeCompare(b.label, undefined, { sensitivity: 'base' }));
  const categories: Row[] = (data?.categories ?? []).map((c) => ({
    id: c.id,
    label: c.name,
    name: c.name,
    documentCount: c.documentCount,
    lead: <span className="cat-dot" style={{ background: c.color ?? 'var(--ink-3)' }} aria-hidden="true" />,
  }));
  const tags: Row[] = (data?.tags ?? []).map((t) => ({ id: t.id, label: t.name, name: t.name, documentCount: t.documentCount, lead: <Icon name="tag" size={13} /> }));
  const searchable = folders.length + categories.length + tags.length > SEARCH_AT;
  const match = (rows: Row[]) => (needle ? rows.filter((r) => r.label.toLowerCase().includes(needle)) : rows);

  const createEntity = async (kind: 'folder' | 'category', name: string) => {
    try {
      if (kind === 'folder') await client.saveFolder({ name });
      else await client.saveCategory({ name });
      showToast(`Created ${kind} “${name}”`);
    } catch (e) {
      showToast(isFolioError(e) ? `Could not create ${kind}: ${e.message}` : `Could not create ${kind}`);
    }
  };

  const section = (title: string, kind: CatalogKind, all: Row[], options: { pin?: boolean; add?: 'folder' | 'category' } = {}) => {
    const rows = match(all);
    if (needle && rows.length === 0) return null;
    const adding = options.add && creating === options.add;
    return (
      <section key={kind} className="mng-section" aria-label={title}>
        <div className="mng-section-head">
          <h3 className="mng-heading">
            {title}
            <span className="mng-heading-count mono">{all.length}</span>
          </h3>
          {options.add && (
            <button type="button" className="mng-add" onClick={() => setCreating(options.add!)} disabled={!!adding}>
              <Icon name="plus" size={12} />
              New {options.add}
            </button>
          )}
        </div>
        {adding && (
          <div className="mng-new">
            <NameInput
              className="mng-input"
              label={`${options.add === 'folder' ? 'Folder' : 'Category'} name`}
              placeholder={`New ${options.add}`}
              onDone={(name) => {
                setCreating(null);
                if (name) void createEntity(options.add!, name);
              }}
            />
          </div>
        )}
        {rows.length ? (
          <ul className="mng-rows">
            {rows.map((x) => {
              const pinKind = kind === 'folder' || kind === 'category' ? kind : null;
              const pinned = !!pinKind && pinnedItems.some((p) => p.kind === pinKind && p.id === x.id);
              return (
                <li key={x.id} className={`mng-row-wrap${pinned ? ' is-pinned' : ''}`}>
                  <button type="button" className="mng-row" aria-label={`${x.label}, ${docs(x.documentCount)}`} onClick={() => setManage({ kind, id: x.id })}>
                    {x.lead}
                    <span className="trunc grow">{x.label}</span>
                    <span className="mng-count mono">{x.documentCount}</span>
                    <Icon name="right" size={13} />
                  </button>
                  {options.pin && pinKind && (
                    <IconButton
                      icon="pin"
                      size={13}
                      className="mng-pin"
                      active={pinned}
                      label={pinned ? `Unpin ${x.label} from sidebar` : `Pin ${x.label} to sidebar`}
                      onClick={() => togglePinWithToast({ kind: pinKind, id: x.id }, x.name)}
                    />
                  )}
                </li>
              );
            })}
          </ul>
        ) : (
          !adding && <p className="subtle">None yet.</p>
        )}
      </section>
    );
  };

  const shown = [
    section('Folders', 'folder', folders, { pin: true, add: 'folder' }),
    section('Categories', 'category', categories, { pin: true, add: 'category' }),
    section('Tags', 'tag', tags),
  ];

  return (
    <Dialog title="Organize taxonomy" onClose={close} footer={<Button onClick={close}>Done</Button>} className="mng-taxonomy">
      <p className="mng-meta">Rename, move, recolor, merge or delete folders, categories and tags. Pin the ones you use most to the sidebar.</p>
      {searchable && (
        <div className="mng-search-wrap">
          <Icon name="search" size={13} />
          <input
            type="search"
            className="mng-input mng-search"
            placeholder="Find a folder, category or tag…"
            aria-label="Find a folder, category or tag"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape' && q) {
                e.stopPropagation(); // clears the search before Escape closes the dialog
                setQ('');
              }
            }}
          />
        </div>
      )}
      {shown}
      {needle && shown.every((s) => s === null) && <p className="subtle mng-none">No matches for “{q.trim()}”.</p>}
    </Dialog>
  );
}
