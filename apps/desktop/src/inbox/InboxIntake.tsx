import { useEffect, useState } from 'react';
import { useApp } from '../app/state';
import { useCatalog, useSettings, type DocumentRecord, type Suggestion } from '../client';
import { importClipboardImages, pasteFromClipboard, pickQuickImport, requestImport } from '../import/actions';
import {
  AUTO_COLLAPSE_MS,
  clearReadyNotice,
  dismissQuickItem,
  keepDuplicateCopy,
  QUICK_IMPORT_LIMIT,
  retryQuickItem,
  setQuickItemHovered,
  showExistingDocument,
  useQuickImport,
  type QuickImportItem,
  type QuickStageKey,
} from '../import/quickImport';
import { enterPassword } from '../reader/actions';
import type { Catalog } from '../library/items';
import { Button, CategoryPill, Icon, IconButton, isTyping, modalOpen } from '../ui';
import { InboxOrganizer } from './InboxOrganizer';
import './inboxIntake.css';

const FORMATS = ['PDF', 'JPG', 'PNG', 'WEBP', 'TIFF', 'TXT'];

function formatElapsed(ms: number): string {
  const sec = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

function isActivePhase(phase: QuickImportItem['phase']): boolean {
  return phase === 'checking' || phase === 'importing' || phase === 'thumbnail' || phase === 'extract' || phase === 'suggest';
}

interface SuggestedPreview {
  title?: string;
  category?: { name: string; color: string | null };
  folder?: string;
}

function extractSuggestedPreview(s: Suggestion | null | undefined, catalog: Catalog): SuggestedPreview | null {
  if (!s || !s.fields.length) return null;
  const out: SuggestedPreview = {};
  for (const f of s.fields) {
    if (f.change.op === 'setTitle' && f.change.title.trim()) {
      out.title = f.change.title.trim();
    } else if (f.change.op === 'setCategory') {
      if (f.change.categoryId) {
        const c = catalog.categories.get(f.change.categoryId);
        if (c) out.category = { name: c.name, color: c.color };
      } else if (f.createNames?.[0]) {
        out.category = { name: f.createNames[0], color: null };
      }
    } else if (f.change.op === 'setFolder') {
      if (f.change.folderId) {
        const folder = catalog.folders.get(f.change.folderId);
        if (folder) out.folder = folder.name;
      } else if (f.createNames?.[0]) {
        out.folder = f.createNames[0];
      }
    }
  }
  return out.title || out.category || out.folder ? out : null;
}

/**
 * Inline Inbox Quick-Drop zone + calm Live Processing Tray.
 * Focused strictly on ingestion & processing transparency (no rushed filing buttons):
 * finished items fold smoothly into the Inbox list and hand off to Organize with AI or Split review.
 */
export function InboxIntake({ emptyInbox = false }: { emptyInbox?: boolean }) {
  const view = useApp((s) => s.view);
  const scope = useApp((s) => s.scope);
  const layout = useApp((s) => s.layout);
  const selectedId = useApp((s) => s.selectedId);
  const openDoc = useApp((s) => s.open);
  const catalog = useCatalog();
  const aiProvider = useSettings().data?.ai.provider ?? 'off';
  const allItems = useQuickImport((s) => s.items);
  const waveTotal = useQuickImport((s) => s.waveTotal);
  const waveDone = useQuickImport((s) => s.waveDone);
  const readyNotice = useQuickImport((s) => s.readyNotice);
  const draggingPaths = useQuickImport((s) => s.draggingPaths);
  const shiftHeld = useQuickImport((s) => s.shiftHeld);
  const [organizing, setOrganizing] = useState(false);

  const inInbox = scope.kind === 'inbox';
  const folderId = scope.kind === 'folder' ? scope.id : null;
  const items = allItems.filter((it) => (inInbox ? it.folderId === null : folderId !== null && it.folderId === folderId));

  // Ctrl+V / Cmd+V in Inbox immediately imports, OCRs, and processes pasted clipboard images.
  useEffect(() => {
    if (!inInbox || view !== 'library') return;
    const onPaste = (e: ClipboardEvent) => {
      if (modalOpen() || isTyping(e.target)) return;
      const dt = e.clipboardData;
      if (!dt) return;
      const images: Blob[] = [];
      for (const item of Array.from(dt.items ?? [])) {
        if (item.kind === 'file' && item.type.startsWith('image/')) {
          const f = item.getAsFile();
          if (f) images.push(f);
        }
      }
      if (images.length === 0) {
        for (const f of Array.from(dt.files ?? [])) {
          if (f.type.startsWith('image/')) images.push(f);
        }
      }
      if (images.length === 0) return;
      e.preventDefault();
      void importClipboardImages(images, null);
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, [inInbox, view]);

  // Clear the "ready to organize" handoff when leaving Inbox or when Inbox becomes empty.
  useEffect(() => {
    if (!inInbox || emptyInbox) clearReadyNotice();
  }, [inInbox, emptyInbox]);

  const hasActive = items.some((it) => isActivePhase(it.phase));
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!hasActive) return;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(id);
  }, [hasActive]);

  if (!inInbox && items.length === 0) return null;

  const dragCount = draggingPaths?.length ?? 0;
  const dragActive = inInbox && !shiftHeld && dragCount > 0 && dragCount <= QUICK_IMPORT_LIMIT;
  const activeCount = items.filter((it) => isActivePhase(it.phase)).length;
  const settleCount = items.filter((it) => it.phase !== 'collapsing').length;
  const showHero = inInbox && emptyInbox && items.length === 0;
  const showReadyBar = inInbox && !emptyInbox && items.length === 0 && !!readyNotice && readyNotice.count > 0;
  const stages: QuickStageKey[] = aiProvider !== 'off' ? ['import', 'thumbnail', 'extract', 'suggest'] : ['import', 'thumbnail', 'extract'];
  const compact = layout === 'split' && selectedId !== null;
  const showWaveProgress = waveTotal > 1 && activeCount > 0;
  const wavePct = waveTotal > 0 ? Math.min(100, Math.round((waveDone / waveTotal) * 100)) : 0;

  return (
    <section
      className={`qi-section${showHero ? ' is-hero' : ''}${compact ? ' is-compact' : ''}`}
      aria-label={inInbox ? 'Inbox quick import' : 'Folder quick import'}
    >
      {inInbox && (
        showHero ? (
          <div className={`qi-hero${dragActive ? ' is-drag' : ''}`}>
            <button
              type="button"
              className="qi-hero-drop"
              onClick={() => void pickQuickImport(null)}
              aria-label="Drop files here or choose files to quick-import into Inbox"
            >
              <span className="qi-hero-art" aria-hidden="true">
                <span className="qi-sheet qi-sheet-back" />
                <span className="qi-sheet qi-sheet-mid" />
                <span className="qi-sheet qi-sheet-front">
                  <span className="qi-sheet-line w1" />
                  <span className="qi-sheet-line w2" />
                  <span className="qi-sheet-line w3" />
                  <span className="qi-sheet-beam" />
                </span>
                <span className="qi-hero-tray">
                  <Icon name="upload" size={16} />
                </span>
              </span>
              <span className="qi-hero-title">
                {dragActive
                  ? `Release to quick-import ${dragCount === 1 ? '1 file' : `${dragCount} files`}`
                  : 'Drop files into your Inbox'}
              </span>
              <span className="qi-hero-sub">
                {dragActive
                  ? 'Imports instantly with live preview, text reading, and filing suggestions.'
                  : 'Drop files or press Ctrl+V to paste an image — imports, reads text, and suggests filing right here.'}
              </span>
              <span className="qi-formats mono" aria-hidden="true">
                {FORMATS.join(' · ')}
              </span>
            </button>
            <div className="qi-hero-actions">
              <Button variant="primary" icon="upload" onClick={() => void pickQuickImport(null)}>
                Choose files
              </Button>
              <Button icon="clipboard" onClick={() => void pasteFromClipboard(null)}>
                Paste image
              </Button>
              <Button icon="scan" onClick={() => requestImport('scan')}>
                Scan document
              </Button>
            </div>
          </div>
        ) : (
          <div className="qi-strip-row">
            <button
              type="button"
              className={`qi-strip${dragActive ? ' is-drag' : ''}`}
              onClick={() => void pickQuickImport(null)}
              aria-label="Drop files for instant import or click to choose files"
            >
              <span className="qi-strip-icon" aria-hidden="true">
                <Icon name="upload" size={compact ? 14 : 15} />
              </span>
              <span className="qi-strip-text">
                <span className="qi-strip-title trunc">
                  {dragActive
                    ? `Release to quick-import ${dragCount === 1 ? '1 file' : `${dragCount} files`}`
                    : compact
                      ? 'Drop, browse, or Ctrl+V'
                      : 'Drop PDFs or images here for instant import'}
                </span>
                {!compact && (
                  <span className="qi-strip-sub trunc">
                    {dragActive
                      ? 'Copies into Inbox and runs preview, OCR, and filing right here.'
                      : 'Press Ctrl+V to paste an image · drop up to 10 loose files, or hold Shift for batch dialog.'}
                  </span>
                )}
              </span>
              {!compact && (
                dragActive ? (
                  <span className="qi-strip-badge mono">{dragCount === 1 ? '1 file' : `${dragCount} files`}</span>
                ) : (
                  <span className="qi-strip-formats mono" aria-hidden="true">
                    {FORMATS.join(' · ')}
                  </span>
                )
              )}
            </button>
            <Button
              icon="clipboard"
              className="qi-paste-btn"
              title="Paste image from clipboard (Ctrl+V)"
              aria-label="Paste image from clipboard"
              onClick={() => void pasteFromClipboard(null)}
            >
              {compact ? '' : 'Paste'}
            </Button>
          </div>
        )
      )}

      {/* Calm handoff after quick-drop files finish and collapse into Inbox */}
      {showReadyBar && readyNotice && (
        <div className="qi-ready-bar" role="status">
          <span className="qi-ready-dot" aria-hidden="true">
            <Icon name="check" size={11} />
          </span>
          <span className="qi-ready-text trunc">
            {readyNotice.count === 1
              ? '1 new file ready in Inbox'
              : `${readyNotice.count} new files ready in Inbox`}
          </span>
          <div className="qi-ready-actions">
            {readyNotice.count === 1 && readyNotice.lastDocumentId && (
              <Button
                className="qi-btn"
                onClick={() => {
                  openDoc(readyNotice.lastDocumentId!);
                  clearReadyNotice();
                }}
              >
                Review
              </Button>
            )}
            <Button
              variant={readyNotice.count > 1 ? 'accent' : 'outline'}
              icon="spark"
              className="qi-btn"
              onClick={() => {
                clearReadyNotice();
                setOrganizing(true);
              }}
            >
              Organize with AI
            </Button>
            <IconButton
              icon="close"
              size={12}
              label="Dismiss ready notice"
              className="qi-dismiss"
              onClick={clearReadyNotice}
            />
          </div>
        </div>
      )}

      {items.length > 0 && (
        <div className="qi-tray" role="region" aria-label="Incoming files">
          <div className="qi-tray-head">
            <span className={`qi-beacon${activeCount > 0 ? ' is-live' : ''}`} aria-hidden="true" />
            <span className="qi-tray-label">
              {showWaveProgress
                ? `Processing ${Math.min(waveDone + 1, waveTotal)} of ${waveTotal} files`
                : activeCount > 0
                  ? `Processing ${activeCount === 1 ? '1 file' : `${activeCount} files`}`
                  : settleCount === 1
                    ? 'Added to Inbox'
                    : `${settleCount} items`}
            </span>
            {showWaveProgress && waveDone > 0 && (
              <span className="qi-wave-done mono">{waveDone} ready</span>
            )}
            {activeCount === 0 && items.some((it) => it.phase === 'duplicate' || it.phase === 'error' || it.phase === 'locked') && (
              <button
                type="button"
                className="qi-clear"
                onClick={() => items.forEach((it) => dismissQuickItem(it.key))}
              >
                Clear
              </button>
            )}
          </div>
          {showWaveProgress && (
            <div className="qi-wave-bar" aria-hidden="true">
              <div className="qi-wave-fill" style={{ width: `${Math.max(8, wavePct)}%` }} />
            </div>
          )}
          <ul className="qi-list">
            {items.map((item, idx) => (
              <IntakeCard
                key={item.key}
                item={item}
                index={idx}
                now={now}
                stages={stages}
                catalog={catalog}
                compact={compact}
              />
            ))}
          </ul>
        </div>
      )}

      {organizing && <InboxOrganizer onClose={() => setOrganizing(false)} />}
    </section>
  );
}

