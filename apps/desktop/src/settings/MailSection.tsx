import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useClient, type MailOptions, type MailStatus } from '../client';
import { Button, Checkbox } from '../ui';
import { SaveNote, errorText, when, type Note } from './shared';
import './mail.css';

const mailKey = ['set-mail'] as const;

const BACKFILL: { days: number; label: string }[] = [
  { days: 0, label: 'Only mail that arrives from now on' },
  { days: 7, label: 'Also the last 7 days' },
  { days: 30, label: 'Also the last 30 days' },
  { days: 90, label: 'Also the last 90 days' },
];

/**
 * Gmail intake. Connecting is the host's: it confirms in its own dialog, then Google's consent
 * page opens in the browser. This section only passes the user's OAuth client along; it never
 * sees a token.
 */
export function MailSection() {
  const client = useClient();
  const qc = useQueryClient();
  // While open, follow the background checks (every few minutes) and their counts.
  const mail = useQuery({ queryKey: mailKey, queryFn: () => client.getMailStatus(), refetchInterval: 15_000 });
  const [note, setNote] = useState<Note>(null);
  const [busy, setBusy] = useState<'connect' | 'check' | 'disconnect' | null>(null);

  const run = async (what: NonNullable<typeof busy>, op: () => Promise<MailStatus>, done: (s: MailStatus) => string) => {
    setBusy(what);
    try {
      const s = await op();
      qc.setQueryData(mailKey, s);
      setNote({ at: what, ok: true, text: done(s) });
      return true;
    } catch (e) {
      setNote({ at: what, ok: false, text: errorText(e) });
      return false;
    } finally {
      setBusy(null);
    }
  };

  const s = mail.data;
  return (
    <>
      <section className="set-group" aria-labelledby="set-h-mail">
        <h3 id="set-h-mail">Gmail</h3>
        <p>
          Connect a Gmail account and Folio imports the PDFs attached to new mail into your Inbox while it is running. It asks
          Google for read-only access, checks every few minutes, and never sends, changes or deletes mail. Message text is never imported.
        </p>
        {mail.isPending ? (
          <p className="subtle">Checking…</p>
        ) : mail.isError ? (
          <p className="set-error">{errorText(mail.error)}</p>
        ) : (
          <>
            <MailState status={s!} />
            {/* Outside the connected controls, which disappear on disconnecting. */}
            <SaveNote note={note} at="disconnect" />
            {s!.state === 'off' ? (
              <ConnectForm status={s!} busy={busy === 'connect'} note={note} connect={(req) => run('connect', () => client.connectMail(req), (r) => `Connected to ${r.address ?? 'Gmail'}`)} />
            ) : (
              <>
                {s!.state === 'needsReconnect' && (
                  <ConnectForm status={s!} busy={busy === 'connect'} note={note} connect={(req) => run('connect', () => client.connectMail(req), (r) => `Reconnected to ${r.address ?? 'Gmail'}`)} />
                )}
                <div className="set-row">
                  {s!.state === 'connected' && (
                    <Button icon="refresh" disabled={busy !== null} onClick={() => void run('check', () => client.checkMailNow(), (r) => r.lastError ? 'Checked, with a problem' : 'Checked')}>
                      {busy === 'check' ? 'Checking…' : 'Check now'}
                    </Button>
                  )}
                  <Button disabled={busy !== null} onClick={() => void run('disconnect', () => client.disconnectMail(), () => 'Disconnected. Imported documents stay in your library.')}>
                    Disconnect
                  </Button>
                  <SaveNote note={note} at="check" />
                </div>
              </>
            )}
          </>
        )}
      </section>
      {s && <Filters status={s} saved={(next) => qc.setQueryData(mailKey, next)} />}
    </>
  );
}

function MailState({ status: s }: { status: MailStatus }) {
  const counts = `${s.imported} imported · ${s.duplicates} already in library · ${s.failed} could not be imported`;
  const [tone, title, detail] =
    s.state === 'connected'
      ? ['local', `Connected: ${s.address ?? 'Gmail'}`, s.lastCheckAt ? `Last checked ${when(s.lastCheckAt)}. ${counts}.` : `Not checked yet. ${counts}.`]
      : s.state === 'needsReconnect'
        ? ['cloud', `Needs reconnecting: ${s.address ?? 'Gmail'}`, 'Google no longer accepts this connection, so Folio has stopped checking. Connect again below.']
        : ['off', 'Off', 'No mailbox is connected and Folio does not contact Google.'];
  return (
    <div className="set-state" data-tone={tone}>
      <span className="set-dot" aria-hidden="true" />
      <span>
        <span className="set-strong">{title}</span>
        <span className="set-hint">{detail}</span>
        {s.lastError && s.state === 'connected' && <span className="set-hint set-error">Last check: {s.lastError}</span>}
      </span>
    </div>
  );
}

