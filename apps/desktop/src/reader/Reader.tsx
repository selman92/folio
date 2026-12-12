import { useApp } from '../app/state';
import { useDocument, usePage } from '../client';
import { IconButton } from '../ui';
import './reader.css';

/** Placeholder; track F replaces it. Page image, search highlight, page navigation. */
export function Reader() {
  const selectedId = useApp((s) => s.selectedId);
  const page = useApp((s) => s.page);
  const setPage = useApp((s) => s.setPage);
  const query = useApp((s) => s.query);
  const layout = useApp((s) => s.layout);
  const inspectorOpen = useApp((s) => s.inspectorOpen);
  const toggleInspector = useApp((s) => s.toggleInspector);
  const closeReader = useApp((s) => s.closeReader);
  const { data: doc } = useDocument(selectedId);
  const pages = Math.max(1, doc?.pageCount ?? 1);
  const current = Math.min(page, pages);
  const { data: view } = usePage(
    doc ? { revisionId: doc.revisionId, page: current, scale: 'x1', highlight: query.trim() || undefined } : null,
  );

  if (!selectedId) return <p className="reader-empty">Select a document to preview</p>;

  return (
    <div className="reader">
      <div className="reader-bar">
        <span className="grow trunc">
          <span className="reader-title">{doc?.title}</span>
          <span className="reader-orig mono">{doc?.originalFilename}</span>
        </span>
        <IconButton icon="panel" label="Toggle inspector" active={inspectorOpen} onClick={toggleInspector} />
        {layout !== 'split' && <IconButton icon="close" label="Close reader" onClick={closeReader} />}
      </div>
      <div className="reader-canvas">
        {view?.imageUrl && (
          <div className="paper" style={{ aspectRatio: `${view.width} / ${view.height}` }}>
            <img src={view.imageUrl} alt={`Page ${view.page} of ${doc?.title ?? 'document'}`} />
            {view.highlights.map((r, i) => (
              <span
                key={i}
                className="paper-highlight"
                style={{ left: `${r.x * 100}%`, top: `${r.y * 100}%`, width: `${r.w * 100}%`, height: `${r.h * 100}%` }}
              />
            ))}
          </div>
        )}
      </div>
      <div className="reader-dock">
        <IconButton icon="left" label="Previous page" size={14} disabled={current <= 1} onClick={() => setPage(current - 1)} />
        <span className="mono dock-page">
          {current} / {pages}
        </span>
        <IconButton icon="right" label="Next page" size={14} disabled={current >= pages} onClick={() => setPage(current + 1)} />
      </div>
    </div>
  );
}