interface IntakeCardProps {
  item: QuickImportItem;
  index: number;
  now: number;
  stages: QuickStageKey[];
  catalog: Catalog;
  compact: boolean;
}

function IntakeCard({ item, index, now, stages, catalog, compact }: IntakeCardProps) {
  const hideThumbnails = useSettings().data?.hideThumbnails;
  const openDoc = useApp((s) => s.open);

  const active = isActivePhase(item.phase);
  const elapsedMs = (item.finishedAt ?? now) - item.startedAt;
  const thumbUrl = !hideThumbnails && item.doc?.thumbnailUrl && !item.doc.flags.includes('previewUnavailable') ? item.doc.thumbnailUrl : null;
  const suggested = extractSuggestedPreview(item.suggestion, catalog);

  const displayTitle = item.doc?.title ?? item.filename;
  const showSuggestedTitle = item.phase === 'done' && !!suggested?.title && suggested.title !== displayTitle;
  const scanning = item.phase === 'extract';
  const analyzing = item.phase === 'suggest';
  const canOpen = !!item.documentId || !!item.existingDocumentId;
  const targetDocId = item.documentId ?? item.existingDocumentId ?? null;
  const hasBlockerAction =
    (item.phase === 'duplicate' && !!item.existingDocumentId) ||
    (item.phase === 'locked' && !!item.doc) ||
    (item.phase === 'error' && !!item.documentId);

  const activeStageIdx = stageIndex(item.phase, stages);

  return (
    <li
      className={`qi-card-wrap${item.phase === 'collapsing' ? ' is-collapsing' : ''}`}
      style={{ '--qi-stagger': `${Math.min(index, 5) * 45}ms` } as React.CSSProperties}
      onMouseEnter={() => setQuickItemHovered(item.key, true)}
      onMouseLeave={() => setQuickItemHovered(item.key, false)}
      onFocus={() => setQuickItemHovered(item.key, true)}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
          setQuickItemHovered(item.key, false);
        }
      }}
    >
      <div className="qi-card-inner">
        <div className={`qi-card is-${item.phase}`}>
          {/* Miniature tactile document cover with live archival scanner beam */}
          <span className={`qi-thumb${thumbUrl ? ' has-img' : ''}${scanning ? ' is-scanning' : ''}${analyzing ? ' is-analyzing' : ''}`} aria-hidden="true">
            {thumbUrl ? (
              <img src={thumbUrl} alt="" className="qi-thumb-img" decoding="async" draggable={false} />
            ) : (
              <span className="qi-thumb-placeholder">
                <span className="qi-ph-line l1" />
                <span className="qi-ph-line l2" />
                <span className="qi-ph-line l3" />
                <span className="qi-ph-ext mono">{item.format}</span>
              </span>
            )}
            {scanning && <span className="qi-scan-beam" />}
            {analyzing && <span className="qi-ai-sheen" />}
            <StageSeal phase={item.phase} />
          </span>

          {/* Title, stage pill, read-only AI preview, and 4-segment micro-pipeline rail */}
          <div className="qi-main">
            <div className="qi-top">
              {canOpen && targetDocId ? (
                <button
                  type="button"
                  className="qi-title-btn trunc"
                  onClick={() => {
                    if (item.phase === 'duplicate' && item.existingDocumentId) {
                      void showExistingDocument(item.key);
                    } else {
                      openDoc(targetDocId);
                    }
                  }}
                  title={displayTitle}
                >
                  {displayTitle}
                </button>
              ) : (
                <span className="qi-title trunc" title={displayTitle}>
                  {displayTitle}
                </span>
              )}
              <span className={`qi-pill is-${item.phase}`}>
                {analyzing && <Icon name="spark" size={11} />}
                {item.stageLabel}
              </span>
            </div>

            {/* Calm read-only preview of detected filing (no rushed decision buttons) */}
            {item.phase === 'done' && (showSuggestedTitle || suggested?.category || suggested?.folder) && (
              <div className="qi-filing">
                {showSuggestedTitle && (
                  <span className="qi-suggest-title trunc">
                    <Icon name="spark" size={11} />
                    <span className="trunc">{suggested!.title}</span>
                  </span>
                )}
                {suggested?.category && <CategoryPill name={suggested.category.name} color={suggested.category.color} />}
                {suggested?.folder && (
                  <span className="qi-folder-chip">
                    <Icon name="folder" size={11} />
                    <span className="trunc">{suggested.folder}</span>
                  </span>
                )}
              </div>
            )}

            {/* Micro-pipeline rail + real telemetry from folio-core */}
            <div className="qi-meta">
              {(active || item.phase === 'done') && (
                <span className="qi-rail" aria-hidden="true">
                  {stages.map((st, i) => {
                    const done = item.phase === 'done' || !!item.completed[st] || i < activeStageIdx;
                    const current = active && i === activeStageIdx;
                    return (
                      <span
                        key={st}
                        className={`qi-seg${done ? ' is-done' : ''}${current ? ' is-active' : ''}`}
                      />
                    );
                  })}
                </span>
              )}
              {item.telemetry && <span className="qi-telemetry mono trunc" title={item.telemetry}>{item.telemetry}</span>}
            </div>
          </div>

          {/* Right column: elapsed timer + blocker-only actions (duplicates, locked PDFs, errors) */}
          <div className="qi-aside">
            {!compact && <span className="qi-timer mono">{formatElapsed(elapsedMs)}</span>}
            {(hasBlockerAction || (!active && item.phase !== 'done')) && (
              <div className="qi-actions">
                {item.phase === 'duplicate' && item.existingDocumentId && (
                  <>
                    <Button className="qi-btn" onClick={() => void showExistingDocument(item.key)}>
                      Show existing
                    </Button>
                    <Button className="qi-btn" onClick={() => void keepDuplicateCopy(item.key)}>
                      Keep copy
                    </Button>
                  </>
                )}
                {item.phase === 'locked' && item.doc && (
                  <Button
                    variant="primary"
                    icon="lock"
                    className="qi-btn"
                    onClick={() => enterPassword(item.doc as DocumentRecord)}
                  >
                    Unlock
                  </Button>
                )}
                {item.phase === 'error' && item.documentId && (
                  <Button className="qi-btn" icon="refresh" onClick={() => void retryQuickItem(item.key)}>
                    Retry
                  </Button>
                )}
                <IconButton
                  icon="close"
                  size={12}
                  label={`Dismiss ${item.filename}`}
                  className="qi-dismiss"
                  onClick={() => dismissQuickItem(item.key)}
                />
              </div>
            )}
          </div>

          {/* Subtle auto-collapse hairline (pauses while hovered or focused) */}
          {(item.phase === 'done' || item.phase === 'skipped') && (
            <span
              className="qi-countdown"
              style={{ '--qi-ttl': `${item.phase === 'skipped' ? 4000 : AUTO_COLLAPSE_MS}ms` } as React.CSSProperties}
              aria-hidden="true"
            />
          )}
        </div>
      </div>
    </li>
  );
}

