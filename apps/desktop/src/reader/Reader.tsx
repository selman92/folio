import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent } from 'react';
import { useApp } from '../app/state';
import {
  isFolioError, queryKeys, useCatalog, useClient, useDocument, useDocumentReceipt, usePage,
  type DocumentFlag, type DocumentRecord, type GetPageRequest, type Rect,
} from '../client';
import { buildReceiptSvg } from '../import/receiptArt';
import { useUpdateDocument } from '../inspector/useUpdateDocument';
import { formatLocalProseName } from '../settings/aiProviderLabel';
import { Button, Highlight, Icon, IconButton, isTyping, modalOpen } from '../ui';
import * as actions from './actions';
import {
  looksLikeParsableReceipt,
  parsedReceiptToStructured,
  parseStructuredReceipt,
  structuredReceiptToParsed,
} from './parseReceiptText';
import { nextZoom, useReader, type ReaderMode, type Zoom } from './readerState';
import { ExtractedTextView, ReceiptItemsView } from './ReceiptTextView';
import './reader.css';

type Action = [label: string, run: (doc: DocumentRecord) => void];

/** Recovery copy and next actions, one per flag (plan §02 "Recover"). */
export const RECOVERY: Record<DocumentFlag, { title: string; body: string; actions: Action[] }> = {
  needsPassword: {
    title: 'Waiting for password',
    body: 'Enter the password to preview and search this PDF.',
    actions: [['Enter password', actions.enterPassword]],
  },
  indexing: {
    title: 'Text still indexing',
    body: 'You can read it now. Search and text selection include it once indexing finishes.',
    actions: [['Index this first', actions.indexFirst]],
  },
  previewUnavailable: {
    title: 'Preview unavailable',
    body: 'Can’t show this page.',
    actions: [['Try again', actions.retryPreview], ['Open original', actions.openOriginal]],
  },
  poorScan: {
    title: 'Choose a clearer scan',
    body: 'Parts of this scan are hard to read, so search may miss words on it.',
    actions: [['Replace scan', actions.replaceScan]],
  },
  originalMissing: {
    title: 'Original missing',
    body: 'The stored file can’t be found. Its filing and text are still here.',
    actions: [['Locate original', actions.locateOriginal]],
  },
  ocrUnavailable: {
    title: 'OCR unavailable',
    body: 'No OCR engine is installed, so the text of this scan can’t be read.',
    actions: [['Try again', actions.retryText]],
  },
};

/** Flags that leave nothing to show when the page has no image. */
const BLOCKING: DocumentFlag[] = ['needsPassword', 'previewUnavailable', 'originalMissing'];
const DEFAULT_ASPECT = 400 / 552;
/** Taller than ~1:2.1 (e.g. supermarket receipts) switches to scroll-to-read width sizing. */
const TALL_ASPECT = 0.48;
/** Comfortable default CSS pixel width for tall receipts at 100% zoom. */
const TALL_BASE_WIDTH = 460;

/** Page-fraction rectangle as absolute CSS percentages. */
export const rectStyle = (r: Rect): CSSProperties => ({
  left: `${r.x * 100}%`,
  top: `${r.y * 100}%`,
  width: `${r.w * 100}%`,
  height: `${r.h * 100}%`,
});

/** The selected document's page with search, find and evidence highlights. Fills its container. */
/**
 * Where the search words occur in a text document.
 * ponytail: plain case-insensitive matching; the core's diacritic folding is not mirrored,
 * so "isik" does not light up "ışık" here though search finds it.
 */
function termOffsets(text: string, term: string): [number, number][] {
  const lower = text.toLowerCase();
  if (lower.length !== text.length) return []; // case mapping moved the offsets
  const out: [number, number][] = [];
  for (const w of term.toLowerCase().split(/\s+/).filter((w) => w.length > 1)) {
    for (let i = lower.indexOf(w); i !== -1; i = lower.indexOf(w, i + w.length)) out.push([i, i + w.length]);
  }
  return out;
}