function ConnectForm({ status, busy, note, connect }: {
  status: MailStatus;
  busy: boolean;
  note: Note;
  connect: (req: { clientId: string; clientSecret: string; backfillDays: number }) => Promise<boolean>;
}) {
  const [clientId, setClientId] = useState(status.clientId ?? '');
  const [secret, setSecret] = useState('');
  const [days, setDays] = useState(0);
  const idOk = /^[A-Za-z0-9._-]+\.apps\.googleusercontent\.com$/.test(clientId.trim());

  const submit = async () => {
    // The secret is kept in this form only until it is handed over.
    if (await connect({ clientId: clientId.trim(), clientSecret: secret.trim(), backfillDays: days })) setSecret('');
  };

  return (
    <div className="set-form">
      <details className="mail-setup" open={!status.clientId}>
        <summary className="set-strong">Set up your own Google sign-in (once, about 10 minutes)</summary>
        <p className="set-hint">Folio has no Google account of its own: you create a private sign-in for it in your Google Cloud account.</p>
        <ol className="mail-steps">
          <li>Open console.cloud.google.com and create a project (any name, e.g. “Folio”).</li>
          <li>In <b>APIs &amp; Services → Library</b>, find <b>Gmail API</b> and click <b>Enable</b>.</li>
          <li>Open <b>Google Auth platform → Branding</b>, click <b>Get started</b>, enter an app name and your email, choose <b>External</b> as the audience, and create it.</li>
          <li>In <b>Audience → Test users</b>, add your Gmail address.</li>
          <li>In <b>Data Access</b>, add the scope <span className="mono">gmail.readonly</span>.</li>
          <li>In <b>Clients</b>, click <b>Create client</b>, choose <b>Desktop app</b>, then copy its client ID and client secret here.</li>
        </ol>
        <p className="set-hint">
          While your Google app is in “Testing”, Google ends the sign-in after 7 days and Folio will ask you to reconnect.
        </p>
      </details>
      <label className="set-label-block">
        <span className="set-label">Client ID</span>
        <input
          className="set-input mono"
          value={clientId}
          spellCheck={false}
          autoComplete="off"
          placeholder="1234…-abc.apps.googleusercontent.com"
          aria-invalid={clientId.trim() !== '' && !idOk}
          onChange={(e) => setClientId(e.target.value)}
        />
      </label>
      <label className="set-label-block">
        <span className="set-label">Client secret</span>
        <input className="set-input mono" type="password" value={secret} autoComplete="off" spellCheck={false} onChange={(e) => setSecret(e.target.value)} />
        <span className="set-hint">Kept in this computer’s credential store with the sign-in, never in your library or its backups.</span>
      </label>
      <label className="set-label-block">
        <span className="set-label">Mail already in the mailbox</span>
        <select className="set-input" value={days} onChange={(e) => setDays(Number(e.target.value))}>
          {BACKFILL.map((b) => <option key={b.days} value={b.days}>{b.label}</option>)}
        </select>
      </label>
      <div className="set-row">
        <Button variant="primary" disabled={!idOk || busy} onClick={() => void submit()}>
          {busy ? 'Waiting for your browser…' : status.state === 'needsReconnect' ? 'Reconnect Gmail…' : 'Connect Gmail…'}
        </Button>
        <SaveNote note={note} at="connect" />
      </div>
      {busy && <p className="set-hint">Finish signing in in your browser. Folio waits up to 5 minutes.</p>}
    </div>
  );
}

function Filters({ status, saved }: { status: MailStatus; saved: (s: MailStatus) => void }) {
  const client = useClient();
  const [images, setImages] = useState(status.options.includeImages);
  const [senders, setSenders] = useState(status.options.senders.join('\n'));
  const [label, setLabel] = useState(status.options.label);
  const [note, setNote] = useState<Note>(null);

  const save = async () => {
    const options: MailOptions = { includeImages: images, senders: senders.split(/[\n,]/).map((x) => x.trim()).filter(Boolean), label: label.trim() };
    try {
      const s = await client.setMailOptions(options);
      saved(s);
      setSenders(s.options.senders.join('\n'));
      setLabel(s.options.label);
      setNote({ at: 'filters', ok: true, text: 'Saved' });
    } catch (e) {
      setNote({ at: 'filters', ok: false, text: errorText(e) });
    }
  };

  return (
    <section className="set-group" aria-labelledby="set-h-mail-filters">
      <h3 id="set-h-mail-filters">What to import</h3>
      <p>PDF attachments are imported. Pictures inside a message’s text, signatures and logos are skipped, as are drafts, spam and mail you sent.</p>
      <div className="set-row">
        <Checkbox checked={images} onChange={(e) => setImages(e.target.checked)}>
          <span className="set-strong">Also import photos and scans (JPEG, PNG, TIFF)</span>
          <span className="set-hint">Only attached files of 20 KB or more.</span>
        </Checkbox>
      </div>
      <label className="set-label-block">
        <span className="set-label">Only from these senders</span>
        <textarea className="set-input mail-senders mono" rows={3} value={senders} spellCheck={false} onChange={(e) => setSenders(e.target.value)} placeholder={'billing@example.com\nexample-bank.com'} />
        <span className="set-hint">One address or domain per line. Leave empty to import from anyone.</span>
      </label>
      <label className="set-label-block">
        <span className="set-label">Only mail with this Gmail label</span>
        <input className="set-input" value={label} onChange={(e) => setLabel(e.target.value)} placeholder="e.g. Paperwork" />
        <span className="set-hint">Leave empty to import from all incoming mail.</span>
      </label>
      <div className="set-row">
        <Button onClick={() => void save()}>Save filters</Button>
        <SaveNote note={note} at="filters" />
      </div>
    </section>
  );
}

/** "From mail: sender · subject" for a document that arrived by mail; nothing otherwise. */
export function MailSourceLine({ documentId }: { documentId: string }) {
  const client = useClient();
  const src = useQuery({ queryKey: ['mail-source', documentId], queryFn: () => client.getMailSource(documentId), staleTime: Infinity });
  const m = src.data;
  if (!m) return null;
  return (
    <p className="mail-source" title={m.receivedAt ? `Received ${when(m.receivedAt)}` : undefined}>
      From mail: {m.sender || 'unknown sender'}{m.subject && <> · {m.subject}</>}
    </p>
  );
}
