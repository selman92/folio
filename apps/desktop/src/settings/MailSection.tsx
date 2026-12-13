import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { isMailServerName, isMicrosoftMail, knownMailServer, mailDomain, useClient, type ConnectMailRequest, type MailOptions, type MailStatus } from '../client';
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

/** Where Google lists app passwords. Shown as text: the webview has no way to open a URL. */
const APP_PASSWORDS = 'myaccount.google.com/apppasswords';

type Busy = 'connect' | 'connect-google' | 'check' | 'disconnect';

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
  const [busy, setBusy] = useState<Busy | null>(null);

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

  const s = mail.data;
  const connect = (req: ConnectMailRequest) =>
    run(req.method === 'google' ? 'connect-google' : 'connect', () => client.connectMail(req), (r) =>
      `${s?.state === 'needsReconnect' ? 'Reconnected' : 'Connected'} to ${r.address ?? 'your mailbox'}`);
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
  connect: (req: ConnectMailRequest) => Promise<boolean>;
}) {
  const mine = status.method === 'password';
  const [address, setAddress] = useState(mine ? (status.address ?? '') : '');
  const [password, setPassword] = useState('');
  const [server, setServer] = useState(mine ? (status.server ?? '') : '');
  const [days, setDays] = useState(0);
  const domain = mailDomain(address);
  const microsoft = domain !== null && isMicrosoftMail(domain);
  const needServer = domain !== null && !microsoft && knownMailServer(domain) === null;
  const ok = domain !== null && !microsoft && password.trim() !== '' && (!needServer || isMailServerName(server));
  const reconnect = status.state === 'needsReconnect';

  const submit = async () => {
    const req = { method: 'password' as const, address: address.trim(), password, server: needServer ? server.trim() : '', clientId: '', clientSecret: '', backfillDays: days };
    // The app password is kept in this form only until it is handed over, whatever the answer.
    await connect(req);
    setPassword('');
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
      <label className="set-label-block">
        <span className="set-label">Mail already in the mailbox</span>
        <select className="set-input" value={days} onChange={(e) => setDays(Number(e.target.value))}>
          {BACKFILL.map((b) => <option key={b.days} value={b.days}>{b.label}</option>)}
        </select>
      </label>
      <div className="set-row">
        <Button variant="primary" disabled={!ok || busy !== null} onClick={() => void submit()}>
          {busy === 'connect' ? 'Connecting…' : reconnect ? 'Reconnect' : 'Connect'}
        </Button>
        <SaveNote note={note} at="connect" />
      </div>
      <details className="mail-advanced" open={reconnect && status.method === 'google' ? true : undefined}>
        <summary className="set-strong">Advanced: read-only access with your own Google sign-in</summary>
        <GoogleForm status={status} busy={busy} note={note} days={days} connect={connect} />
      </details>
    </div>
  );
}

/** The Gmail API route: Google enforces read-only access, at the price of a Google Cloud setup. */
function GoogleForm({ status, busy, note, days, connect }: {
  status: MailStatus;
  busy: Busy | null;
  note: Note;
  days: number;
  connect: (req: ConnectMailRequest) => Promise<boolean>;
}) {
  const [clientId, setClientId] = useState(status.clientId ?? '');
  const [secret, setSecret] = useState('');
  const idOk = /^[A-Za-z0-9._-]+\.apps\.googleusercontent\.com$/.test(clientId.trim());

  const submit = async () => {
    // The secret is kept in this form only until it is handed over.
    const req = { method: 'google' as const, clientId: clientId.trim(), clientSecret: secret.trim(), backfillDays: days, address: '', password: '', server: '' };
    if (await connect(req)) setSecret('');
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
        While your Google app is in “Testing”, Google ends the sign-in after 7 days and Folio will ask you to reconnect. Mail already in
        the mailbox is imported as chosen above.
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
        <Button disabled={!idOk || busy !== null} onClick={() => void submit()}>
          {busy === 'connect-google' ? 'Waiting for your browser…' : status.state === 'needsReconnect' && status.method === 'google' ? 'Reconnect Gmail…' : 'Connect Gmail…'}
        </Button>
        <SaveNote note={note} at="connect-google" />
      </div>
      {busy === 'connect-google' && <p className="set-hint">Finish signing in in your browser. Folio waits up to 5 minutes.</p>}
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