function receiptParserLabel(parser: string | null | undefined): string {
  if (parser === 'cli:claude') return 'Read by Claude Code';
  if (parser === 'cli:codex') return 'Read by Codex';
  if (parser === 'cli:agy') return 'Read by Antigravity';
  if (parser === 'cli:gemini') return 'Read by Gemini CLI';
  if (parser === 'cli:opencode') return 'Read by OpenCode';
  if (parser === 'cli:copilot') return 'Read by GitHub Copilot';
  if (parser?.startsWith('cli:')) return 'Read by AI';
  const localName = formatLocalProseName(parser);
  if (localName) return `Read by ${localName}`;
  return 'Basic rules';
}

/** True when the receipt was structured by an AI provider (CLI agent or local model). */
function readByAi(parser: string | null | undefined): boolean {
  return !!parser && (parser.startsWith('cli:') || parser.startsWith('local:'));
}

export function Reader() {
  const selectedId = useApp((s) => s.selectedId);
  const { data: doc, isError } = useDocument(selectedId);
  if (!selectedId) return <p className="rd-empty">Select a document to preview</p>;
  if (!doc) return isError ? <p className="rd-empty">This document is no longer available</p> : <div className="rd"><div className="rd-bar" /></div>;
  return <DocumentReader doc={doc} />;
}

