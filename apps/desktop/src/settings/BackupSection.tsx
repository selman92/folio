import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { useApp } from '../app/state';
import { useClient, type BackupProgress, type BackupStage, type ExportConflict } from '../client';
import { Button, Checkbox, Icon, formatBytes } from '../ui';
import { computeBackupMetrics, formatEta, startBackupRun, useBackupProgress } from './backupProgress';
import { PathField, errorText, setKeys, when } from './shared';

export { computeBackupMetrics, formatEta };

type Flow = 'backup' | 'restore' | 'export';
type Result = { flow: Flow; ok: boolean; body: ReactNode } | null;

/**
 * Back up, restore and export. Each flow is an inline form with its own confirm step.
 * Passphrases live only in the open form's state for the length of the request.
 */
export function BackupSection() {
  const client = useClient();
  const qc = useQueryClient();
  const status = useQuery({ queryKey: setKeys.backup, queryFn: () => client.getBackupStatus() });
  const backupRun = useBackupProgress((st) => st.run);
  const clearOutcome = useBackupProgress((st) => st.clearOutcome);
  const [flow, setFlow] = useState<Flow | null>(null);
  const [result, setResult] = useState<Result>(null);
  const [now, setNow] = useState(() => Date.now());
  const s = status.data;

  useEffect(() => {
    if (!backupRun?.running) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [backupRun?.running]);

  useEffect(() => {
    if (backupRun && !backupRun.running && backupRun.receipt && flow === 'backup') {
      setFlow(null);
    }
  }, [backupRun, flow]);

  // If a backup finished while the user had closed Settings or left the form open, show its outcome cleanly.
  const backupOutcome: Result =
    backupRun && !backupRun.running && backupRun.receipt
      ? {
          flow: 'backup',
          ok: backupRun.receipt.verified,
          body: backupRun.receipt.verified ? (
            <>Backup verified: {backupRun.receipt.documents} documents, {formatBytes(backupRun.receipt.bytes)}, saved as <span className="mono">{backupRun.receipt.path}</span>.</>
          ) : (
            <>The backup was written to <span className="mono">{backupRun.receipt.path}</span> but could not be verified. Do not rely on it: try again or choose another destination.</>
          ),
        }
      : result?.flow === 'backup'
        ? result
        : null;

  const open = (f: Flow) => {
    if (f === 'backup') clearOutcome();
    setFlow(f);
    setResult(null);
  };
  const finish = (r: NonNullable<Result>) => {
    setFlow(null);
    setResult(r);
    if (r.flow === 'backup') void qc.invalidateQueries({ queryKey: setKeys.backup });
  };
  /** Always mounted, so the outcome is announced. */
  const outcome = (f: Flow) => {
    const shown = f === 'backup' ? backupOutcome : result?.flow === f ? result : null;
    return (
      <div role="status" className="set-result-host">
        {shown && <div className={`set-result${shown.ok ? '' : ' set-result-warn'}`}>{shown.body}</div>}
      </div>
    );
  };

  return (
    <>
      <section className="set-group" aria-labelledby="set-h-backup">
        <h3 id="set-h-backup">Backup</h3>
        <p>Create an encrypted snapshot of your library and originals.</p>
        {status.isError ? (
          <p className="set-error">{errorText(status.error)}</p>
        ) : !s ? null : s.lastVerifiedAt === null ? (
          <p className="set-warn"><Icon name="alert" size={14} /> No verified backup yet.</p>
        ) : s.stale ? (
          <p className="set-warn"><Icon name="alert" size={14} /> Last backup: {when(s.lastVerifiedAt)}.</p>
        ) : (
          <p className="set-okline">
            <span className="set-dot set-dot-ok" aria-hidden="true" /> Last verified backup {when(s.lastVerifiedAt)}
            {s.destination && <> to <span className="mono">{s.destination}</span></>}
          </p>
        )}
        {backupRun?.running ? (
          <div className="set-form">
            <BackupProgressCard
              progress={backupRun.progress}
              phaseStartedAt={backupRun.phaseStartedAt}
              now={now}
              destination={backupRun.destination}
            />
            <p className="set-hint">Runs in the background — you can close Settings safely and track progress at the bottom left.</p>
          </div>
        ) : flow === 'backup' ? (
          <BackupForm initialDest={s?.destination ?? ''} runError={backupRun?.error ?? ''} onCancel={() => setFlow(null)} />
        ) : (
          <>
            {backupRun?.error && <p className="set-error" role="alert">{backupRun.error}</p>}
            <div className="set-row"><Button variant="primary" icon="shield" onClick={() => open('backup')}>Back up now…</Button></div>
          </>
        )}
        {outcome('backup')}
      </section>

      <section className="set-group" aria-labelledby="set-h-restore">
        <h3 id="set-h-restore">Restore from backup</h3>
        <p>Restores into a new empty folder without modifying your current library.</p>
        {flow === 'restore' ? (
          <RestoreForm onCancel={() => setFlow(null)} onDone={finish} />
        ) : (
          <div className="set-row"><Button icon="refresh" onClick={() => open('restore')}>Restore from backup…</Button></div>
        )}
        {outcome('restore')}
      </section>

      <section className="set-group" aria-labelledby="set-h-export">
        <h3 id="set-h-export">Export everything</h3>
        <p>Copy all active originals to a folder (existing files are skipped).</p>
        {flow === 'export' ? (
          <ExportForm onCancel={() => setFlow(null)} onDone={finish} />
        ) : (
          <div className="set-row"><Button icon="download" onClick={() => open('export')}>Export everything…</Button></div>
        )}
        {outcome('export')}
      </section>
    </>
  );
}

interface FormProps {
  onCancel: () => void;
  onDone: (r: NonNullable<Result>) => void;
}

/** Runs one request with busy and error state; the error text never contains `secret`. */
function useRequest() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const run = async (request: () => Promise<void>, secret = '') => {
    setBusy(true);
    setError('');
    try {
      await request();
    } catch (e) {
      setError(errorText(e, secret));
    } finally {
      setBusy(false);
    }
  };
  return { busy, error, run };
}

