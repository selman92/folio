import { useApp } from '../app/state';
import { useCatalog } from '../client';
import { Button, Dialog } from '../ui';

const KIND: Record<string, string> = { folder: 'folder', category: 'category', tag: 'tag', person: 'person', savedView: 'saved view' };

/**
 * Rename, merge and delete for one catalog entity, open while `state.manage` is set.
 * ponytail: placeholder; track L builds the dialogs (affected count via a dry-run
 * `deleteEntity` first, then the change with Undo).
 */
export function ManageHost() {
  const target = useApp((s) => s.manage);
  const setManage = useApp((s) => s.setManage);
  const catalog = useCatalog();
  if (!target) return null;
  const lists = { folder: catalog.folders, category: catalog.categories, tag: catalog.tags, person: catalog.people, savedView: catalog.savedViews };
  const name = lists[target.kind].get(target.id)?.name ?? 'Unknown';
  const close = () => setManage(null);
  return (
    <Dialog title={`Manage ${KIND[target.kind]} “${name}”`} onClose={close} footer={<Button onClick={close}>Close</Button>}>
      <p>Rename, merge and delete arrive in the next build.</p>
    </Dialog>
  );
}
