import { useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { useApp } from '../app/state';
import { queryKeys, useCatalog, useClient, useSidebar, type JobFailure, type JobProgress, type JobStage } from '../client';
import { Button, Icon, IconButton } from '../ui';
import { bindClient, errorText, previewDropped, toast, useImport } from './actions';
import { BackupRow, useBackupIndicator } from './BackupProgressRow';
import { PreviewDialog } from './ImportDialog';
import { MailRow, mailAnnouncement, useMailIndicator } from './MailProgress';
import { PasswordDialog } from './PasswordDialog';
import { PhoneCaptureDialog } from './PhoneCaptureDialog';
import { QUICK_IMPORT_LIMIT, setDraggingPaths, setShiftHeld, useQuickImport } from './quickImport';
import { ReceiptScanDialog } from './ReceiptScanDialog';
import { ScanDialog } from './ScanDialog';
import './import.css';

/**
 * Import surfaces outside the library view: the window-wide drop target, the open import or
 * recovery dialog, and the progress row with pause, cancel and the failure list.
 */
export function ImportHost() {
  const client = useClient();
  const catalog = useCatalog();
  const flow = useImport((s) => s.flow);
  const scope = useApp((s) => s.scope);
  const draggingPaths = useQuickImport((s) => s.draggingPaths);
  const shiftHeld = useQuickImport((s) => s.shiftHeld);

  useEffect(() => bindClient(client), [client]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => setShiftHeld(e.shiftKey);
    const onBlur = () => setShiftHeld(false);
    window.addEventListener('keydown', onKey);
    window.addEventListener('keyup', onKey);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('keyup', onKey);
      window.removeEventListener('blur', onBlur);
    };
  }, []);
  useEffect(
    () =>
      client.onFileDrop((e) => {
        setDraggingPaths(e.type === 'enter' ? e.paths : null);
        if (e.type === 'drop') previewDropped(e.paths, { forceDialog: useQuickImport.getState().shiftHeld });
      }),
    [client],
  );

  const dragging = draggingPaths !== null;
  const count = draggingPaths?.length ?? 0;
  const quickCapable = !flow && !shiftHeld && count > 0 && count <= QUICK_IMPORT_LIMIT;
  // In Inbox, the inline Inbox Drop Strip illuminates directly instead of a full-screen curtain.
  const handledInline = dragging && scope.kind === 'inbox' && quickCapable;
  const showOverlay = dragging && !handledInline;
  const folderName = scope.kind === 'folder' ? catalog.folders.get(scope.id)?.name : undefined;
  const quickInFolder = showOverlay && scope.kind === 'folder' && quickCapable;

  return (
    <>
      <Progress />
      {flow?.step === 'preview' && <PreviewDialog key={flow.id} flow={flow} />}
      {flow?.step === 'scan' && <ScanDialog key={flow.id} flow={flow} />}
      {flow?.step === 'receipt' && <ReceiptScanDialog key={flow.id} flow={flow} />}
      {flow?.step === 'password' && <PasswordDialog key={flow.id} flow={flow} />}
      {flow?.step === 'phone' && <PhoneCaptureDialog key={flow.id} />}
      {showOverlay && (
        <div className="imp-drop" aria-hidden="true">
          <div className="imp-drop-card">
            <Icon name={quickInFolder ? 'upload' : 'plus'} size={22} />
            <p className="imp-drop-text">
              {quickInFolder
                ? `Add ${count === 1 ? '1 file' : `${count} files`} to ${folderName ? `“${folderName}”` : 'this folder'}`
                : shiftHeld
                  ? 'Drop to review before adding'
                  : 'Drop to add to library'}
            </p>
            {quickInFolder && <p className="imp-drop-sub">Hold Shift to review first</p>}
          </div>
        </div>
      )}
    </>
  );
}

const STAGE: Record<JobStage, [doing: string, failed: string]> = {
  import: ['Importing', 'Could not import the file'],
  extract: ['Reading text', 'Could not read the text'],
  ocr: ['Recognizing text', 'Text recognition failed'],
  thumbnail: ['Drawing previews', 'Could not draw the preview'],
  index: ['Indexing', 'Could not add it to search'],
  suggest: ['Preparing suggestions', 'Could not prepare suggestions'],
};