function Actions({ busy, ready, label, onCancel }: { busy: boolean; ready: boolean; label: string; onCancel: () => void }) {
  return (
    <div className="set-row">
      <Button type="submit" variant="primary" disabled={!ready || busy}>{busy ? 'Working…' : label}</Button>
      <Button onClick={onCancel} disabled={busy}>Cancel</Button>
    </div>
  );
}

function Passphrase({ label, value, onChange, invalid, autoComplete }: {
  label: string; value: string; onChange: (v: string) => void; invalid?: boolean; autoComplete: string;
}) {
  return (
    <label className="set-label-block">
      <span className="set-label">{label}</span>
      <input
        className="set-input"
        type="password"
        value={value}
        autoComplete={autoComplete}
        spellCheck={false}
        aria-invalid={invalid || undefined}
        onChange={(e) => onChange(e.target.value)}
      />
    </label>
  );
}

const STAGE_ORDER: { id: BackupStage; label: string }[] = [
  { id: 'preparing', label: 'Snapshot' },
  { id: 'archiving', label: 'Encrypt' },
  { id: 'verifying', label: 'Verify' },
];

const STAGE_RANK: Record<BackupStage, number> = {
  preparing: 0,
  archiving: 1,
  verifying: 2,
  finalizing: 3,
};

