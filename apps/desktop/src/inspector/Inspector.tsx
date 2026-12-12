import { useApp } from '../app/state';
import { useCatalog, useDocument } from '../client';
import { Avatar, CategoryPill, IconButton, formatBytes } from '../ui';
import './inspector.css';

/** Placeholder; track F replaces it with editing and the suggested-filing review. */
export function Inspector() {
  const selectedId = useApp((s) => s.selectedId);
  const toggleInspector = useApp((s) => s.toggleInspector);
  const { data: doc } = useDocument(selectedId);
  const catalog = useCatalog();
  if (!doc) return null;
  const category = doc.categoryId ? catalog.categories.get(doc.categoryId) : undefined;

  return (
    <div className="inspector">
      <div className="insp-head">
        <div className="grow">
          <h2 className="insp-title">{doc.title}</h2>
          <div className="insp-sub mono">{doc.originalFilename}</div>
        </div>
        <IconButton icon="close" label="Hide inspector" onClick={toggleInspector} />
      </div>
      <section>
        <h3 className="insp-label">Filing</h3>
        <dl className="insp-grid">
          <dt>Folder</dt>
          <dd>{doc.folderId ? catalog.folders.get(doc.folderId)?.name : <span className="subtle">Unfiled</span>}</dd>
          <dt>Category</dt>
          <dd>{category ? <CategoryPill name={category.name} color={category.color} /> : <span className="subtle">None</span>}</dd>
          <dt>Date</dt>
          <dd className="mono">{doc.date?.value ?? '—'}</dd>
          <dt>Format</dt>
          <dd className="mono">{doc.format} · {formatBytes(doc.sizeBytes)}</dd>
        </dl>
      </section>
      <section>
        <h3 className="insp-label">People</h3>
        <div className="insp-chips">
          {doc.people.map((p) => {
            const name = catalog.people.get(p.personId)?.name ?? '?';
            return (
              <span key={`${p.personId}:${p.role}`} className="person-pill">
                <Avatar name={name} seed={p.personId} size={18} />
                {name}
                {p.role && <span className="subtle">{p.role}</span>}
              </span>
            );
          })}
        </div>
      </section>
      <section>
        <h3 className="insp-label">Tags</h3>
        <div className="insp-chips">
          {doc.tagIds.map((t) => (
            <span key={t} className="tag-chip">{catalog.tags.get(t)?.name}</span>
          ))}
        </div>
      </section>
    </div>
  );
}