function StageSeal({ phase }: { phase: QuickImportItem['phase'] }) {
  if (isActivePhase(phase)) {
    return (
      <span className="qi-seal is-busy">
        <svg className="qi-ring" viewBox="0 0 18 18" width="14" height="14">
          <circle className="qi-ring-track" cx="9" cy="9" r="6.5" />
          <circle className="qi-ring-arc" cx="9" cy="9" r="6.5" />
        </svg>
      </span>
    );
  }
  if (phase === 'done' || phase === 'collapsing') {
    return (
      <span className="qi-seal is-ok">
        <svg className="qi-check" viewBox="0 0 16 16" width="11" height="11">
          <path d="M3.5 8.5l3 3 6-6.5" />
        </svg>
      </span>
    );
  }
  if (phase === 'locked') {
    return (
      <span className="qi-seal is-warn">
        <Icon name="lock" size={9} />
      </span>
    );
  }
  if (phase === 'duplicate' || phase === 'error') {
    return (
      <span className="qi-seal is-warn">
        <Icon name="alert" size={9} />
      </span>
    );
  }
  return (
    <span className="qi-seal is-muted">
      <Icon name="close" size={9} />
    </span>
  );
}

function stageIndex(phase: QuickImportItem['phase'], stages: QuickStageKey[]): number {
  if (phase === 'checking' || phase === 'importing') return 0;
  if (phase === 'thumbnail') return stages.indexOf('thumbnail');
  if (phase === 'extract') return stages.indexOf('extract');
  if (phase === 'suggest') return Math.max(0, stages.indexOf('suggest'));
  return stages.length;
}