function BackupProgressCard({
  progress,
  phaseStartedAt,
  now,
  destination,
}: {
  progress: BackupProgress;
  phaseStartedAt: number;
  now: number;
  destination?: string;
}) {
  const { percent, indeterminate, etaSeconds, headline } = computeBackupMetrics(progress, Math.max(0, now - phaseStartedAt));
  const rank = STAGE_RANK[progress.stage];
  const radius = 17;
  const circumference = 2 * Math.PI * radius;
  const dashOffset = circumference * (1 - percent / 100);
  const fmtCount = (v: number) => v.toLocaleString('en-US');

  return (
    <div className="bk-progress" role="status" aria-live="polite" aria-label="Backup progress">
      <div className="bk-progress-top">
        <div className="bk-emblem" data-stage={progress.stage} aria-hidden="true">
          <span className="bk-aura" />
          <svg className="bk-orbit" viewBox="0 0 44 44">
            <circle className="bk-orbit-dash" cx="22" cy="22" r="20.5" />
          </svg>
          <svg className="bk-ring" viewBox="0 0 44 44">
            <circle className="bk-ring-bg" cx="22" cy="22" r={radius} />
            <circle
              className={`bk-ring-fg${indeterminate ? ' is-indet' : ''}`}
              cx="22"
              cy="22"
              r={radius}
              strokeDasharray={circumference}
              strokeDashoffset={indeterminate ? circumference * 0.72 : dashOffset}
            />
          </svg>
          <span className="bk-emblem-icon">
            <Icon name={progress.stage === 'verifying' || progress.stage === 'finalizing' ? 'check' : 'shield'} size={16} />
          </span>
        </div>

        <div className="bk-head-copy">
          <div className="bk-head-row">
            <span className="bk-stage-title">{headline}</span>
            <span className="bk-pct mono">{indeterminate ? '…' : `${percent}%`}</span>
          </div>
          <div className="bk-meta mono">
            {progress.filesTotal > 0 ? (
              <span>
                {fmtCount(progress.filesDone)} / {fmtCount(progress.filesTotal)} files
                {progress.bytesTotal > 0 && ` · ${formatBytes(progress.bytesDone)} / ${formatBytes(progress.bytesTotal)}`}
              </span>
            ) : (
              <span>Preparing encrypted snapshot…</span>
            )}
            <span className="bk-eta">{formatEta(etaSeconds)}</span>
          </div>
          {destination && <span className="bk-dest mono trunc" title={destination}>{destination}</span>}
        </div>
      </div>

      <div
        className="bk-track"
        role="progressbar"
        aria-label="Backup progress"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={indeterminate ? undefined : percent}
      >
        <div
          className={`bk-fill${indeterminate ? ' is-indet' : ''}`}
          style={indeterminate ? undefined : { width: `${percent}%` }}
        />
      </div>

      <ol className="bk-steps" aria-label="Backup stages">
        {STAGE_ORDER.map((step, i) => {
          const state = rank > i ? 'done' : rank === i ? 'active' : 'pending';
          return (
            <li key={step.id} className={`bk-step is-${state}`}>
              <span className="bk-step-dot" aria-hidden="true">
                {state === 'done' && <Icon name="check" size={9} />}
              </span>
              <span className="bk-step-label">{step.label}</span>
            </li>
          );
        })}
      </ol>
    </div>
  );
}

function BackupForm({ initialDest, runError, onCancel }: { initialDest: string; runError: string; onCancel: () => void }) {
  const client = useClient();
  const qc = useQueryClient();
  const [dest, setDest] = useState(initialDest);
  const [pass, setPass] = useState('');
  const [again, setAgain] = useState('');
  const [picking, setPicking] = useState(false);
  const [error, setError] = useState('');
  const mismatch = again !== '' && again !== pass;
  const ready = !!dest && !!pass && pass === again;
  const shownError = error || runError;

  const pick = async () => {
    setPicking(true);
    setError('');
    try {
      setDest((await client.pickDirectory()) ?? dest);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setPicking(false);
    }
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!ready || picking) return;
    const secret = pass;
    setPass('');
    setAgain('');
    setError('');
    void startBackupRun(client, qc, dest, secret);
  };

  return (
    <form className="set-form" onSubmit={submit} aria-label="Back up now">
      <PathField label="Destination" value={dest} empty="No folder chosen" pick={() => void pick()} />
      <Passphrase label="Passphrase" value={pass} onChange={setPass} autoComplete="new-password" />
      <Passphrase label="Enter the passphrase again" value={again} onChange={setAgain} invalid={mismatch} autoComplete="new-password" />
      {mismatch && <p className="set-error" role="alert">The passphrases do not match.</p>}
      <p className="set-warn">
        <Icon name="lock" size={14} /> Passphrase is not stored and cannot be recovered.
      </p>
      {shownError && <p className="set-error" role="alert">{shownError}</p>}
      <Actions busy={picking} ready={ready} label="Back up" onCancel={onCancel} />
    </form>
  );
}

