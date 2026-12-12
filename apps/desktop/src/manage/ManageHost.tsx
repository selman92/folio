import { create } from 'zustand';
import { useApp } from '../app/state';
import { useSidebar, type CatalogKind } from '../client';
import { Button, Dialog, Icon } from '../ui';
import { EntityDialog } from './EntityDialog';
import './manage.css';

/** The tags-and-categories list lives here: `state.manage` can only name one entity. */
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

/** Every tag and category with its document count; a row opens its dialog. */
function CatalogList() {
  const { data } = useSidebar();
  const setManage = useApp((s) => s.setManage);
  const close = () => useList.setState({ open: false });
  const section = (title: string, kind: CatalogKind, items: { id: string; name: string; documentCount: number; color?: string | null }[]) => (
    <section className="mng-section" aria-label={title}>
      <h3 className="mng-heading">{title}</h3>
      {items.length ? (
        <ul className="mng-rows">
          {items.map((x) => (
            <li key={x.id}>
              <button type="button" className="mng-row" aria-label={`${x.name}, ${x.documentCount} ${x.documentCount === 1 ? 'document' : 'documents'}`} onClick={() => setManage({ kind, id: x.id })}>
                {kind === 'category' ? <span className="cat-dot" style={{ background: x.color ?? 'var(--ink-3)' }} /> : <Icon name="tag" size={13} />}
                <span className="trunc grow">{x.name}</span>
                <span className="mng-count mono">{x.documentCount}</span>
                <Icon name="right" size={13} />
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="subtle">None yet.</p>
      )}
    </section>
  );
  return (
    <Dialog title="Tags and categories" onClose={close} footer={<Button onClick={close}>Close</Button>}>
      <p className="mng-meta">Rename, recolour, merge or delete. Documents are never deleted with a tag or category.</p>
      {section('Categories', 'category', data?.categories ?? [])}
      {section('Tags', 'tag', data?.tags ?? [])}
    </Dialog>
  );
}
