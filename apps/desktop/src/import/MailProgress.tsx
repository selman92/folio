import { useEffect, useRef, useState } from 'react';
import { useApp } from '../app/state';
import { useClient, useMailProgress, type MailProgress } from '../client';
import { pastText } from '../settings/MailSection';
import { Button, IconButton } from '../ui';
import { errorText, toast } from './actions';

/** How long a finished import's outcome stays before it goes (failures stay until dismissed). */
export const OUTCOME_MS = 8000;

const n = (v: number) => v.toLocaleString('en-US');
const docs = (v: number) => `${n(v)} ${v === 1 ? 'document' : 'documents'}`;

/** Needs the user's eye: shown until dismissed or the next run. */
const troubled = (p: MailProgress) => !p.running && (p.stopped === 'interrupted' || !!p.error || p.failed > 0);

/**
 * How far a past-mail run is, 0 to 1. It ends at whichever comes first, the cap (documents) or
 * the emails to look at, so the bar follows whichever is further along and fills exactly when
 * the run ends either way. A new-mail check has no cap: emails only. Null until the total is known.
 */
export function mailFraction(p: MailProgress): number | null {
  if (p.total === null) return null;
  const emails = p.total === 0 ? 1 : p.messages / p.total;
  const documents = p.cap ? p.imported / p.cap : 0;
  return Math.min(1, Math.max(emails, documents));
}

/** The words for a run: a title, and the counts (or, once ended, the outcome). */
export function mailWords(p: MailProgress): { title: string; detail: string } {
  if (p.running) {
    if (!p.past) return { title: 'Importing from new mail', detail: `${docs(p.imported)} · ${n(p.messages)} of ${n(p.total ?? p.messages)} emails` };
    const detail = p.total === null ? 'Looking through the mailbox…' : `${n(p.imported)} of ${docs(p.cap ?? 0)} · ${n(p.messages)} of ${n(p.total)} emails`;
    return { title: 'Importing from mail', detail };
  }
  if (!p.past) {
    const counts = `${n(p.imported)} imported · ${n(p.duplicates)} already in your library · ${n(p.failed)} could not be imported.`;
    return p.error
      ? { title: 'Mail check stopped early', detail: `${counts} Stopped early: ${p.error}. Folio tries again later.` }
      : { title: p.failed ? 'Imported from new mail, with problems' : 'Imported from new mail', detail: counts };
  }
  const title =
    p.stopped === 'interrupted' ? 'Mail import stopped early'
      : p.stopped === 'stopped' ? 'Mail import stopped'
        : p.failed ? 'Imported from mail, with problems' : 'Imported from mail';
  return { title, detail: pastText(p, p.cap, p.error) };
}

/**
 * The mail import to show in the progress dock: a running one, a finished one briefly (only if
 * it was seen running here), a troubled one until dismissed. Null when there is nothing to show.
 */
export function useMailIndicator() {
  const { data: p } = useMailProgress();
  const [hidden, setHidden] = useState<number | null>(null);
  const seen = useRef(new Set<number>());
  if (p?.running) seen.current.add(p.startedAt);
  const ended = !!p && !p.running && !troubled(p);

  useEffect(() => {
    if (!p || !ended) return;
    const t = setTimeout(() => setHidden(p.startedAt), OUTCOME_MS);
    return () => clearTimeout(t);
  }, [p, ended]);

  const shown = !!p && hidden !== p.startedAt && (p.running || troubled(p) || seen.current.has(p.startedAt));
  return { progress: shown ? p : null, dismiss: () => p && setHidden(p.startedAt) };
}

/** Says a run's start and end to screen readers, not every tick. */
export function mailAnnouncement(p: MailProgress | null | undefined): string {
  if (!p) return '';
  const w = mailWords(p);
  return p.running ? w.title : `${w.title}. ${w.detail}`;
}

/** One row in the progress dock: what is happening, a bar, Stop (past mail) or Dismiss (trouble). */
export function MailRow({ progress: p, dismiss }: { progress: MailProgress; dismiss: () => void }) {
  const client = useClient();
  const [stopping, setStopping] = useState<number | null>(null);
  const { title, detail } = mailWords(p);
  const fraction = mailFraction(p);
  const isStopping = p.running && stopping === p.startedAt;
  const stop = () => {
    setStopping(p.startedAt);
    client.stopMailImport().catch((e) => {
      setStopping(null);
      toast(errorText('Could not stop the mail import', e));
    });
  };
  return (
    <div className="imp-mail">
      <div className="imp-row">
        <span className={`imp-dot ${p.running ? 'is-working' : troubled(p) ? '' : 'is-done'}`} aria-hidden="true" />
        <button type="button" className="imp-mail-open grow" onClick={() => useApp.getState().openSettings('mail')}>
          <span className="imp-row-title trunc">{isStopping ? 'Stopping…' : title}</span>
          <span className={`imp-row-sub${p.running ? ' trunc' : ''}`}>{detail}</span>
        </button>
        {p.running && p.past && (
          <Button className="imp-mail-stop" disabled={isStopping} onClick={stop} aria-label="Stop importing from mail">
            Stop
          </Button>
        )}
        {troubled(p) && <IconButton icon="close" label="Dismiss" size={14} onClick={dismiss} />}
      </div>
      {p.running && (
        <progress
          className="imp-bar"
          aria-label="Mail import progress"
          max={fraction === null ? undefined : 100}
          value={fraction === null ? undefined : Math.round(fraction * 100)}
        />
      )}
    </div>
  );
}
