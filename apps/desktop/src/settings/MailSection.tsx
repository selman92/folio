import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import {
  isMailServerName, isMicrosoftMail, knownMailServer, mailDomain, useClient, useMailProgress,
  type ConnectMailRequest, type MailOptions, type MailProgress, type MailStatus, type PastMailRequest, type PastMailStop,
} from '../client';
import { Button, Checkbox } from '../ui';
import { SaveNote, errorText, when, type Note } from './shared';
import './mail.css';

const mailKey = ['set-mail'] as const;

/** How far back past mail goes; `all` is all mail in the folder. */
const PERIODS: { value: string; label: string }[] = [
  { value: '7', label: 'the last 7 days' },
  { value: '30', label: 'the last 30 days' },
  { value: '90', label: 'the last 90 days' },
  { value: '365', label: 'the last year' },
  { value: 'all', label: 'all past mail' },
];
const MAX_CAP = 5000;

interface Past {
  /** `none` (connect form only: new mail only), else a `PERIODS` value. */
  period: string;
  cap: string;
}

/** The request for these fields; null for `none`, undefined while the cap is not 1 to 5000. */
function pastRequest(p: Past): PastMailRequest | null | undefined {
  if (p.period === 'none') return null;
  const cap = /^\d{1,4}$/.test(p.cap.trim()) ? Number(p.cap) : NaN;
  if (!(cap >= 1 && cap <= MAX_CAP)) return undefined;
  return { days: p.period === 'all' ? null : Number(p.period), cap };
}

type PastOutcome = Pick<MailProgress, 'imported' | 'duplicates' | 'failed' | 'messages' | 'earlier'> & { stopped: PastMailStop | null };

/** What a past-mail run did, in words; `cap` is the limit it ran with, `error` why it stopped early. */
export function pastText(r: PastOutcome, cap: number | null, error: string | null): string {
  const counts = `${r.imported} imported · ${r.duplicates} already in your library · ${r.failed} could not be imported.`;
  switch (r.stopped) {
    case 'cap':
      return `${counts} Stopped at your limit of ${cap}; run it again to import older mail.`;
    case 'bound':
      return `${counts} Looked at ${r.messages} messages, as many as one run does; run it again to go further back.`;
    case 'interrupted':
      return `${counts} Stopped early: ${error ?? 'the mail server did not answer'}. Running it again continues from here.`;
    case 'stopped':
      return `${counts} Stopped as you asked; running it again continues from here.`;
    default:
      return r.messages === 0 && r.earlier > 0
        ? `Nothing new: Folio had already looked at all ${r.earlier} messages in this period.`
        : `${counts} That is all the mail in this period.`;
  }
}

/** Where Google lists app passwords. Shown as text: the webview has no way to open a URL. */
const APP_PASSWORDS = 'myaccount.google.com/apppasswords';

type Busy = 'connect' | 'connect-google' | 'check' | 'disconnect' | 'past';

/**
 * Mail intake. Connecting is the host's: it confirms in its own dialog (naming the address and
 * mail server), then signs in, or, on the advanced Google route, opens Google's consent page in
 * the browser. This section only passes the request along; it never sees a token, and the app
 * password stays in the form only until it is handed over.
 */