function RestoreForm({ onCancel, onDone }: FormProps) {
  const client = useClient();
  const [archive, setArchive] = useState('');
  const [target, setTarget] = useState('');
  const [pass, setPass] = useState('');
  const { busy, error, run } = useRequest();
  const ready = !!archive && !!target && !!pass;

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!ready || busy) return;
    void run(async () => {
      const r = await client.restoreBackup({ archivePath: archive, targetDir: target, passphrase: pass });
      setPass('');
      onDone({
        flow: 'restore',
        ok: r.verified,
        body: r.verified ? (
          <>
            Restored and verified {r.documents} documents into <span className="mono">{r.libraryDir}</span>. Your current library is unchanged.
            <OpenRestored dir={r.libraryDir} />
          </>
        ) : (
          <>Restored {r.documents} documents into <span className="mono">{r.libraryDir}</span>, but the check found problems. Do not rely on this copy. Your current library is unchanged.</>
        ),
      });
    }, pass);
  };

  return (
    <form className="set-form" onSubmit={submit} aria-label="Restore from backup">
      <PathField
        label="Backup file"
        value={archive}
        empty="No backup chosen"
        pick={() => void run(async () => setArchive((await client.pickFile([{ name: 'Folio backup', extensions: ['folio'] }])) ?? archive))}
      />
      <Passphrase label="Backup passphrase" value={pass} onChange={setPass} autoComplete="current-password" />
      <PathField label="Restore into" value={target} empty="Choose an empty folder" pick={() => void run(async () => setTarget((await client.pickDirectory()) ?? target))} />
      {error && <p className="set-error" role="alert">{error}</p>}
      <Actions busy={busy} ready={ready} label="Restore" onCancel={onCancel} />
    </form>
  );
}

/** Switches Folio to the restored library; everything on screen reloads from it. */
function OpenRestored({ dir }: { dir: string }) {
  const client = useClient();
  const qc = useQueryClient();
  const { busy, error, run } = useRequest();
  return (
    <span className="set-row">
      <Button
        variant="primary"
        disabled={busy}
        onClick={() => void run(async () => {
          await client.openLibrary(dir);
          useApp.getState().closeSettings();
          useApp.getState().setScope({ kind: 'library' });
          await qc.invalidateQueries();
        })}
      >
        Open restored library
      </Button>
      {error && <span className="set-error" role="alert">{error}</span>}
    </span>
  );
}

function ExportForm({ onCancel, onDone }: FormProps) {
  const client = useClient();
  const [dest, setDest] = useState('');
  const [useTitles, setUseTitles] = useState(true);
  const [includeManifest, setIncludeManifest] = useState(true);
  const [onConflict, setOnConflict] = useState<ExportConflict>('skip');
  const { busy, error, run } = useRequest();

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!dest || busy) return;
    void run(async () => {
      const r = await client.exportDocuments({ documentIds: null, destinationDir: dest, useTitles, includeManifest, onConflict });
      onDone({
        flow: 'export',
        ok: true,
        body: (
          <>
            Exported {r.written} {r.written === 1 ? 'file' : 'files'}
            {r.skipped > 0 && <>, skipped {r.skipped} that already existed</>}.
            {r.manifestPath && <> Manifest: <span className="mono">{r.manifestPath}</span></>}
          </>
        ),
      });
    });
  };

  return (
    <form className="set-form" onSubmit={submit} aria-label="Export everything">
      <PathField label="Destination" value={dest} empty="No folder chosen" pick={() => void run(async () => setDest((await client.pickDirectory()) ?? dest))} />
      <Checkbox checked={useTitles} onChange={(e) => setUseTitles(e.target.checked)}>
        Use document titles as filenames
      </Checkbox>
      <Checkbox checked={includeManifest} onChange={(e) => setIncludeManifest(e.target.checked)}>
        Include JSON manifest and CSV
      </Checkbox>
      <fieldset className="set-field">
        <legend>When a file with the same name is already there</legend>
        <div className="set-seg">
          <label><input type="radio" name="set-conflict" checked={onConflict === 'skip'} onChange={() => setOnConflict('skip')} />Skip it</label>
          <label><input type="radio" name="set-conflict" checked={onConflict === 'rename'} onChange={() => setOnConflict('rename')} />Keep both</label>
        </div>
      </fieldset>
      {error && <p className="set-error" role="alert">{error}</p>}
      <Actions busy={busy} ready={!!dest} label="Export" onCancel={onCancel} />
    </form>
  );
}
