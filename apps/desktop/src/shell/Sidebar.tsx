import { useQuery } from '@tanstack/react-query';
import { useState, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react';
import { useApp } from '../app/state';
import { emptyFilters, isFolioError, queryKeys, useClient, useSidebar, type CatalogKind, type Folder, type JobProgress, type Scope } from '../client';
import { pickAndPreview } from '../import/actions';
import { InboxOrganizer } from '../inbox/InboxOrganizer';
import { exportDocuments, saveCurrentView } from '../library/actions';
import { hasFilters, viewFilters } from '../library/filters';
import { NameInput } from '../library/LibraryHead';
import { personLabel } from '../manage/EntityDialog';
import { Avatar, ContextMenu, Icon, IconButton, Logo, type ContextMenuItem } from '../ui';
import './shell.css';

const scopeKey = (s: Scope) => ('id' in s ? `${s.kind}:${s.id}` : s.kind);

/** Library scopes, nested folders, people, saved views and the library status. */
export function Sidebar() {
  const client = useClient();
  const { data } = useSidebar();
  const scope = useApp((s) => s.scope);
  const current = scopeKey(scope);
  const setScope = useApp((s) => s.setScope);
  const filters = useApp((s) => s.filters);
  const setManage = useApp((s) => s.setManage);
  const showToast = useApp((s) => s.showToast);
  const [naming, setNaming] = useState<'folder' | 'view' | 'person' | null>(null);
  const [subfolderOf, setSubfolderOf] = useState<string | null>(null);
  const [renamingFolderId, setRenamingFolderId] = useState<string | null>(null);
  const [menu, setMenu] = useState<{ folder: Folder | null; x: number; y: number } | null>(null);
  const [reorganizeFolder, setReorganizeFolder] = useState<Folder | null>(null);
  const viewable = hasFilters(viewFilters(scope, filters));

  const folders = data?.folders ?? [];
  const people = data?.people ?? [];
  // Roving tab stop: Tab enters at the current scope (Library until it is on screen), arrows move.
  const shown = new Set(['library', 'inbox', 'starred', 'recent', 'trash',
    ...folders.map((f) => `folder:${f.id}`), ...people.map((p) => `person:${p.id}`), ...(data?.savedViews ?? []).map((v) => `savedView:${v.id}`)]);
  const stop = shown.has(current) ? current : 'library';

  const openFolderMenuAt = (folder: Folder | null, x: number, y: number) => {
    setMenu({ folder, x, y });
  };

  const openFolderMenuForEl = (folder: Folder, el: HTMLElement) => {
    const r = el.getBoundingClientRect();
    openFolderMenuAt(folder, r.right - 8, r.bottom + 2);
  };

  const exportFolder = async (folder: Folder) => {
    try {
      const ids: string[] = [];
      let cursor: string | null = null;
      do {
        const page = await client.listDocuments({
          scope: { kind: 'folder', id: folder.id },
          filters: emptyFilters(),
          sort: 'title',
          cursor: cursor ?? undefined,
          limit: 200,
        });
        ids.push(...page.items.map((d) => d.id));
        cursor = page.nextCursor;
      } while (cursor);
      if (ids.length === 0) {
        showToast(`“${folder.name}” has no documents to export`);
        return;
      }
      await exportDocuments(client, ids);
    } catch (e) {
      showToast(isFolioError(e) ? `Could not export folder: ${e.message}` : 'Could not export folder');
    }
  };

  const renameFolder = async (folder: Folder, name: string) => {
    const trimmed = name.trim();
    if (!trimmed || trimmed === folder.name) return;
    try {
      await client.saveFolder({ id: folder.id, name: trimmed, parentId: folder.parentId ?? undefined });
      showToast(`Renamed folder to “${trimmed}”`);
    } catch (e) {
      showToast(isFolioError(e) ? `Could not rename folder: ${e.message}` : 'Could not rename folder');
    }
  };

  const folderMenuItems = (folder: Folder | null): ContextMenuItem[] => {
    if (!folder) {
      return [
        {
          id: 'new-folder',
          label: 'New folder',
          icon: 'folderPlus',
          onSelect: () => {
            setSubfolderOf(null);
            setNaming('folder');
          },
        },
      ];
    }
    const items: ContextMenuItem[] = [
      {
        id: 'new-subfolder',
        label: 'New subfolder',
        icon: 'folderPlus',
        onSelect: () => {
          setNaming(null);
          setSubfolderOf(folder.id);
        },
      },
      {
        id: 'add-files',
        label: 'Add files here…',
        icon: 'plus',
        onSelect: () => void pickAndPreview('files', folder.id),
      },
      {
        id: 'reorganize-ai',
        label: 'Reorganize with AI',
        icon: 'spark',
        disabled: folder.documentCount === 0,
        onSelect: () => setReorganizeFolder(folder),
      },
      {
        id: 'rename',
        label: 'Rename',
        icon: 'edit',
        onSelect: () => setRenamingFolderId(folder.id),
      },
      {
        id: 'export',
        label: 'Export folder…',
        icon: 'download',
        disabled: folder.documentCount === 0,
        hint: folder.documentCount > 0 ? String(folder.documentCount) : undefined,
        onSelect: () => void exportFolder(folder),
      },
      { kind: 'separator', id: 'sep-1' },
      {
        id: 'manage',
        label: 'Move or manage…',
        icon: 'folder',
        onSelect: () => setManage({ kind: 'folder', id: folder.id }),
      },
    ];
    if (folders.length > 1) {
      items.push({
        id: 'merge',
        label: 'Merge into…',
        icon: 'right',
        onSelect: () => setManage({ kind: 'folder', id: folder.id, step: 'merge' }),
      });
    }
    items.push(
      { kind: 'separator', id: 'sep-2' },
      {
        id: 'delete',
        label: 'Delete folder…',
        icon: 'trash',
        danger: true,
        onSelect: () => setManage({ kind: 'folder', id: folder.id, step: 'delete' }),
      },
    );
    return items;
  };

  const nav = (target: Scope, label: string, lead: ReactNode, badge?: number, alert = false, indent = 0) => (
    <button
      key={scopeKey(target)}
      type="button"
      className="shell-nav-item"
      style={indent ? { paddingLeft: 9 + indent * 14 } : undefined}
      tabIndex={scopeKey(target) === stop ? 0 : -1}
      aria-current={current === scopeKey(target) ? 'page' : undefined}
      onClick={() => setScope(target)}
    >
      {lead}
      <span className="trunc grow">{label}</span>
      {!!badge && <span className={`shell-badge mono${alert ? ' is-alert' : ''}`}>{badge}</span>}
    </button>
  );

  /**
   * A folder, person or saved view row, with "Manage…" (rename, merge, delete) beside it:
   * Right arrow from the row reaches it, Left comes back; the context-menu key opens it directly.
   */
  const managed = (kind: CatalogKind, target: Scope & { id: string }, label: string, lead: ReactNode, badge?: number, indent = 0) => (
    <div
      key={scopeKey(target)}
      className="shell-nav-row"
      onKeyDown={(e) => {
        if (e.key === 'ContextMenu' || (e.key === 'F10' && e.shiftKey)) {
          e.preventDefault();
          setManage({ kind, id: target.id });
        }
      }}
    >
      {nav(target, label, lead, badge, false, indent)}
      <IconButton icon="more" label={`Manage ${label}…`} size={14} tabIndex={-1} className="shell-nav-manage" onClick={() => setManage({ kind, id: target.id })} />
    </div>
  );

  const folderRow = (f: Folder, depth: number): ReactNode => {
    if (renamingFolderId === f.id) {
      return (
        <div key={`rename:${f.id}`} style={depth ? { paddingLeft: depth * 14 } : undefined}>
          <NameInput
            className="shell-name-input"
            label={`Rename ${f.name}`}
            defaultValue={f.name}
            onDone={(name) => {
              setRenamingFolderId(null);
              if (name) void renameFolder(f, name);
            }}
          />
        </div>
      );
    }
    const target: Scope & { id: string } = { kind: 'folder', id: f.id };
    return (
      <div
        key={scopeKey(target)}
        className="shell-nav-row"
        onContextMenu={(e: MouseEvent<HTMLDivElement>) => {
          e.preventDefault();
          // The right-clicked row takes focus, so the menu hands it back there when it closes.
          e.currentTarget.querySelector<HTMLElement>('.shell-nav-item')?.focus();
          openFolderMenuAt(f, e.clientX, e.clientY);
        }}
        onKeyDown={(e) => {
          if (e.key === 'ContextMenu' || (e.key === 'F10' && e.shiftKey)) {
            e.preventDefault();
            openFolderMenuForEl(f, e.currentTarget);
          }
        }}
      >
        {nav(target, f.name, <Icon name="folder" size={15} />, f.documentCount, false, depth)}
        <IconButton
          icon="more"
          label={`Folder actions for ${f.name}`}
          size={14}
          tabIndex={-1}
          className="shell-nav-manage"
          onClick={(e) => openFolderMenuForEl(f, e.currentTarget)}
        />
      </div>
    );
  };

  const tree = (parentId: string | null, depth: number): ReactNode[] =>
    folders
      .filter((f) => f.parentId === parentId)
      .flatMap((f) => [
        folderRow(f, depth),
        ...(subfolderOf === f.id
          ? [
              <div key={`new-sub:${f.id}`} style={{ paddingLeft: (depth + 1) * 14 }}>
                <NewFolder parent={f} onDone={() => setSubfolderOf(null)} />
              </div>,
            ]
          : []),
        ...tree(f.id, depth + 1),
      ]);

  return (
    <div className="shell-sidebar" onKeyDown={arrowNav}>
      <div className="shell-brand">
        <Logo />
        <span className="shell-brand-word">Folio</span>
      </div>
      {nav({ kind: 'library' }, 'Library', <Icon name="lib" />, data?.status.documentCount)}
      {nav({ kind: 'inbox' }, 'Inbox', <Icon name="inbox" />, data?.inboxCount, true)}
      {nav({ kind: 'starred' }, 'Starred', <Icon name="star" />)}
      {nav({ kind: 'recent' }, 'Recent', <Icon name="clock" />)}
      {nav({ kind: 'trash' }, 'Trash', <Icon name="trash" />, data?.trashCount)}

      <Section
        title="Folders"
        addLabel={scope.kind === 'folder' ? 'New folder inside this one' : 'New folder'}
        onAdd={() => {
          setSubfolderOf(null);
          setNaming('folder');
        }}
        onContextMenu={(e) => {
          e.preventDefault();
          openFolderMenuAt(null, e.clientX, e.clientY);
        }}
      />
      {naming === 'folder' && <NewFolder parent={scope.kind === 'folder' ? folders.find((f) => f.id === scope.id) : undefined} onDone={() => setNaming(null)} />}
      {tree(null, 0)}

      <Section title="People" addLabel="New person" onAdd={() => setNaming('person')} />
      {naming === 'person' && <NewPerson onDone={() => setNaming(null)} />}
      {/* Same-name people carry their note (or aliases, or count) so the rows differ. */}
      {people.map((p) =>
        managed('person', { kind: 'person', id: p.id }, personLabel(p, people), <span aria-hidden="true"><Avatar name={p.name} seed={p.id} size={18} /></span>, p.documentCount),
      )}

      <Section title="Saved views" addLabel="Save current filters as a view" addDisabled={!viewable} onAdd={() => setNaming('view')} />
      {naming === 'view' && <NewView onDone={() => setNaming(null)} />}
      {data?.savedViews.map((v) => managed('savedView', { kind: 'savedView', id: v.id }, v.name, <Icon name="view" size={15} />))}

      <div className="shell-spacer" />
      <LibraryStatus />
      {menu && (
        <ContextMenu
          label={menu.folder ? `${menu.folder.name} folder actions` : 'Folder actions'}
          x={menu.x}
          y={menu.y}
          items={folderMenuItems(menu.folder)}
          onClose={() => setMenu(null)}
        />
      )}
      {reorganizeFolder && (
        <InboxOrganizer
          scope={{ kind: 'folder', id: reorganizeFolder.id }}
          scopeLabel={reorganizeFolder.name}
          onClose={() => setReorganizeFolder(null)}
        />
      )}
    </div>
  );
}

function Section({ title, addLabel, addDisabled, onAdd, onContextMenu }: {
  title: string;
  addLabel?: string;
  addDisabled?: boolean;
  onAdd?: () => void;
  onContextMenu?: (e: MouseEvent<HTMLDivElement>) => void;
}) {
  return (
    <div className="shell-section" onContextMenu={onContextMenu}>
      <span>{title}</span>
      {onAdd && <IconButton icon="plus" label={addLabel!} size={13} className="shell-section-add" disabled={addDisabled} onClick={onAdd} />}
    </div>
  );
}

function NewFolder({ parent, onDone }: { parent?: Folder; onDone: () => void }) {
  const client = useClient();
  const setScope = useApp((s) => s.setScope);
  const showToast = useApp((s) => s.showToast);
  const save = async (name: string) => {
    try {
      const f = await client.saveFolder({ name, parentId: parent?.id });
      setScope({ kind: 'folder', id: f.id });
    } catch (e) {
      showToast(isFolioError(e) ? `Could not create folder: ${e.message}` : 'Could not create folder');
    }
  };
  return (
    <NameInput
      className="shell-name-input"
      label="Folder name"
      placeholder={parent ? `New folder in ${parent.name}` : 'New folder'}
      onDone={(name) => {
        onDone();
        if (name) void save(name);
      }}
    />
  );
}

function NewPerson({ onDone }: { onDone: () => void }) {
  const client = useClient();
  const showToast = useApp((s) => s.showToast);
  const save = async (name: string) => {
    try {
      await client.savePerson({ name, aliases: [] });
    } catch (e) {
      showToast(isFolioError(e) ? `Could not add person: ${e.message}` : 'Could not add person');
    }
  };
  return (
    <NameInput
      className="shell-name-input"
      label="Person name"
      placeholder="New person"
      onDone={(name) => {
        onDone();
        if (name) void save(name);
      }}
    />
  );
}

function NewView({ onDone }: { onDone: () => void }) {
  const client = useClient();
  return (
    <NameInput
      className="shell-name-input"
      label="View name"
      onDone={(name) => {
        onDone();
        if (name) void saveCurrentView(client, name);
      }}
    />
  );
}

/** "Local library · Indexed", or the work still pending or failed. */
function LibraryStatus() {
  const { data } = useSidebar();
  // Pushed by core events (see ClientProvider); never fetched.
  const { data: job } = useQuery<JobProgress | null>({ queryKey: queryKeys.jobProgress, queryFn: () => null, enabled: false });
  const s = data?.status;
  let tone = 'ok';
  let text = 'Local library · Indexed';
  if (s?.lowDiskSpace) [tone, text] = ['warn', 'Low disk space · Imports paused'];
  else if (s?.failedJobs) [tone, text] = ['warn', `${s.failedJobs} ${s.failedJobs === 1 ? 'item needs' : 'items need'} attention`];
  else if (s?.pendingJobs) {
    tone = 'busy';
    text = job && job.done < job.total ? `Indexing · ${job.done} of ${job.total}` : `Indexing · ${s.pendingJobs} left`;
  }
  // Not a live region: it would read every progress tick. The import progress row announces phases.
  return (
    <div className="shell-status">
      <span className={`shell-status-dot is-${tone}`} aria-hidden="true" />
      <span className="trunc">{text}</span>
    </div>
  );
}

/** Up/Down/Home/End move between sidebar items, like a menu; Right/Left step onto a row's Manage button and back. */
function arrowNav(e: KeyboardEvent<HTMLElement>) {
  const t = e.target as HTMLElement;
  const row = t.closest('.shell-nav-row');
  if (e.key === 'ArrowRight' && t.matches('.shell-nav-item') && row) {
    e.preventDefault();
    return row.querySelector<HTMLElement>('.shell-nav-manage')?.focus();
  }
  if (e.key === 'ArrowLeft' && t.matches('.shell-nav-manage') && row) {
    e.preventDefault();
    return row.querySelector<HTMLElement>('.shell-nav-item')?.focus();
  }
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return;
  const items = [...e.currentTarget.querySelectorAll<HTMLElement>('.shell-nav-item')];
  const from = t.matches('.shell-nav-manage') && row ? row.querySelector<HTMLElement>('.shell-nav-item')! : t;
  const i = items.indexOf(from);
  if (i < 0) return;
  e.preventDefault();
  const to = { ArrowDown: i + 1, ArrowUp: i - 1, Home: 0, End: items.length - 1 }[e.key]!;
  items[(to + items.length) % items.length].focus();
}
