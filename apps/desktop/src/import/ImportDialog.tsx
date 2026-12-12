import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { useApp } from '../app/state';
import {
  isFolioError, mutationId, useClient, useSidebar,
  type DuplicatePolicy, type Folder, type FolioError, type ImportPreview, type SkipReason,
} from '../client';
import { Button, Checkbox, Dialog, Icon, OptionMenu, formatBytes } from '../ui';
import { closeFlow, pickAndPreview, toast, useImport, type Flow } from './actions';

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const fileName = (path: string) => path.split(/[\\/]/).pop() || path;

/** Add files: files or a folder. Drops skip this step. */
export function ChooseDialog({ flow }: { flow: Extract<Flow, { step: 'choose' }> }) {
  return (
    <Dialog title="Add to your library" onClose={closeFlow}>
      <div className="imp-choose">
        <button type="button" className="imp-choice" onClick={() => void pickAndPreview('files', flow.folderId)}>
          <Icon name="plus" size={18} />
          <span className="imp-choice-title">Files…</span>
          <span className="imp-choice-text">One or more documents</span>
        </button>
        <button type="button" className="imp-choice" onClick={() => void pickAndPreview('folder', flow.folderId)}>
          <Icon name="folder" size={18} />
          <span className="imp-choice-title">A folder…</span>
          <span className="imp-choice-text">Everything inside it, counted first</span>
        </button>
      </div>
      <p className="imp-hint">
        You can also drop files and folders anywhere in this window. Folio keeps a copy; your originals stay where they are.
      </p>
    </Dialog>
  );
}

const SKIP_REASONS: Record<SkipReason, string> = {
  unreadable: 'could not be read',
  link: 'links or shortcuts',
  tooLarge: 'too large',
  hidden: 'hidden or system files',
  empty: 'empty files',
};

const POLICIES: { id: DuplicatePolicy; label: string; text: string }[] = [
  { id: 'skip', label: 'Show existing', text: 'Leave them out; the copy in your library stays as it is.' },
  { id: 'addSource', label: 'Add as another source', text: 'Record where this copy came from on the existing document.' },
  { id: 'keepSeparate', label: 'Keep separate record', text: 'A new document that shares the stored bytes.' },
];

/** "Home / Apartment" for nested folders. */
function folderPath(folders: Folder[], id: string): string {
  const parts: string[] = [];
  for (let f = folders.find((x) => x.id === id); f && parts.length < 16; f = folders.find((x) => x.id === f!.parentId)) parts.unshift(f.name);
  return parts.join(' / ');
}

