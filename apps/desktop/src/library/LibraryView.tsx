import { useApp } from '../app/state';
import { useCatalog, useDocuments, useSearch, type DocumentRecord, type Scope } from '../client';
import { AvatarStack, CategoryPill, Highlight, Icon, formatDocDate } from '../ui';
import './library.css';

const NAMED: Record<string, string> = { library: 'Library', inbox: 'Inbox', starred: 'Starred', recent: 'Recent', trash: 'Trash' };

/** Placeholder; track E replaces it with Split, Gallery and List views. */
export function LibraryView() {
  const scope = useApp((s) => s.scope);
  const filters = useApp((s) => s.filters);
  const sort = useApp((s) => s.sort);
  const query = useApp((s) => s.query);
  const selectedId = useApp((s) => s.selectedId);
  const open = useApp((s) => s.open);
  const catalog = useCatalog();
  const searching = query.trim().length > 0;

  const list = useDocuments({ scope, filters, sort, limit: 200 });
  const search = useSearch({ text: query, scope, filters, sort: 'relevance', limit: 30 }, searching);
  const rows = searching
    ? (search.data?.hits ?? []).map((h) => ({ doc: h.document, hit: h }))
    : (list.data?.items ?? []).map((doc) => ({ doc, hit: undefined }));

  const title = (s: Scope) =>
    s.kind === 'folder' ? catalog.folders.get(s.id)?.name
    : s.kind === 'person' ? catalog.people.get(s.id)?.name
    : s.kind === 'savedView' ? catalog.savedViews.get(s.id)?.name
    : NAMED[s.kind];

  const people = (d: DocumentRecord) =>
    d.people.map((p) => ({ id: p.personId, name: catalog.people.get(p.personId)?.name ?? '?', role: p.role }));

  return (
    <div className="library">
      <div className="pane-head">
        <h1 className="pane-title">
          <span className="trunc">{title(scope) ?? 'Library'}</span>
          <span className="count-pill" aria-live="polite">{searching ? search.data?.total ?? '…' : list.data?.total ?? '…'}</span>
        </h1>
      </div>
      <ul className="doc-list">
        {rows.map(({ doc, hit }) => {
          const category = doc.categoryId ? catalog.categories.get(doc.categoryId) : undefined;
          return (
            <li key={doc.id}>
              <button
                type="button"
                className="doc-row"
                aria-current={doc.id === selectedId || undefined}
                onClick={() => open(doc.id, hit?.page ?? 1)}
              >
                <span className="mini-thumb">{doc.thumbnailUrl && <img src={doc.thumbnailUrl} alt="" />}</span>
                <span className="row-body">
                  <span className="row-top">
                    <span className="row-title trunc grow">
                      <Highlight text={doc.title} offsets={hit?.titleMatchOffsets ?? []} />
                    </span>
                    {doc.reviewState === 'inbox' ? (
                      <span className="review-tag">Review</span>
                    ) : (
                      doc.starred && <span className="row-star"><Icon name="star" size={12} filled /></span>
                    )}
                  </span>
                  <span className="row-meta">
                    <span className="mono">{formatDocDate(doc.date)}</span>·
                    <span>{doc.folderId ? catalog.folders.get(doc.folderId)?.name : 'Inbox'}</span>
                    {hit?.page && <span className="mono row-page">p.{hit.page}</span>}
                  </span>
                  <span className="row-foot">
                    {category ? <CategoryPill name={category.name} color={category.color} /> : <span />}
                    <AvatarStack people={people(doc)} />
                  </span>
                  {hit && (
                    <span className="row-snippet">
                      <Highlight text={hit.excerpt} offsets={hit.matchOffsets} />
                    </span>
                  )}
                </span>
              </button>
            </li>
          );
        })}
      </ul>
      {!rows.length && (list.isSuccess || search.isSuccess) && <p className="empty">No matching documents</p>}
    </div>
  );
}
