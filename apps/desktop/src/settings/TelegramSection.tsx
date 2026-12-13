import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useClient, type TelegramOptions, type TelegramReceiptMode, type TelegramStatus } from '../client';
import { Button, Checkbox } from '../ui';
import { TITLE_LANGUAGES } from './AiSection';
import { ConfirmDialog } from './ConfirmDialog';
import { SaveNote, errorText, when, type Note } from './shared';
import './mail.css';

const telegramKey = ['set-telegram'] as const;
const TOKEN_RE = /^\d{6,15}:[A-Za-z0-9_-]{20,128}$/;

const RECEIPT_MODES: { value: TelegramReceiptMode; label: string }[] = [
  { value: 'auto', label: 'Auto-detect receipts (recommended)' },
  { value: 'always', label: 'Parse all photos as receipts' },
  { value: 'command', label: 'Only when captioned /receipt' },
];

/**
 * Telegram bot intake. Connecting is the host's: it discloses Telegram server transit and
 * the ~24h polling window, stores the token in the OS credential store, and pairs via a
 * one-time `/start <code>` message in the user's private chat.
 */
export function TelegramSection() {
  const client = useClient();
  const qc = useQueryClient();
  const tg = useQuery({
    queryKey: telegramKey,
    queryFn: () => client.getTelegramStatus(),
    refetchInterval: (q) => (q.state.data?.state === 'pairing' ? 3_000 : 15_000),
  });
  const [note, setNote] = useState<Note>(null);
  const [busy, setBusy] = useState<'connect' | 'check' | 'disconnect' | null>(null);

  const run = async (what: NonNullable<typeof busy>, op: () => Promise<TelegramStatus>, done: (s: TelegramStatus) => string) => {
    setBusy(what);
    try {
      const s = await op();
      qc.setQueryData(telegramKey, s);
      setNote({ at: what, ok: true, text: done(s) });
      return true;
    } catch (e) {
      setNote({ at: what, ok: false, text: errorText(e) });
      return false;
    } finally {
      setBusy(null);
    }
  };

  const s = tg.data;
  return (
    <>
      <section className="set-group" aria-labelledby="set-h-telegram">
        <h3 id="set-h-telegram">Telegram bot</h3>
        <p>Send PDFs, photos, or receipts to your bot to import into Inbox (messages expire on Telegram after ~24h if closed).</p>
        {tg.isPending ? (
          <p className="subtle">Checking…</p>
        ) : tg.isError ? (
          <p className="set-error">{errorText(tg.error)}</p>
        ) : (
          <>
            <TelegramStateCard status={s!} />
            <SaveNote note={note} at="disconnect" />
            {(s!.state === 'off' || s!.state === 'needsReconnect') && (
              <ConnectForm
                status={s!}
                busy={busy === 'connect'}
                note={note}
                connect={(botToken) =>
                  run('connect', () => client.connectTelegram({ botToken }), (r) =>
                    r.state === 'pairing' ? `Bot @${r.botUsername ?? 'folio_bot'} ready to pair` : 'Connected',
                  )
                }
              />
            )}
            {s!.state === 'pairing' && <PairingBox status={s!} />}
            {s!.state !== 'off' && (
              <div className="set-row">
                {(s!.state === 'connected' || s!.state === 'pairing') && (
                  <Button
                    icon="refresh"
                    disabled={busy !== null}
                    onClick={() =>
                      void run('check', () => client.checkTelegramNow(), (r) =>
                        r.lastError ? 'Checked, with a problem' : r.state === 'connected' ? 'Checked' : 'Still waiting for /start',
                      )
                    }
                  >
                    {busy === 'check' ? 'Checking…' : 'Check now'}
                  </Button>
                )}
                <Button
                  disabled={busy !== null}
                  onClick={() =>
                    void run('disconnect', () => client.disconnectTelegram(), () => 'Disconnected. Imported documents stay in your library.')
                  }
                >
                  {s!.state === 'pairing' ? 'Cancel pairing' : 'Disconnect'}
                </Button>
                <SaveNote note={note} at="check" />
              </div>
            )}
          </>
        )}
      </section>
      {s && <OptionsSection status={s} saved={(next) => qc.setQueryData(telegramKey, next)} />}
    </>
  );
}