function DocumentReader({ doc }: { doc: DocumentRecord }) {
  const page = useApp((s) => s.page);
  const setPage = useApp((s) => s.setPage);
  const query = useApp((s) => s.query);
  const readerOpen = useApp((s) => s.readerOpen);
  const inspectorOpen = useApp((s) => s.inspectorOpen);
  const toggleInspector = useApp((s) => s.toggleInspector);
  const closeReader = useApp((s) => s.closeReader);
  const client = useClient();
  const qc = useQueryClient();
  const catalog = useCatalog();
  const update = useUpdateDocument();
  const [parsingReceipt, setParsingReceipt] = useState(false);

  const rev = doc.revisionId;
  const pages = Math.max(1, doc.pageCount);
  const current = Math.min(Math.max(1, page), pages);
  const zoom = useReader((s) => s.views[rev]?.zoom ?? 1);
  const savedMode = useReader((s) => s.views[rev]?.mode ?? 'image');
  const remember = useReader((s) => s.remember);
  const evidence = useReader((s) => (s.evidence?.documentId === doc.id ? s.evidence.items : null));

  const [findOpen, setFindOpen] = useState(false);
  const [findFocus, setFindFocus] = useState(0);
  const [findDraft, setFindDraft] = useState('');
  const [findTerm, setFindTerm] = useState('');
  const [findStatus, setFindStatus] = useState('');
  const findInput = useRef<HTMLInputElement>(null);
  const canvasRef = useRef<HTMLDivElement>(null);
  const paperRef = useRef<HTMLDivElement>(null);
  const lastWheelZoom = useRef(0);
  const [tallRev, setTallRev] = useState<string | null>(null);

  const term = (findOpen && findTerm) || query.trim();
  // Generated receipts (hasSourceScan), tall strips, and zoomed views request x2 crisp pixels.
  const highRes =
    zoom === 'width' ||
    (typeof zoom === 'number' && zoom > 1.25) ||
    (doc.hasSourceScan && zoom !== 'page') ||
    (tallRev === rev && zoom !== 'page');
  const req = (p: number, highlight = term): GetPageRequest => ({
    revisionId: rev,
    page: p,
    scale: highRes ? 'x2' : 'x1',
    highlight: highlight || undefined,
  });
  const pageQuery = usePage(doc.pageCount > 0 ? req(current) : null);
  const view = pageQuery.data;
  const error = pageQuery.error;

  const aspect = view && view.height > 0 ? view.width / view.height : DEFAULT_ASPECT;
  const isTall = !!view && view.height > 0 && aspect < TALL_ASPECT;
  useEffect(() => {
    if (isTall && tallRev !== rev) setTallRev(rev);
  }, [isTall, tallRev, rev]);

  const extractedText = view?.extractedText?.trim() ? view.extractedText : null;
  const savedReceiptQuery = useDocumentReceipt(doc.id);
  const savedReceipt = savedReceiptQuery.data && savedReceiptQuery.data.items.length > 0 ? savedReceiptQuery.data : null;
  const localReceipt = useMemo(
    () => (extractedText ? parseStructuredReceipt(extractedText) : null),
    [extractedText],
  );
  const structuredReceipt = useMemo(
    () => (savedReceipt ? parsedReceiptToStructured(savedReceipt) : localReceipt),
    [savedReceipt, localReceipt],
  );
  const receiptForArt = useMemo(() => {
    if (!structuredReceipt) return null;
    if (savedReceipt) return savedReceipt;
    return structuredReceiptToParsed(structuredReceipt, doc.title, extractedText ?? '');
  }, [structuredReceipt, savedReceipt, doc.title, extractedText]);
  const receiptSvg = useMemo(() => (receiptForArt ? buildReceiptSvg(receiptForArt) : null), [receiptForArt]);
  const receiptSvgUrl = useMemo(
    () => (receiptSvg ? `data:image/svg+xml;charset=utf-8,${encodeURIComponent(receiptSvg.svg)}` : null),
    [receiptSvg],
  );

  const hasReceiptTab = !!receiptSvgUrl && !doc.hasSourceScan;
  const hasTextToggle = !!view?.imageUrl && (!!extractedText || !!structuredReceipt);
  const categoryName = doc.categoryId ? catalog.categories.get(doc.categoryId)?.name ?? null : null;
  const canParseAsReceipt = !doc.hasSourceScan && !structuredReceipt && looksLikeParsableReceipt(extractedText, categoryName);

  const mode: ReaderMode =
    savedMode === 'receipt'
      ? (hasReceiptTab ? 'receipt' : 'image')
      : savedMode === 'text'
        ? (hasTextToggle ? 'text' : 'image')
        : 'image';

  const activeIsTall = mode === 'receipt' ? true : isTall;

  const parseAsReceipt = async () => {
    if (parsingReceipt) return;
    setParsingReceipt(true);
    try {
      const parsed = await client.parseDocumentReceipt(doc.id);
      qc.setQueryData(queryKeys.documentReceipt(doc.id), parsed);
      if (parsed.items.length > 0) {
        if (mode === 'image' && !doc.hasSourceScan) setMode('receipt');
        useApp
          .getState()
          .showToast(
            readByAi(parsed.parser)
              ? `Read ${parsed.items.length} items with AI`
              : parsed.aiError || `Read ${parsed.items.length} items with basic rules`,
          );
      } else {
        useApp.getState().showToast('No receipt items found on this document');
      }
    } catch (e) {
      const msg = isFolioError(e) ? e.message : e instanceof Error ? e.message : 'Could not read the receipt';
      useApp.getState().showToast(msg);
    } finally {
      setParsingReceipt(false);
    }
  };

  const go = (p: number) => setPage(Math.min(Math.max(1, p), pages));
  const setZoom = (z: Zoom) => remember(rev, { zoom: z });
  const setMode = (m: ReaderMode) => remember(rev, { mode: m });
  const stepZoom = (dir: 1 | -1) => {
    let from: number;
    if (zoom === 'width') {
      if (activeIsTall) {
        const baseW = Math.min(canvasRef.current?.clientWidth ?? TALL_BASE_WIDTH, TALL_BASE_WIDTH);
        const ratio = (paperRef.current?.offsetWidth ?? baseW) / Math.max(baseW, 1);
        from = Number.isFinite(ratio) && ratio > 0 ? ratio : 1;
      } else {
        const ratio = (paperRef.current?.offsetHeight ?? 0) / Math.min(canvasRef.current?.clientHeight ?? 0, 680);
        from = Number.isFinite(ratio) && ratio > 0 ? ratio : 1;
      }
    } else if (zoom === 'page') {
      // Stepping in from whole-receipt overview jumps straight to comfortable 100% reading width.
      setZoom(dir > 0 ? 1 : 0.5);
      return;
    } else {
      from = zoom;
    }
    setZoom(nextZoom(from, dir));
  };

  // Another document opens in the Image view, not the Text or Receipt view left from an earlier visit.
  // Layout effect: no frame of the old mode.
  useLayoutEffect(() => {
    if ((useReader.getState().views[rev]?.mode ?? 'image') !== 'image') remember(rev, { mode: 'image' });
  }, [doc.id]); // only when the document changes

  // Reopen a revision where it was left, unless a search hit chose the page.
  useEffect(() => {
    const saved = useReader.getState().views[rev];
    const app = useApp.getState();
    if (saved && saved.page !== 1 && app.page === 1 && !app.query.trim()) app.setPage(Math.min(saved.page, pages));
  }, [rev]); // only when the revision changes
  useEffect(() => remember(rev, { page: current }), [rev, current, remember]);

  // New page starts at its top; a highlight on it scrolls into view.
  useEffect(() => {
    if (canvasRef.current) canvasRef.current.scrollTop = 0;
  }, [rev, current]);
  useEffect(() => {
    const canvas = canvasRef.current;
    const paper = paperRef.current;
    const mark = paper?.querySelector<HTMLElement>('.rd-hl, .rd-evidence');
    if (canvas && paper && mark) canvas.scrollTop = paper.offsetTop + mark.offsetTop - canvas.clientHeight / 3;
  }, [view, evidence, zoom]);

  // Ctrl/Cmd + wheel zooms smoothly on the document image or receipt canvas.
  useEffect(() => {
    const el = canvasRef.current;
    if (!el || (mode !== 'image' && mode !== 'receipt')) return;
    const onWheel = (e: WheelEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.deltaY === 0) return;
      e.preventDefault();
      const now = Date.now();
      if (now - lastWheelZoom.current < 110) return;
      lastWheelZoom.current = now;
      stepZoom(e.deltaY < 0 ? 1 : -1);
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  });

  // Ctrl/Cmd+F opens find within the document instead of the webview's own find; not behind a
  // dialog, and not while typing in another field.
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (modalOpen() || (isTyping(e.target) && e.target !== findInput.current)) return;
      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'f') {
        e.preventDefault();
        setFindOpen(true);
        setFindFocus((n) => n + 1);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  useEffect(() => {
    if (findOpen) findInput.current?.select();
  }, [findOpen, findFocus]);

  const closeFind = () => {
    setFindOpen(false);
    setFindTerm('');
    setFindStatus('');
    canvasRef.current?.focus();
  };

  // ponytail: one getPage per page until a match; ask the core for match pages if documents get long.
  const findNext = async (dir: 1 | -1) => {
    const t = findDraft.trim();
    if (!t) return;
    const fresh = t !== findTerm;
    setFindTerm(t);
    setFindStatus('Searching…');
    for (let i = fresh ? 0 : 1; i < pages + (fresh ? 0 : 1); i++) {
      const p = ((((current - 1 + dir * i) % pages) + pages) % pages) + 1;
      const r = req(p, t);
      try {
        const v = await qc.fetchQuery({ queryKey: queryKeys.page(r), queryFn: () => client.getPage(r) });
        if (v.highlights.length) {
          go(p);
          setFindStatus(pages > 1 ? `Page ${p}` : 'Found');
          return;
        }
      } catch {
        // an unreadable page has no matches to show
      }
    }
    setFindStatus('No matches');
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (isTyping(e.target) || e.altKey || e.ctrlKey || e.metaKey) return;
    switch (e.key) {
      // The find bar is the topmost layer: Escape closes it before the reader.
      case 'Escape': if (!findOpen) return; closeFind(); break;
      case 'PageDown': case 'ArrowRight': go(current + 1); break;
      case 'PageUp': case 'ArrowLeft': go(current - 1); break;
      case '+': case '=': stepZoom(1); break;
      case '-': stepZoom(-1); break;
      case '0': setZoom(1); break;
      default: return;
    }
    e.preventDefault();
    e.stopPropagation();
  };

  const blocked = doc.flags.find((f) => BLOCKING.includes(f));
  const errorFlag: DocumentFlag | undefined = error
    ? isFolioError(error) && error.class === 'needsPassword' ? 'needsPassword' : 'previewUnavailable'
    : undefined;
  const cardFlag = view?.imageUrl ? undefined : (blocked ?? errorFlag);
  // A format Folio keeps but cannot draw has no pages and nothing queued: say so, not a skeleton forever.
  const noPreview = doc.pageCount === 0 && !cardFlag && !doc.flags.includes('indexing');
  const notes = doc.flags.filter((f) => f !== cardFlag);
  const marks = evidence?.filter((e) => e.page === current && e.rect) ?? [];
  const numericZoom = typeof zoom === 'number' ? zoom : 1;
  const paperStyle = { '--rd-aspect': aspect, '--rd-zoom': numericZoom } as CSSProperties;
  const fitAttr = zoom === 'width' ? 'width' : zoom === 'page' ? 'page' : undefined;
  const zoomLabel = zoom === 'width' ? 'Width' : zoom === 'page' ? 'Whole' : `${Math.round(zoom * 100)}%`;

  return (
    <div className="rd" onKeyDown={onKeyDown}>
      <div className="rd-bar">
        <div className="grow trunc">
          <h2 className="rd-title">{doc.title}</h2>
          <span className="rd-orig mono">{doc.originalFilename}</span>
        </div>
        {hasTextToggle && (
          <div className="rd-mode-seg" role="tablist" aria-label="View mode">
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'image'}
              className={`rd-mode-tab${mode === 'image' ? ' is-active' : ''}`}
              onClick={() => setMode('image')}
            >
              Image
            </button>
            {hasReceiptTab && (
              <button
                type="button"
                role="tab"
                aria-selected={mode === 'receipt'}
                className={`rd-mode-tab${mode === 'receipt' ? ' is-active' : ''}`}
                onClick={() => setMode('receipt')}
              >
                Receipt
              </button>
            )}
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'text'}
              className={`rd-mode-tab${mode === 'text' ? ' is-active' : ''}`}
              onClick={() => setMode('text')}
            >
              {structuredReceipt ? 'Items' : 'Text'}
            </button>
          </div>
        )}
        {canParseAsReceipt && (
          <Button
            className="rd-parse-btn"
            disabled={parsingReceipt}
            onClick={() => void parseAsReceipt()}
          >
            {parsingReceipt ? 'Reading…' : 'Read as receipt'}
          </Button>
        )}
        {doc.reviewState === 'inbox' && <span className="rd-badge">Needs review</span>}
        <IconButton
          icon="star"
          label="Star"
          className="rd-star"
          active={doc.starred}
          filled={doc.starred}
          onClick={() =>
            void update(doc, [{ op: 'setStarred', starred: !doc.starred }], doc.starred ? `Removed star from “${doc.title}”` : `Starred “${doc.title}”`)
          }
        />
        <IconButton icon="panel" label="Inspector" active={inspectorOpen} onClick={toggleInspector} />
        {readerOpen && <IconButton icon="close" label="Close reader" onClick={closeReader} />}
      </div>

      {notes.length > 0 && (
        <div className="rd-notes">
          {notes.map((f) => <Recovery key={f} flag={f} doc={doc} />)}
        </div>
      )}

      <div className="rd-stage">
        <div className={`rd-canvas${mode === 'text' ? ' is-text' : mode === 'receipt' ? ' is-receipt' : ''}`} ref={canvasRef} tabIndex={0} role="region" aria-label={`Page ${current} of ${pages}`}>
          {mode === 'receipt' && receiptSvg && receiptSvgUrl ? (
            <div className="rd-receipt-stage">
              <div className="rd-receipt-bar">
                <span className="rd-receipt-meta">
                  {receiptParserLabel(savedReceipt?.parser)}
                </span>
                <Button
                  className="rd-ledger-btn"
                  disabled={parsingReceipt}
                  onClick={() => void parseAsReceipt()}
                >
                  {parsingReceipt
                    ? 'Reading…'
                    : readByAi(savedReceipt?.parser)
                      ? 'Read again'
                      : 'Read with AI'}
                </Button>
              </div>
              <div
                className="rd-paper"
                ref={paperRef}
                style={{ '--rd-aspect': receiptSvg.width / receiptSvg.height, '--rd-zoom': numericZoom } as CSSProperties}
                data-tall="true"
                data-fit={fitAttr}
              >
                <img src={receiptSvgUrl} alt={`Receipt view of ${doc.title}`} draggable={false} />
              </div>
            </div>
          ) : mode === 'text' && (extractedText || structuredReceipt) ? (
            structuredReceipt ? (
              <ReceiptItemsView
                doc={doc}
                receipt={structuredReceipt}
                rawText={extractedText ?? savedReceipt?.rawText ?? ''}
                highlightTerm={term}
                parser={savedReceipt?.parser ?? null}
                parsingAi={parsingReceipt}
                onParseWithAi={!doc.hasSourceScan ? () => void parseAsReceipt() : undefined}
              />
            ) : (
              <ExtractedTextView
                text={extractedText ?? ''}
                highlightTerm={term}
                canParseReceipt={canParseAsReceipt}
                parsingReceipt={parsingReceipt}
                onParseReceipt={() => void parseAsReceipt()}
              />
            )
          ) : view?.imageUrl ? (
            <div
              className="rd-paper"
              ref={paperRef}
              style={paperStyle}
              data-tall={isTall ? 'true' : undefined}
              data-fit={fitAttr}
            >
              <img src={view.imageUrl} alt={`Page ${view.page} of ${doc.title}`} draggable={false} />
              {view.highlights.map((r, i) => <span key={`h${i}`} className="rd-hl paper-highlight" style={rectStyle(r)} />)}
              {marks.map((e, i) => <span key={`e${i}`} className="rd-evidence" style={rectStyle(e.rect!)} />)}
              {view.textBoxes.length > 0 && (
                // ponytail: words joined by spaces, line breaks lost on copy; group boxes into lines if users copy paragraphs.
                <div className="rd-text">
                  {view.textBoxes.map((b, i) => (
                    <span key={i} style={{ ...rectStyle(b.rect), fontSize: `${b.rect.h * 85}cqh` }}>{b.text} </span>
                  ))}
                </div>
              )}
            </div>
          ) : view?.text != null && !cardFlag ? (
            <div className="rd-paper rd-plain" ref={paperRef} style={paperStyle} data-fit={fitAttr}>
              <pre className="rd-plain-text">
                <Highlight text={view.text} offsets={termOffsets(view.text, term)} />
              </pre>
            </div>
          ) : cardFlag ? (
            <Recovery flag={cardFlag} doc={doc} card retry={error ? () => void pageQuery.refetch() : undefined} />
          ) : noPreview ? (
            <div className="rd-recover rd-recover-card" role="group" aria-label="No preview for this format">
              <div className="grow">
                <h3 className="rd-recover-title">No preview for this format</h3>
                <p className="rd-recover-body">Open the original to view this {doc.format} file.</p>
              </div>
              <div className="rd-recover-actions">
                <Button variant="primary" onClick={() => void actions.openOriginal(doc)}>Open original</Button>
              </div>
            </div>
          ) : (
            <div className="rd-paper rd-skeleton" style={paperStyle} role="img" aria-label="Loading page" />
          )}
        </div>

        {findOpen && (
          <form
            className="rd-find"
            role="search"
            onSubmit={(e) => {
              e.preventDefault();
              void findNext(1);
            }}
          >
            <Icon name="search" size={14} />
            <input
              ref={findInput}
              className="grow"
              value={findDraft}
              placeholder="Find in document"
              aria-label="Find in document"
              onChange={(e) => setFindDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  e.preventDefault();
                  e.stopPropagation();
                  closeFind();
                } else if (e.key === 'Enter' && e.shiftKey) {
                  e.preventDefault();
                  void findNext(-1);
                }
              }}
            />
            <span className="rd-find-status" aria-live="polite">{findStatus}</span>
            <IconButton icon="left" label="Previous match" size={14} onClick={() => void findNext(-1)} />
            <IconButton icon="right" label="Next match" size={14} type="submit" />
            <IconButton icon="close" label="Close find" size={14} onClick={closeFind} />
          </form>
        )}

        <div className="rd-dock" role="group" aria-label="Page controls">
          <IconButton icon="left" label="Previous page" size={14} disabled={current <= 1} onClick={() => go(current - 1)} />
          <PageJump current={current} pages={pages} go={go} />
          <IconButton icon="right" label="Next page" size={14} disabled={current >= pages} onClick={() => go(current + 1)} />
          {(mode === 'image' || mode === 'receipt') && (
            <>
              <span className="rd-dock-sep" />
              <IconButton icon="zoomOut" label="Zoom out" size={14} onClick={() => stepZoom(-1)} />
              <button
                type="button"
                className="rd-zoom-readout mono"
                title="Reset zoom to 100%"
                aria-label={`Zoom ${zoomLabel}, reset to 100%`}
                onClick={() => setZoom(1)}
              >
                {zoomLabel}
              </button>
              <IconButton icon="zoom" label="Zoom in" size={14} onClick={() => stepZoom(1)} />
              <IconButton icon="fitWidth" label="Fit width" size={14} active={zoom === 'width'} onClick={() => setZoom(zoom === 'width' ? 1 : 'width')} />
              {activeIsTall && (
                <IconButton
                  icon="fitPage"
                  label="Fit whole receipt"
                  size={14}
                  active={zoom === 'page'}
                  onClick={() => setZoom(zoom === 'page' ? 1 : 'page')}
                />
              )}
            </>
          )}
          <span className="rd-dock-sep" />
          <IconButton
            icon="search"
            label="Find"
            size={14}
            active={findOpen}
            onClick={() => (findOpen ? closeFind() : (setFindOpen(true), setFindFocus((n) => n + 1)))}
          />
        </div>
      </div>
      <p className="sr-only" aria-live="polite">Page {current} of {pages}</p>
    </div>
  );
}