const needs = (n: number) => `${n} ${n === 1 ? 'needs' : 'need'} attention`;
const needsFull = (n: number) => `${n} ${n === 1 ? 'document needs' : 'documents need'} attention`;

/**
 * One row docked over the sidebar's status footer, so it never covers documents. It appears only
 * while there is work, failures or no space, and expands upward into details. A mail import adds
 * its own row above it.
 */
function Progress() {
  const client = useClient();
  const status = useSidebar().data?.status;
  // Pushed by core events (see ClientProvider); never fetched.
  const { data: job } = useQuery<JobProgress | null>({ queryKey: queryKeys.jobProgress, queryFn: () => null, enabled: false });
  const lastBatch = useImport((s) => s.batchId);
  const [open, setOpen] = useState(false);
  const section = useRef<HTMLElement>(null);

  const failed = status?.failedJobs ?? 0;
  const pending = status?.pendingJobs ?? 0;
  const running = !!job && job.done + job.failed < job.total;
  const working = running || pending > 0;
  const paused = !!status?.processingPaused;
  const noSpace = !!status?.lowDiskSpace;
  const mail = useMailIndicator();
  const backup = useBackupIndicator();
  const files = working || failed > 0 || noSpace;
  const visible = files || !!mail.progress || !!backup.run;
  const batchId = (running && job?.batchId) || lastBatch;

  const phase = noSpace ? 'space' : working ? (paused ? 'paused' : 'working') : failed ? 'failed' : 'idle';
  const announcement = useAnnouncement(phase, failed);

  const failures = useQuery({
    queryKey: ['jobFailures', failed],
    queryFn: () => client.listFailures(),
    enabled: open && failed > 0,
  });

  useEffect(() => {
    if (!visible) setOpen(false);
  }, [visible]);

  // Reserve room under the expanded sidebar footer so this docked bar never overlaps Organize taxonomy or Trash.
  useEffect(() => {
    const root = document.documentElement;
    if (!visible) {
      root.style.removeProperty('--h-progress');
      return;
    }
    const el = section.current;
    if (!el) return;
    const sync = () => root.style.setProperty('--h-progress', `${el.offsetHeight}px`);
    sync();
    if (typeof ResizeObserver === 'undefined') {
      return () => root.style.removeProperty('--h-progress');
    }
    const ro = new ResizeObserver(sync);
    ro.observe(el);
    return () => {
      ro.disconnect();
      root.style.removeProperty('--h-progress');
    };
  }, [visible]);

  const run = (what: string, action: () => Promise<unknown>) => action().catch((e) => toast(errorText(what, e)));
  const setPaused = (p: boolean) => run(p ? 'Could not pause' : 'Could not resume', () => client.setProcessingPaused(p));
  const cancel = () =>
    run('Could not cancel', async () => {
      await client.cancelImport(batchId!);
      toast('Canceled the remaining files');
    });
  const retry = (ids?: string[]) =>
    run('Could not try again', async () => {
      const n = await client.retryFailed({ documentIds: ids });
      toast(n ? `Trying ${n === 1 ? '1 document' : `${n} documents`} again` : 'Nothing to try again');
      void failures.refetch();
    });

  let title = needs(failed);
  let count = '';
  if (noSpace) title = 'Out of space · imports paused';
  else if (working) {
    title = paused ? 'Paused' : running ? STAGE[job!.stage][0] : 'Processing';
    count = running ? `${job!.done} of ${job!.total}` : `${pending} left`;
  }

  return (
    <>
      <p className="sr-only" role="status" aria-live="polite">{announcement}</p>
      <p className="sr-only" aria-live="polite">{mailAnnouncement(mail.progress)}</p>
      {visible && (
        <section
          ref={section}
          className="imp-progress"
          aria-label="Import progress"
          data-open={open || undefined}
          onKeyDown={(e) => {
            if (e.key === 'Escape' && open) {
              e.stopPropagation();
              setOpen(false);
              section.current?.querySelector<HTMLElement>('.imp-toggle')?.focus();
            }
          }}
        >
          {open && (
            <div className="imp-panel" id="imp-panel">
              {noSpace && (
                <div className="imp-panel-block">
                  <p>The library drive is almost full. Imports resume when there is room.</p>
                  <Button icon="folder" onClick={() => void run('Could not open the folder', () => client.revealLibraryFolder())}>
                    Show library folder
                  </Button>
                </div>
              )}
              {working && batchId && (
                <div className="imp-panel-block">
                  <p>Cancel stops only the files not yet imported. Documents already added stay.</p>
                  <Button onClick={() => void cancel()}>Cancel remaining</Button>
                </div>
              )}
              {failed > 0 && (
                <div className="imp-panel-block">
                  <div className="flex">
                    <p className="imp-panel-title grow">{needsFull(failed)}</p>
                    {failed > 1 && <Button icon="refresh" onClick={() => void retry()}>Try all again</Button>}
                  </div>
                  {failures.isPending && <p className="subtle">Loading…</p>}
                  {failures.isError && <p className="imp-error">{errorText('Could not load the list', failures.error)}</p>}
                  <ul className="imp-failures">
                    {failures.data?.map((f) => <Failure key={`${f.documentId}-${f.stage}-${f.page}`} failure={f} onRetry={() => void retry([f.documentId])} />)}
                  </ul>
                </div>
              )}
            </div>
          )}
          {backup.run && <BackupRow run={backup.run} dismiss={backup.dismiss} />}
          {mail.progress && <MailRow progress={mail.progress} dismiss={mail.dismiss} />}
          {files && (
          <div className="imp-row">
            <span className={`imp-dot is-${phase}`} aria-hidden="true" />
            <div className="grow">
              <p className="imp-row-title trunc">{title}</p>
              {count && (
                <p className="imp-row-sub trunc">
                  <span className="mono">{count}</span>
                  {failed > 0 && <span className="imp-warn"> · {failed} failed</span>}
                </p>
              )}
              {working && !noSpace && (
                <progress className="imp-bar" aria-label="Progress" max={running ? job!.total : undefined} value={running ? job!.done : undefined} />
              )}
            </div>
            {working && !noSpace && (
              <IconButton
                icon={paused ? 'play' : 'pause'}
                label={paused ? 'Resume processing' : 'Pause processing'}
                size={14}
                onClick={() => void setPaused(!paused)}
              />
            )}
            <IconButton
              icon="left"
              className="imp-toggle"
              label={open ? 'Hide details' : 'Show details'}
              size={14}
              aria-expanded={open}
              aria-controls={open ? 'imp-panel' : undefined}
              onClick={() => setOpen(!open)}
            />
          </div>
          )}
        </section>
      )}
    </>
  );
}