function TelegramStateCard({ status: s }: { status: TelegramStatus }) {
  const counts = `${s.imported} imported (${s.receipts} receipts) · ${s.duplicates} already in library · ${s.failed} could not be imported`;
  const bot = s.botUsername ? `@${s.botUsername}` : 'Telegram bot';
  const [tone, title, detail] =
    s.state === 'connected'
      ? [
          'local',
          `Connected: ${bot}${s.pairedUser ? ` (${s.pairedUser})` : ''}`,
          s.lastCheckAt ? `Last checked ${when(s.lastCheckAt)}. ${counts}.` : `Ready. ${counts}.`,
        ]
      : s.state === 'pairing'
        ? ['cloud', `Waiting to pair: ${bot}`, 'Send the one-time /start command below from your Telegram account to bind this bot to you.']
        : s.state === 'needsReconnect'
          ? ['cloud', `Needs reconnecting: ${bot}`, 'Telegram no longer accepts this bot token. Enter a new token below.']
          : ['off', 'Off', 'No bot connected.'];
  return (
    <div className="set-state" data-tone={tone}>
      <span className="set-dot" aria-hidden="true" />
      <span>
        <span className="set-strong">{title}</span>
        <span className="set-hint">{detail}</span>
        {s.lastError && (s.state === 'connected' || s.state === 'pairing' || s.state === 'needsReconnect') && (
          <span className="set-hint set-error">Last check: {s.lastError}</span>
        )}
      </span>
    </div>
  );
}

function ConnectForm({
  status,
  busy,
  note,
  connect,
}: {
  status: TelegramStatus;
  busy: boolean;
  note: Note;
  connect: (botToken: string) => Promise<boolean>;
}) {
  const [token, setToken] = useState('');
  const [confirming, setConfirming] = useState(false);
  const trimmed = token.trim();
  const ok = TOKEN_RE.test(trimmed);

  const submit = async () => {
    if (await connect(trimmed)) setToken('');
  };

  return (
    <div className="set-form">
      <details className="mail-setup">
        <summary className="set-strong">How to create a bot with @BotFather</summary>
        <ol className="mail-steps">
          <li>Open <b>@BotFather</b> in Telegram and send <span className="mono">/newbot</span>.</li>
          <li>Give your bot a name and a username ending in <span className="mono">bot</span>.</li>
          <li>Paste the HTTP API token below, then send the one-time <span className="mono">/start</span> code to pair.</li>
        </ol>
      </details>
      <label className="set-label-block">
        <span className="set-label">Bot token</span>
        <input
          className="set-input mono"
          type="password"
          value={token}
          spellCheck={false}
          autoComplete="off"
          placeholder="123456789:ABCdefGHI…"
          aria-invalid={trimmed !== '' && !ok}
          onChange={(e) => setToken(e.target.value)}
        />
        <span className="set-hint">Stored in OS keychain.</span>
      </label>
      <div className="set-row">
        <Button variant="primary" disabled={!ok || busy} onClick={() => setConfirming(true)}>
          {busy ? 'Connecting…' : status.state === 'needsReconnect' ? 'Reconnect bot…' : 'Connect bot…'}
        </Button>
        <SaveNote note={note} at="connect" />
      </div>
      {confirming && (
        <ConfirmDialog
          title="Connect Telegram bot?"
          body="Folio will poll Telegram for files sent to your paired bot and import them into Inbox. Your bot token is stored in the OS keychain."
          confirmLabel="Connect bot"
          icon="send"
          onConfirm={() => {
            setConfirming(false);
            void submit();
          }}
          onCancel={() => setConfirming(false)}
        />
      )}
    </div>
  );
}