/** Counts, skips, duplicates and space for the picked paths; confirming imports them. */
export function PreviewDialog({ flow }: { flow: Extract<Flow, { step: 'preview' }> }) {
  const client = useClient();
  // One key per preview: a retried confirm reuses it, so the batch is never imported twice.
  const [key] = useState(mutationId);
  const [keepSubfolders, setKeepSubfolders] = useState(false);
  const [policy, setPolicy] = useState<DuplicatePolicy>('skip');
  const [folderId, setFolderId] = useState(flow.folderId);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<FolioError | null>(null);
  const folders = useSidebar().data?.folders ?? [];
  const preview = useQuery({
    queryKey: ['importPreview', flow.paths],
    queryFn: () => client.previewImport({ paths: flow.paths }),
    gcTime: 0,
  });
  const p = preview.data;

  const adding = p ? p.candidates.length + (policy === 'skip' ? 0 : p.duplicates.length) : 0;
  const outOfSpace = error?.class === 'outOfSpace' || (!!p && p.availableBytes !== null && p.requiredBytes > p.availableBytes);
  const showKeep = flow.folder || !!p?.candidates.some((c) => c.relativeFolder);

  const submit = async () => {
    if (!p) return;
    setBusy(true);
    setError(null);
    try {
      const r = await client.importBatch({
        paths: flow.paths,
        keepSubfolders: showKeep && keepSubfolders,
        targetFolderId: folderId ?? undefined,
        onDuplicate: policy,
        idempotencyKey: key,
      });
      useImport.setState({ flow: null, batchId: r.batchId });
      const n = r.documentIds.length;
      const parts = [n ? `Added ${plural(n, 'document')}. Text and previews follow in the background.` : 'Nothing new to add.'];
      if (r.duplicates.length && policy === 'skip') parts.push(`${plural(r.duplicates.length, 'file')} already in your library left as ${r.duplicates.length === 1 ? 'it is' : 'they are'}.`);
      if (r.skipped.length) parts.push(`${r.skipped.length} skipped.`);
      toast(parts.join(' '));
      if (!n && policy === 'skip' && r.duplicates[0]) useApp.getState().open(r.duplicates[0].existingDocumentId);
    } catch (e) {
      setError(isFolioError(e) ? e : { class: 'internal', message: 'the import did not start' });
      setBusy(false);
    }
  };

  const folderOptions = [{ id: '', label: 'No folder', icon: 'inbox' as const }, ...folders.map((f) => ({ id: f.id, label: folderPath(folders, f.id), icon: 'folder' as const }))];

  return (
    <Dialog
      title="Add to your library"
      onClose={closeFlow}
      footer={
        <>
          {error && error.class !== 'outOfSpace' && <p className="imp-error grow" role="alert">Could not import: {error.message}</p>}
          <Button onClick={closeFlow}>Cancel</Button>
          <Button variant="primary" disabled={!p || !adding || outOfSpace || busy} onClick={() => void submit()}>
            {busy ? 'Adding…' : adding ? `Add ${plural(adding, 'document')}` : 'Nothing to add'}
          </Button>
        </>
      }
    >
      {flow.note && <p className="imp-note">{flow.note}</p>}
      <p className="imp-source">
        From <span className="mono trunc">{flow.paths.length === 1 ? flow.paths[0] : `${flow.paths.length} picked items`}</span>
      </p>
      {preview.isPending && <p className="imp-loading" aria-busy="true">Counting files…</p>}
      {preview.isError && (
        <div className="imp-alert" role="alert">
          <p>Could not look at these files{isFolioError(preview.error) ? `: ${preview.error.message}` : '.'}</p>
          <Button onClick={() => void preview.refetch()}>Try again</Button>
        </div>
      )}
      {p && (
        <>
          <dl className="imp-stats">
            <div><dt>To add</dt><dd className="mono">{p.candidates.length}</dd></div>
            <div data-zero={!p.duplicates.length || undefined}><dt>Duplicates</dt><dd className="mono">{p.duplicates.length}</dd></div>
            <div data-zero={!p.skipped.length || undefined}><dt>Skipped</dt><dd className="mono">{p.skipped.length}</dd></div>
          </dl>
          {outOfSpace ? (
            <div className="imp-alert" role="alert">
              <Icon name="alert" size={16} />
              <div>
                <p className="imp-alert-title">Out of space</p>
                <p>
                  {p.availableBytes !== null
                    ? `These files need ${formatBytes(p.requiredBytes)}, but only ${formatBytes(p.availableBytes)} is free on the library drive.`
                    : 'The library drive is full.'}{' '}
                  Free up space or pick fewer files, then try again.
                </p>
              </div>
            </div>
          ) : (
            <p className="imp-space">
              Needs <span className="mono">{formatBytes(p.requiredBytes)}</span>
              {p.availableBytes !== null && <> · <span className="mono">{formatBytes(p.availableBytes)}</span> free on the library drive</>}
            </p>
          )}
          {p.duplicates.length > 0 && <Duplicates preview={p} policy={policy} onPolicy={setPolicy} />}
          {p.skipped.length > 0 && <Skipped preview={p} />}
          <div className="imp-options">
            <div className="imp-option">
              <span id="imp-folder-label">Put in</span>
              <OptionMenu label="Folder" options={folderOptions} value={[folderId ?? '']} onChange={([id]) => setFolderId(id || null)}>
                <Button icon={folderId ? 'folder' : 'inbox'} aria-describedby="imp-folder-label">{folderId ? folderPath(folders, folderId) : 'No folder'}</Button>
              </OptionMenu>
            </div>
            {showKeep && (
              <Checkbox checked={keepSubfolders} onChange={(e) => setKeepSubfolders(e.target.checked)}>
                Keep subfolders
                <span className="imp-option-text">Recreate the folder's structure as folders in Folio</span>
              </Checkbox>
            )}
          </div>
        </>
      )}
    </Dialog>
  );
}

function Duplicates({ preview, policy, onPolicy }: { preview: ImportPreview; policy: DuplicatePolicy; onPolicy: (p: DuplicatePolicy) => void }) {
  const n = preview.duplicates.length;
  return (
    <fieldset className="imp-group">
      <legend>{n === 1 ? '1 file is already in your library' : `${n} files are already in your library`}</legend>
      {POLICIES.map((o) => (
        <label key={o.id} className="imp-radio">
          <input type="radio" name="imp-duplicates" value={o.id} checked={policy === o.id} onChange={() => onPolicy(o.id)} />
          <span>
            {o.label}
            <span className="imp-option-text">{o.text}</span>
          </span>
        </label>
      ))}
      <details className="imp-details">
        <summary>Show files</summary>
        <ul>{preview.duplicates.map((d) => <li key={d.path} className="mono trunc" title={d.path}>{fileName(d.path)}</li>)}</ul>
      </details>
    </fieldset>
  );
}

function Skipped({ preview }: { preview: ImportPreview }) {
  const byReason = new Map<SkipReason, string[]>();
  for (const s of preview.skipped) byReason.set(s.reason, [...(byReason.get(s.reason) ?? []), s.path]);
  return (
    <div className="imp-group">
      <p className="imp-group-title">{preview.skipped.length === 1 ? '1 item will be skipped' : `${preview.skipped.length} items will be skipped`}</p>
      {[...byReason].map(([reason, paths]) => (
        <details key={reason} className="imp-details">
          <summary>{paths.length} {SKIP_REASONS[reason]}</summary>
          <ul>{paths.map((path) => <li key={path} className="mono trunc" title={path}>{fileName(path)}</li>)}</ul>
        </details>
      ))}
    </div>
  );
}
