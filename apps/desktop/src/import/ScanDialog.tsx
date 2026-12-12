import { useLayoutEffect, useRef, useState } from 'react';
import { useApp } from '../app/state';
import { mutationId, useClient } from '../client';
import { Button, Dialog, IconButton } from '../ui';
import { closeFlow, errorText, openFlow, toast, type Flow } from './actions';

const fileName = (path: string) => path.split(/[\\/]/).pop() || path;

/** Move `from` to `to`, keeping the others in order. */
export function reorder<T>(list: T[], from: number, to: number): T[] {
  const next = [...list];
  next.splice(to, 0, ...next.splice(from, 1));
  return next;
}

/**
 * Picked images become one document, one page each. Pages can be moved and removed with the
 * buttons on each row (Tab, Enter); focus follows the moved page.
 * ponytail: no drag to reorder and no thumbnails; picked paths are not readable from the UI.
 */
export function ScanDialog({ flow }: { flow: Extract<Flow, { step: 'scan' }> }) {
  const client = useClient();
  const [key] = useState(mutationId);
  const [pages, setPages] = useState(flow.paths);
  const [said, setSaid] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const list = useRef<HTMLOListElement>(null);
  const focusNext = useRef<{ index: number; act: string } | null>(null);

  useLayoutEffect(() => {
    const want = focusNext.current;
    focusNext.current = null;
    const row = want && list.current?.children[want.index];
    if (!row) return;
    (row.querySelector<HTMLElement>(`[data-act="${want.act}"]`) ?? row.querySelector<HTMLElement>('button'))?.focus();
  }, [pages]);

  const move = (from: number, to: number, act: string) => {
    focusNext.current = { index: to, act };
    setPages(reorder(pages, from, to));
    setSaid(`${fileName(pages[from])} is now page ${to + 1} of ${pages.length}`);
  };
  const remove = (i: number) => {
    focusNext.current = { index: Math.min(i, pages.length - 2), act: 'remove' };
    setPages(pages.filter((_, j) => j !== i));
    setSaid(`Removed ${fileName(pages[i])}. ${pages.length - 1} pages left`);
  };

  const submit = async () => {
    setBusy(true);
    setError('');
    try {
      const r = await client.importScan({ paths: pages, idempotencyKey: key });
      closeFlow();
      const app = useApp.getState();
      app.setScope({ kind: 'inbox' });
      if (r.documentIds[0]) app.open(r.documentIds[0]);
      toast(`Scan added to Inbox · ${pages.length} ${pages.length === 1 ? 'page' : 'pages'}`);
    } catch (e) {
      setBusy(false);
      setError(errorText('Could not add the scan', e));
    }
  };

  return (
    <Dialog
      title="Review scan"
      onClose={closeFlow}
      footer={
        <>
          {error && <p className="imp-error grow" role="alert">{error}</p>}
          <Button icon="spark" disabled={busy} onClick={() => openFlow({ step: 'receipt', paths: pages, folderId: null })}>
            Parse as receipt
          </Button>
          <Button onClick={closeFlow}>Cancel</Button>
          <Button variant="primary" disabled={busy} onClick={() => void submit()}>
            {busy ? 'Adding…' : 'Add to Inbox'}
          </Button>
        </>
      }
    >
      <p className="imp-hint">These images become one document, in this order. Folio reads the text once it is added.</p>
      <ol className="imp-pages" ref={list} aria-label="Pages">
        {pages.map((path, i) => (
          <li key={path} className="imp-page">
            <span className="imp-page-num mono" aria-hidden="true">{i + 1}</span>
            <span className="mono trunc grow" title={path}>{fileName(path)}</span>
            {i > 0 ? (
              <IconButton icon="left" className="imp-up" data-act="up" label={`Move ${fileName(path)} up`} onClick={() => move(i, i - 1, 'up')} />
            ) : (
              <span className="imp-gap" />
            )}
            {i < pages.length - 1 ? (
              <IconButton icon="left" className="imp-down" data-act="down" label={`Move ${fileName(path)} down`} onClick={() => move(i, i + 1, 'down')} />
            ) : (
              <span className="imp-gap" />
            )}
            {pages.length > 1 && <IconButton icon="close" data-act="remove" label={`Remove ${fileName(path)}`} onClick={() => remove(i)} />}
          </li>
        ))}
      </ol>
      <p className="sr-only" role="status" aria-live="polite">{said}</p>
    </Dialog>
  );
}