function PairingBox({ status }: { status: TelegramStatus }) {
  const [copied, setCopied] = useState(false);
  const cmd = status.pairCode ? `/start ${status.pairCode}` : '/start';
  const deepLink =
    status.botUsername && status.pairCode
      ? `https://t.me/${encodeURIComponent(status.botUsername)}?start=${encodeURIComponent(status.pairCode)}`
      : null;

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(cmd);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // clipboard unavailable
    }
  };

  return (
    <div className="set-form">
      <div className="tg-pair-box">
        <code className="tg-code mono">{cmd}</code>
        <Button onClick={() => void copy()}>{copied ? 'Copied' : 'Copy'}</Button>
        {deepLink && (
          <a className="tg-link" href={deepLink} target="_blank" rel="noreferrer">
            Open in Telegram
          </a>
        )}
      </div>
      <span className="set-hint">Send this exact command to @{status.botUsername ?? 'your bot'} in a private chat. Folio checks automatically.</span>
    </div>
  );
}

function OptionsSection({ status, saved }: { status: TelegramStatus; saved: (s: TelegramStatus) => void }) {
  const client = useClient();
  const [receiptMode, setReceiptMode] = useState<TelegramReceiptMode>(status.options.receiptMode);
  const [replyConfirmations, setReplyConfirmations] = useState(status.options.replyConfirmations);
  const [translateTo, setTranslateTo] = useState(status.options.translateReceiptsTo);
  const [note, setNote] = useState<Note>(null);

  const save = async () => {
    const options: TelegramOptions = {
      receiptMode,
      replyConfirmations,
      translateReceiptsTo: translateTo,
    };
    try {
      const next = await client.setTelegramOptions(options);
      saved(next);
      setReceiptMode(next.options.receiptMode);
      setReplyConfirmations(next.options.replyConfirmations);
      setTranslateTo(next.options.translateReceiptsTo);
      setNote({ at: 'options', ok: true, text: 'Saved' });
    } catch (e) {
      setNote({ at: 'options', ok: false, text: errorText(e) });
    }
  };

  return (
    <section className="set-group" aria-labelledby="set-h-tg-options">
      <h3 id="set-h-tg-options">How files are processed</h3>
      <label className="set-label-block">
        <span className="set-label">Structured receipt parsing</span>
        <select className="set-input" value={receiptMode} onChange={(e) => setReceiptMode(e.target.value as TelegramReceiptMode)}>
          {RECEIPT_MODES.map((m) => (
            <option key={m.value} value={m.value}>
              {m.label}
            </option>
          ))}
        </select>
      </label>
      <label className="set-label-block">
        <span className="set-label">Translate receipt items</span>
        <select className="set-input" value={translateTo} onChange={(e) => setTranslateTo(e.target.value)}>
          <option value="">Off (keep original language)</option>
          {TITLE_LANGUAGES.filter((l) => l.code).map((l) => (
            <option key={l.code} value={l.code}>
              {l.label}
            </option>
          ))}
        </select>
      </label>
      <div className="set-row">
        <Checkbox checked={replyConfirmations} onChange={(e) => setReplyConfirmations(e.target.checked)}>
          <span className="set-strong">Send confirmation replies in Telegram</span>
          <span className="set-hint">Replies with the saved title, item count, and total for receipts.</span>
        </Checkbox>
      </div>
      <details className="mail-setup">
        <summary className="set-hint">Caption commands (/receipt, /doc, albums)</summary>
        <ul className="tg-tips">
          <li>Caption with <span className="mono">/receipt</span> to parse line items, or <span className="mono">/doc</span> to skip.</li>
          <li>Other captions are saved as a searchable note on the document.</li>
          <li>Send multiple photos as an album to combine into one document.</li>
        </ul>
      </details>
      <div className="set-row">
        <Button onClick={() => void save()}>Save options</Button>
        <SaveNote note={note} at="options" />
      </div>
    </section>
  );
}

/** "From Telegram: @sender · Receipt · caption" for a document imported via Telegram; nothing otherwise. */
export function TelegramSourceLine({ documentId }: { documentId: string }) {
  const client = useClient();
  const src = useQuery({
    queryKey: ['telegram-source', documentId],
    queryFn: () => client.getTelegramSource(documentId),
    staleTime: Infinity,
  });
  const m = src.data;
  if (!m) return null;
  return (
    <p className="mail-source" title={m.receivedAt ? `Received ${when(m.receivedAt)}` : undefined}>
      From Telegram: {m.sender || 'paired chat'}
      {m.isReceipt && ' · Receipt'}
      {m.caption && <> · {m.caption}</>}
    </p>
  );
}
