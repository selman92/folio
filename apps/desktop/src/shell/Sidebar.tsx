import { useQuery } from '@tanstack/react-query';
import { useState, type KeyboardEvent, type ReactNode } from 'react';
import { useApp } from '../app/state';
import { isFolioError, queryKeys, useClient, useSidebar, type CatalogKind, type Folder, type JobProgress, type Scope } from '../client';
import { saveCurrentView } from '../library/actions';
import { hasFilters, viewFilters } from '../library/filters';
import { NameInput } from '../library/LibraryHead';
import { Avatar, Icon, IconButton, Logo } from '../ui';
import './shell.css';

const scopeKey = (s: Scope) => ('id' in s ? `${s.kind}:${s.id}` : s.kind);

/** Library scopes, nested folders, people, saved views and the library status. */
export function Sidebar() {
  const { data } = useSidebar();
  const scope = useApp((s) => s.scope);
  const current = scopeKey(scope);
  const setScope = useApp((s) => s.setScope);
  const filters = useApp((s) => s.filters);
  const setManage = useApp((s) => s.setManage);
  const [naming, setNaming] = useState<'folder' | 'view' | null>(null);
  const viewable = hasFilters(viewFilters(scope, filters));

  const nav = (target: Scope, label: string, lead: ReactNode, badge?: number, alert = false, indent = 0) => (
    <button
      key={scopeKey(target)}
      type="button"
      className="shell-nav-item"
      style={indent ? { paddingLeft: 9 + indent * 14 } : undefined}
      aria-current={current === scopeKey(target) ? 'page' : undefined}
      onClick={() => setScope(target)}
    >
      {lead}
      <span className="trunc grow">{label}</span>
      {!!badge && <span className={`shell-badge mono${alert ? ' is-alert' : ''}`}>{badge}</span>}
    </button>
  );

  /** A folder, person or saved view row, with "Manage…" (rename, merge, delete) beside it. */
  const managed = (kind: CatalogKind, target: Scope & { id: string }, label: string, lead: ReactNode, badge?: number, indent = 0) => (
    <div key={scopeKey(target)} className="shell-nav-row">
      {nav(target, label, lead, badge, false, indent)}
      <IconButton icon="more" label={`Manage ${label}…`} size={14} className="shell-nav-manage" onClick={() => setManage({ kind, id: target.id })} />
    </div>
  );

  const folders = data?.folders ?? [];
  const tree = (parentId: string | null, depth: number): ReactNode[] =>
    folders
      .filter((f) => f.parentId === parentId)
      .flatMap((f) => [managed('folder', { kind: 'folder', id: f.id }, f.name, <Icon name="folder" size={15} />, f.documentCount, depth), ...tree(f.id, depth + 1)]);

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

      <Section title="Folders" addLabel={scope.kind === 'folder' ? 'New folder inside this one' : 'New folder'} onAdd={() => setNaming('folder')} />
      {naming === 'folder' && <NewFolder parent={scope.kind === 'folder' ? folders.find((f) => f.id === scope.id) : undefined} onDone={() => setNaming(null)} />}
      {tree(null, 0)}

      <Section title="People" />
      {data?.people.map((p) =>
        managed('person', { kind: 'person', id: p.id }, p.name, <span aria-hidden="true"><Avatar name={p.name} seed={p.id} size={18} /></span>, p.documentCount),
      )}

      <Section title="Saved views" addLabel="Save current filters as a view" addDisabled={!viewable} onAdd={() => setNaming('view')} />
      {naming === 'view' && <NewView onDone={() => setNaming(null)} />}
      {data?.savedViews.map((v) => managed('savedView', { kind: 'savedView', id: v.id }, v.name, <Icon name="view" size={15} />))}

      <div className="shell-spacer" />
      <LibraryStatus />
    </div>
  );
}

function Section({ title, addLabel, addDisabled, onAdd }: { title: string; addLabel?: string; addDisabled?: boolean; onAdd?: () => void }) {
  return (
    <div className="shell-section">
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
  return (
    <div className="shell-status" role="status">
      <span className={`shell-status-dot is-${tone}`} />
      <span className="trunc">{text}</span>
    </div>
  );
}

/** Up/Down move between sidebar items, like a menu. */
function arrowNav(e: KeyboardEvent<HTMLElement>) {
  if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
  const items = [...e.currentTarget.querySelectorAll<HTMLElement>('.shell-nav-item')];
  const i = items.indexOf(e.target as HTMLElement);
  if (i < 0) return;
  e.preventDefault();
  items[(i + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length].focus();
}
