import type { ReactNode } from 'react';
import { useApp } from '../app/state';
import { useSidebar, type Scope } from '../client';
import { Avatar, Icon, Logo } from '../ui';
import './shell.css';

const scopeKey = (s: Scope) => ('id' in s ? `${s.kind}:${s.id}` : s.kind);

/** Placeholder; track E replaces it. Scopes, folders, people, saved views. */
export function Sidebar() {
  const { data } = useSidebar();
  const current = scopeKey(useApp((s) => s.scope));
  const setScope = useApp((s) => s.setScope);

  const nav = (scope: Scope, label: string, lead: ReactNode, badge?: number, alert = false) => (
    <button
      key={scopeKey(scope)}
      type="button"
      className="nav-item"
      aria-current={current === scopeKey(scope) ? 'page' : undefined}
      onClick={() => setScope(scope)}
    >
      {lead}
      <span className="trunc grow">{label}</span>
      {!!badge && <span className={`nav-badge${alert ? ' alert' : ''}`}>{badge}</span>}
    </button>
  );

  return (
    <div className="sidebar">
      <div className="brand">
        <Logo />
        <span className="brand-word">Folio</span>
      </div>
      {nav({ kind: 'library' }, 'Library', <Icon name="lib" />, data?.status.documentCount)}
      {nav({ kind: 'inbox' }, 'Inbox', <Icon name="inbox" />, data?.inboxCount, true)}
      {nav({ kind: 'starred' }, 'Starred', <Icon name="star" />)}
      {nav({ kind: 'recent' }, 'Recent', <Icon name="clock" />)}
      <div className="nav-section">Folders</div>
      {data?.folders.map((f) => nav({ kind: 'folder', id: f.id }, f.name, <Icon name="folder" size={15} />, f.documentCount))}
      <div className="nav-section">People</div>
      {data?.people.map((p) => nav({ kind: 'person', id: p.id }, p.name, <Avatar name={p.name} seed={p.id} size={18} />, p.documentCount))}
      <div className="nav-section">Saved views</div>
      {data?.savedViews.map((v) => nav({ kind: 'savedView', id: v.id }, v.name, <Icon name="view" size={15} />))}
      <div className="sidebar-foot">
        <span className="status-dot" />
        Local library · {data?.status.pendingJobs ? 'Indexing' : 'Indexed'}
      </div>
    </div>
  );
}