function Recovery({ flag, doc, card, retry }: { flag: DocumentFlag; doc: DocumentRecord; card?: boolean; retry?: () => void }) {
  const r = RECOVERY[flag];
  const list: Action[] = retry ? [['Try again', retry], ...r.actions.filter(([label]) => label !== 'Try again')] : r.actions;
  return (
    <div className={card ? 'rd-recover rd-recover-card' : 'rd-recover'} role="group" aria-label={r.title}>
      <div className="grow">
        <h3 className="rd-recover-title">{r.title}</h3>
        <p className="rd-recover-body">{r.body}</p>
      </div>
      <div className="rd-recover-actions">
        {list.map(([label, run], i) => (
          <Button key={label} variant={card && i === 0 ? 'primary' : 'outline'} onClick={() => run(doc)}>
            {label}
          </Button>
        ))}
      </div>
    </div>
  );
}

/** "2 / 2"; click to type a page number. */
function PageJump({ current, pages, go }: { current: number; pages: number; go: (p: number) => void }) {
  const [editing, setEditing] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const was = useRef(false);
  useEffect(() => {
    if (was.current && !editing) button.current?.focus();
    was.current = editing;
  }, [editing]);

  if (!editing) {
    return (
      <button ref={button} type="button" className="rd-page mono" title="Go to page" onClick={() => setEditing(true)}>
        {current} / {pages}
      </button>
    );
  }
  return (
    <input
      className="rd-page-input mono"
      type="number"
      min={1}
      max={pages}
      defaultValue={current}
      autoFocus
      aria-label={`Go to page, 1 to ${pages}`}
      onFocus={(e) => e.currentTarget.select()}
      onBlur={() => setEditing(false)}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          // Focus goes back to the "2 / 2" button; without this the Enter's keypress lands on it
          // and opens the field again.
          e.preventDefault();
          const n = Math.round(Number(e.currentTarget.value));
          if (n) go(n);
          setEditing(false);
        } else if (e.key === 'Escape') {
          e.stopPropagation();
          setEditing(false);
        }
      }}
    />
  );
}
