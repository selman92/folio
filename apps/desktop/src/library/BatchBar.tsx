import { useApp } from '../app/state';
import { isFolioError, useClient, useSidebar, type DocumentRecord, type Folder } from '../client';
import { Button, OptionMenu } from '../ui';
import { bulkChange, files, trashOrRestore } from './actions';

/** "Home / Apartment" for nested folders. */
export function folderPath(f: Folder, all: Folder[]): string {
  const parts = [f.name];
  const seen = new Set([f.id]);
  for (let p = all.find((x) => x.id === f.parentId); p && !seen.has(p.id); p = all.find((x) => x.id === p!.parentId)) {
    parts.unshift(p.name);
    seen.add(p.id);
  }
  return parts.join(' / ');
}

/** Temporary toolbar for the multi-selection: move, tag, associate, star, export, trash. */
export function BatchBar({ docs, inTrash }: { docs: DocumentRecord[]; inTrash: boolean }) {
  const client = useClient();
  const { data } = useSidebar();
  const setSelection = useApp((s) => s.setSelection);
  const showToast = useApp((s) => s.showToast);
  const ids = docs.map((d) => d.id);
  const allStarred = docs.length > 0 && docs.every((d) => d.starred);
  const folders = data?.folders ?? [];

  const tag = async (tagId: string, name: string) =>
    bulkChange(client, ids, [{ op: 'addTags', tagIds: [tagId] }], (n) => `Tagged ${n} “${name}”`);
  const createTag = async (name: string) => {
    try {
      const t = await client.saveTag({ name });
      await tag(t.id, t.name);
    } catch (e) {
      showToast(isFolioError(e) ? `Could not create tag: ${e.message}` : 'Could not create tag');
    }
  };

  return (
    <div className="lib-batch" role="group" aria-label={`${files(docs.length)} selected`}>
      <span className="lib-batch-count">{docs.length} selected</span>
      <span className="lib-batch-sep" />
      {inTrash ? (
        <Button icon="check" className="lib-batch-btn" onClick={() => void trashOrRestore(client, ids, true)}>Restore</Button>
      ) : (
        <>
          <OptionMenu
            label="Move to folder"
            searchable
            options={[{ id: '', label: 'No folder' }, ...folders.map((f) => ({ id: f.id, label: folderPath(f, folders), icon: 'folder' as const }))]}
            value={[]}
            onChange={([id]) =>
              void bulkChange(client, ids, [{ op: 'setFolder', folderId: id || null }], (n) =>
                id ? `${n} moved to ${folders.find((f) => f.id === id)?.name}` : `${n} removed from folders`)
            }
          >
            <Button icon="folder" className="lib-batch-btn">Move</Button>
          </OptionMenu>
          <OptionMenu
            label="Add tag"
            searchable
            options={(data?.tags ?? []).map((t) => ({ id: t.id, label: t.name, icon: 'tag' as const }))}
            value={[]}
            onChange={([id]) => void tag(id, data?.tags.find((t) => t.id === id)?.name ?? '')}
            onCreate={(name) => void createTag(name)}
          >
            <Button icon="tag" className="lib-batch-btn">Tag</Button>
          </OptionMenu>
          <OptionMenu
            label="Associate person"
            searchable
            options={(data?.people ?? []).map((p) => ({ id: p.id, label: p.name, hint: p.note ?? undefined }))}
            value={[]}
            onChange={([id]) =>
              void bulkChange(client, ids, [{ op: 'addPeople', people: [{ personId: id, role: null }] }], (n) =>
                `${n} linked to ${data?.people.find((p) => p.id === id)?.name}`)
            }
          >
            <Button className="lib-batch-btn">Associate</Button>
          </OptionMenu>
          <Button
            icon="star"
            className="lib-batch-btn"
            onClick={() =>
              void bulkChange(client, ids, [{ op: 'setStarred', starred: !allStarred }], (n) => (allStarred ? `Removed star from ${n}` : `Starred ${n}`))
            }
          >
            {allStarred ? 'Unstar' : 'Star'}
          </Button>
          {/* ponytail: placeholder until backup/export (track H) ships a portable export. */}
          <Button icon="download" className="lib-batch-btn" onClick={() => showToast('Export arrives with backup and restore')}>
            Export
          </Button>
          <Button icon="trash" className="lib-batch-btn" onClick={() => void trashOrRestore(client, ids, false)}>Trash</Button>
        </>
      )}
      <span className="lib-batch-sep" />
      <Button className="lib-batch-btn" onClick={() => setSelection([])} aria-label="Clear selection">Clear</Button>
    </div>
  );
}