export function MailSection() {
  const client = useClient();
  const qc = useQueryClient();
  // While open, follow the background checks (every few minutes) and their counts.
  const mail = useQuery({ queryKey: mailKey, queryFn: () => client.getMailStatus(), refetchInterval: 15_000 });
  const [note, setNote] = useState<Note>(null);
  const [own, setBusy] = useState<Busy | null>(null);
  // A past-mail run goes on without Settings: reopened mid-run, the core's progress says so.
  const progress = useMailProgress().data;
  const busy = own ?? (progress?.running && progress.past ? 'past' : null);

  const run = async (what: Busy, op: () => Promise<MailStatus>, done: (s: MailStatus) => string) => {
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

  const importPast = async (req: PastMailRequest) => {
    setBusy('past');
    setNote(null);
    try {
      const r = await client.importPastMail(req);
      qc.setQueryData(mailKey, r.status);
      setNote({ at: 'past', ok: r.stopped !== 'interrupted', text: pastText(r, req.cap, r.status.lastError) });
    } catch (e) {
      setNote({ at: 'past', ok: false, text: errorText(e) });
    } finally {
      setBusy(null);
    }
  };

  const s = mail.data;
  // Past mail chosen while connecting is one past-mail run right after.
  const connect = async (req: ConnectMailRequest, past: PastMailRequest | null) => {
    const ok = await run(req.method === 'google' ? 'connect-google' : 'connect', () => client.connectMail(req), (r) =>
      `${s?.state === 'needsReconnect' ? 'Reconnected' : 'Connected'} to ${r.address ?? 'your mailbox'}`);
    if (ok && past) await importPast(past);
    return ok;
  };
  return (
    <>
      <section className="set-group" aria-labelledby="set-h-mail">
        <h3 id="set-h-mail">Email</h3>
        <p>
          Connect a mailbox and Folio imports the PDFs attached to new mail into your Inbox while it is running. It checks every few
          minutes, only reads, and never sends, changes or deletes mail. Message text is never imported.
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
              <ConnectForm status={s!} busy={busy} note={note} connect={connect} />
            ) : (
              <>
                {s!.state === 'needsReconnect' && <ConnectForm status={s!} busy={busy} note={note} connect={connect} />}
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
      {s && s.state !== 'off' && <PastMail status={s} busy={busy} note={note} progress={progress} run={importPast} />}
      {s && <Filters status={s} saved={(next) => qc.setQueryData(mailKey, next)} />}
    </>
  );
}

function MailState({ status: s }: { status: MailStatus }) {
  const counts = `${s.imported} imported · ${s.duplicates} already in library · ${s.failed} could not be imported`;
  const who = s.server ? `${s.address ?? 'your mailbox'} (${s.server})` : (s.address ?? 'Gmail');
  const refused = s.method === 'password' ? 'The mail server no longer accepts this app password' : 'Google no longer accepts this connection';
  const [tone, title, detail] =
    s.state === 'connected'
      ? ['local', `Connected: ${who}`, s.lastCheckAt ? `Last checked ${when(s.lastCheckAt)}. ${counts}.` : `Not checked yet. ${counts}.`]
      : s.state === 'needsReconnect'
        ? ['cloud', `Needs reconnecting: ${who}`, `${s.lastError ? capital(s.lastError) : refused}. Folio has stopped checking; connect again below.`]
        : ['off', 'Off', 'No mailbox is connected and Folio does not contact any mail server.'];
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

const capital = (t: string) => t.charAt(0).toUpperCase() + t.slice(1);

function ConnectForm({ status, busy, note, connect }: {
  status: MailStatus;
  busy: Busy | null;
  note: Note;
  connect: (req: ConnectMailRequest, past: PastMailRequest | null) => Promise<boolean>;
}) {
  const mine = status.method === 'password';
  const [address, setAddress] = useState(mine ? (status.address ?? '') : '');
  const [password, setPassword] = useState('');
  const [server, setServer] = useState(mine ? (status.server ?? '') : '');
  const [past, setPast] = useState<Past>({ period: 'none', cap: '100' });
  const pastReq = pastRequest(past);
  const domain = mailDomain(address);
  const microsoft = domain !== null && isMicrosoftMail(domain);
  const needServer = domain !== null && !microsoft && knownMailServer(domain) === null;
  const ok = domain !== null && !microsoft && password.trim() !== '' && (!needServer || isMailServerName(server)) && pastReq !== undefined;
  const reconnect = status.state === 'needsReconnect';

  const submit = async () => {
    const req = { method: 'password' as const, address: address.trim(), password, server: needServer ? server.trim() : '', clientId: '', clientSecret: '', backfillDays: 0 };
    // The app password is kept in this form only until it is handed over, whatever the answer.
    setPassword('');
    await connect(req, pastReq ?? null);
  };

  return (
    <div className="set-form">
      <p className="set-hint">
        Sign in with your email address and an app password: a separate password just for Folio, which you can revoke at any time
        without changing your own.
      </p>
      <label className="set-label-block">
        <span className="set-label">Email address</span>
        <input
          className="set-input"
          type="email"
          value={address}
          spellCheck={false}
          autoComplete="email"
          placeholder="you@gmail.com"
          aria-invalid={address.trim() !== '' && (domain === null || microsoft)}
          onChange={(e) => setAddress(e.target.value)}
        />
        {microsoft && (
          <span className="set-hint set-error">
            Outlook.com and Hotmail no longer let apps sign in with a password, so Folio can’t connect to them this way.
          </span>
        )}
      </label>
      {needServer && (
        <label className="set-label-block">
          <span className="set-label">Mail server</span>
          <input
            className="set-input mono"
            value={server}
            spellCheck={false}
            autoComplete="off"
            placeholder="imap.example.com"
            aria-invalid={server.trim() !== '' && !isMailServerName(server)}
            onChange={(e) => setServer(e.target.value)}
          />
          <span className="set-hint">Your provider’s incoming mail (IMAP) server. Folio connects securely, on port 993.</span>
        </label>
      )}
      <label className="set-label-block">
        <span className="set-label">App password</span>
        <input className="set-input mono" type="password" value={password} autoComplete="off" spellCheck={false} onChange={(e) => setPassword(e.target.value)} />
        <span className="set-hint">
          For Gmail, create one at <span className="mono mail-url">{APP_PASSWORDS}</span>, name it “Folio”, and paste it here.
          Google requires 2-Step Verification for app passwords. Kept in this computer’s credential store, never in your library or its backups.
        </span>
      </label>
      <PastFields value={past} onChange={setPast} atConnect />
      <div className="set-row">
        <Button variant="primary" disabled={!ok || busy !== null} onClick={() => void submit()}>
          {busy === 'connect' ? 'Connecting…' : reconnect ? 'Reconnect' : 'Connect'}
        </Button>
        <SaveNote note={note} at="connect" />
      </div>
      <details className="mail-advanced" open={reconnect && status.method === 'google' ? true : undefined}>
        <summary className="set-strong">Advanced: read-only access with your own Google sign-in</summary>
        <GoogleForm status={status} busy={busy} note={note} past={pastReq} connect={connect} />
      </details>
    </div>
  );
}

/** The Gmail API route: Google enforces read-only access, at the price of a Google Cloud setup. */
function GoogleForm({ status, busy, note, past, connect }: {
  status: MailStatus;
  busy: Busy | null;
  note: Note;
  /** The past mail chosen above; undefined while its fields are not valid. */
  past: PastMailRequest | null | undefined;
  connect: (req: ConnectMailRequest, past: PastMailRequest | null) => Promise<boolean>;
}) {
  const [clientId, setClientId] = useState(status.clientId ?? '');
  const [secret, setSecret] = useState('');
  const idOk = /^[A-Za-z0-9._-]+\.apps\.googleusercontent\.com$/.test(clientId.trim());

  const submit = async () => {
    // The secret is kept in this form only until it is handed over.
    const req = { method: 'google' as const, clientId: clientId.trim(), clientSecret: secret.trim(), backfillDays: 0, address: '', password: '', server: '' };
    if (await connect(req, past ?? null)) setSecret('');
  };

  return (
    <div className="mail-setup">
      <p className="set-hint">
        Instead of an app password, Folio can use Gmail’s own interface with access that Google limits to reading. Folio has no Google
        account of its own: you create a private sign-in for it in your Google Cloud account, once (about 10 minutes).
      </p>
      <ol className="mail-steps">
        <li>Open console.cloud.google.com and create a project (any name, e.g. “Folio”).</li>
        <li>In <b>APIs &amp; Services → Library</b>, find <b>Gmail API</b> and click <b>Enable</b>.</li>
        <li>Open <b>Google Auth platform → Branding</b>, click <b>Get started</b>, enter an app name and your email, choose <b>External</b> as the audience, and create it.</li>
        <li>In <b>Audience → Test users</b>, add your Gmail address.</li>
        <li>In <b>Data Access</b>, add the scope <span className="mono">gmail.readonly</span>.</li>
        <li>In <b>Clients</b>, click <b>Create client</b>, choose <b>Desktop app</b>, then copy its client ID and client secret here.</li>
      </ol>
      <p className="set-hint">
        While your Google app is in “Testing”, Google ends the sign-in after 7 days and Folio will ask you to reconnect. Past mail is
        imported as chosen above.
      </p>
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
      <div className="set-row">
        <Button disabled={!idOk || past === undefined || busy !== null} onClick={() => void submit()}>
          {busy === 'connect-google' ? 'Waiting for your browser…' : status.state === 'needsReconnect' && status.method === 'google' ? 'Reconnect Gmail…' : 'Connect Gmail…'}
        </Button>
        <SaveNote note={note} at="connect-google" />
      </div>
      {busy === 'connect-google' && <p className="set-hint">Finish signing in in your browser. Folio waits up to 5 minutes.</p>}
    </div>
  );
}

/** The period and the cap. At connect time the first choice is new mail only. */
function PastFields({ value, onChange, atConnect = false }: { value: Past; onChange: (p: Past) => void; atConnect?: boolean }) {
  const capBad = value.period !== 'none' && pastRequest(value) === undefined;
  return (
    <div className="mail-past-fields">
      <label className="set-label-block">
        <span className="set-label">{atConnect ? 'Mail already in the mailbox' : 'How far back'}</span>
        <select className="set-input" value={value.period} onChange={(e) => onChange({ ...value, period: e.target.value })}>
          {atConnect && <option value="none">Only mail that arrives from now on</option>}
          {PERIODS.map((p) => (
            <option key={p.value} value={p.value}>{atConnect ? `Also import from ${p.label}` : capital(p.label)}</option>
          ))}
        </select>
      </label>
      {value.period !== 'none' && (
        <label className="set-label-block">
          <span className="set-label">At most this many documents</span>
          <input
            className="set-input mail-cap"
            type="number"
            inputMode="numeric"
            min={1}
            max={MAX_CAP}
            step={1}
            value={value.cap}
            aria-invalid={capBad}
            onChange={(e) => onChange({ ...value, cap: e.target.value })}
          />
          <span className={capBad ? 'set-hint set-error' : 'set-hint'}>
            {capBad ? `Enter a whole number from 1 to ${MAX_CAP}.` : 'Newest mail first. Documents already in your library do not count.'}
          </span>
        </label>
      )}
    </div>
  );
}

/** Connected: import attachments from mail already in the mailbox, as often as wanted. */
function PastMail({ status, busy, note, progress, run }: {
  status: MailStatus;
  busy: Busy | null;
  note: Note;
  progress: MailProgress | null | undefined;
  run: (req: PastMailRequest) => Promise<void>;
}) {
  const client = useClient();
  const [past, setPast] = useState<Past>({ period: '30', cap: '100' });
  const [stopped, setStopped] = useState<number | null>(null);
  const req = pastRequest(past);
  const connected = status.state === 'connected';
  const running = progress?.running && progress.past ? progress : null;
  // The last run's outcome when this dialog did not start it (reopened after, or during it).
  const outcome: Note =
    note?.at === 'past' || busy === 'past' || !progress?.past || progress.running
      ? note
      : { at: 'past', ok: progress.stopped !== 'interrupted', text: pastText(progress, progress.cap, progress.error) };
  return (
    <section className="set-group" aria-labelledby="set-h-past">
      <h3 id="set-h-past">Import from past mail</h3>
      <p>
        Folio looks through mail already in your mailbox, newest first, and imports the attachments your filters below allow, up to
        the number you choose. Running it again continues further back; nothing is imported twice.
      </p>
      <PastFields value={past} onChange={setPast} />
      <div className="set-row">
        <Button disabled={!connected || !req || busy !== null} aria-busy={busy === 'past'} onClick={() => req && void run(req)}>
          {busy === 'past' ? 'Importing…' : 'Import from past mail'}
        </Button>
        {running && (
          <Button
            disabled={stopped === running.startedAt}
            onClick={() => {
              setStopped(running.startedAt);
              void client.stopMailImport();
            }}
          >
            {stopped === running.startedAt ? 'Stopping…' : 'Stop'}
          </Button>
        )}
        <SaveNote note={outcome} at="past" />
      </div>
      {busy === 'past' ? (
        <p className="set-hint">This can take several minutes for a large mailbox. It keeps going if you close Settings.</p>
      ) : (
        !connected && <p className="set-hint">Reconnect the mailbox above first.</p>
      )}
    </section>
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
        <span className="set-label">Only mail in this folder or Gmail label</span>
        <input className="set-input" value={label} onChange={(e) => setLabel(e.target.value)} placeholder="e.g. Paperwork" />
        <span className="set-hint">
          {status.method === 'google'
            ? 'Leave empty to import from all incoming mail.'
            : 'Leave empty to watch the Inbox. Mail that a filter moves past the Inbox is only seen in the folder it goes to.'}
        </span>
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