function Failure({ failure: f, onRetry }: { failure: JobFailure; onRetry: () => void }) {
  const what = `${STAGE[f.stage][1]}${f.page ? ` on page ${f.page}` : ''}`;
  return (
    <li className="imp-failure">
      <div className="grow">
        <p className="imp-failure-title trunc" title={f.title}>{f.title}</p>
        <p className="imp-failure-what">{what}</p>
        <p className="imp-failure-msg trunc" title={f.message}>
          {f.message}
          {f.attempts > 1 && ` · ${f.attempts} attempts`}
        </p>
      </div>
      <Button onClick={onRetry} aria-label={`Try ${f.title} again`}>Try again</Button>
      <Button onClick={() => useApp.getState().open(f.documentId, f.page ?? 1)} aria-label={`Open ${f.title}`}>Open</Button>
    </li>
  );
}

/** Speaks phase changes only (started, paused, finished, failures), never each count. */
function useAnnouncement(phase: string, failed: number): string {
  const [text, setText] = useState('');
  const last = useRef('idle');
  useEffect(() => {
    const from = last.current;
    last.current = phase;
    if (phase === from && phase !== 'failed') return;
    const say: Record<string, string> = {
      working: from === 'paused' ? 'Processing resumed' : 'Importing in the background',
      paused: 'Processing paused',
      space: 'Out of space. Imports paused.',
      failed: from === 'working' || from === 'paused' ? `Processing finished. ${needs(failed)}.` : `${needs(failed)}.`,
      idle: 'Processing finished',
    };
    setText(say[phase]);
  }, [phase, failed]);
  return text;
}
