import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent, type ReactNode } from 'react';
import { useApp } from '../app/state';
import { useClient, type ExportConflict } from '../client';
import { Button, Checkbox, Icon, formatBytes } from '../ui';
import { PathField, errorText, setKeys, when } from './shared';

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
  const [flow, setFlow] = useState<Flow | null>(null);
  const [result, setResult] = useState<Result>(null);
  const s = status.data;

  const open = (f: Flow) => {
    setFlow(f);
    setResult(null);
  };
  const finish = (r: NonNullable<Result>) => {
    setFlow(null);
    setResult(r);
    if (r.flow === 'backup') void qc.invalidateQueries({ queryKey: setKeys.backup });
  };
  /** Always mounted, so the outcome is announced. */
  const outcome = (f: Flow) => (
    <div role="status" className="set-result-host">
      {result?.flow === f && <div className={`set-result${result.ok ? '' : ' set-result-warn'}`}>{result.body}</div>}
    </div>
  );

  return (
    <>
      <section className="set-group" aria-labelledby="set-h-backup">
        <h3 id="set-h-backup">Backup</h3>
        <p>
          A backup is an encrypted copy of your whole library, every original and the catalog, written to a folder you choose
          such as an external drive. Keep one away from this computer so you can recover your library if the computer is lost or breaks.
        </p>
        {status.isError ? (
          <p className="set-error">{errorText(status.error)}</p>
        ) : !s ? null : s.lastVerifiedAt === null ? (
          <p className="set-warn"><Icon name="alert" size={14} /> No verified backup yet. If this computer is lost, your library goes with it.</p>
        ) : s.stale ? (
          <p className="set-warn"><Icon name="alert" size={14} /> Your last verified backup is from {when(s.lastVerifiedAt)}. Back up again to include recent changes.</p>
        ) : (
          <p className="set-okline">
            <span className="set-dot set-dot-ok" aria-hidden="true" /> Last verified backup {when(s.lastVerifiedAt)}
            {s.destination && <> to <span className="mono">{s.destination}</span></>}
          </p>
        )}
        {flow === 'backup' ? (
          <BackupForm initialDest={s?.destination ?? ''} onCancel={() => setFlow(null)} onDone={finish} />
        ) : (
          <div className="set-row"><Button variant="primary" icon="shield" onClick={() => open('backup')}>Back up now…</Button></div>
        )}
        {outcome('backup')}
      </section>

      <section className="set-group" aria-labelledby="set-h-restore">
        <h3 id="set-h-restore">Restore from backup</h3>
        <p>Restore always goes into a separate, empty folder. Your current library is never replaced or changed.</p>
        {flow === 'restore' ? (
          <RestoreForm onCancel={() => setFlow(null)} onDone={finish} />
        ) : (
          <div className="set-row"><Button icon="refresh" onClick={() => open('restore')}>Restore from backup…</Button></div>
        )}
        {outcome('restore')}
      </section>

      <section className="set-group" aria-labelledby="set-h-export">
        <h3 id="set-h-export">Export everything</h3>
        <p>Copies the original of every document not in the trash to a folder you choose. Files already there are never overwritten.</p>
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

function BackupForm({ initialDest, onCancel, onDone }: FormProps & { initialDest: string }) {
  const client = useClient();
  const [dest, setDest] = useState(initialDest);
  const [pass, setPass] = useState('');
  const [again, setAgain] = useState('');
  const { busy, error, run } = useRequest();
  const mismatch = again !== '' && again !== pass;
  const ready = !!dest && !!pass && pass === again;

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!ready || busy) return;
    void run(async () => {
      const r = await client.backupNow({ destinationDir: dest, passphrase: pass });
      setPass('');
      setAgain('');
      onDone({
        flow: 'backup',
        ok: r.verified,
        body: r.verified ? (
          <>Backup verified: {r.documents} documents, {formatBytes(r.bytes)}, saved as <span className="mono">{r.path}</span>.</>
        ) : (
          <>The backup was written to <span className="mono">{r.path}</span> but could not be verified. Do not rely on it: try again or choose another destination.</>
        ),
      });
    }, pass);
  };

  return (
    <form className="set-form" onSubmit={submit} aria-label="Back up now">
      <PathField label="Destination" value={dest} empty="No folder chosen" pick={() => void run(async () => setDest((await client.pickDirectory()) ?? dest))} />
      <Passphrase label="Passphrase" value={pass} onChange={setPass} autoComplete="new-password" />
      <Passphrase label="Enter the passphrase again" value={again} onChange={setAgain} invalid={mismatch} autoComplete="new-password" />
      {mismatch && <p className="set-error" role="alert">The passphrases do not match.</p>}
      <p className="set-warn">
        <Icon name="lock" size={14} /> Folio does not store this passphrase and cannot recover it. Without it the backup can never
        be opened, so write it down and keep it somewhere away from this computer.
      </p>
      {error && <p className="set-error" role="alert">{error}</p>}
      <Actions busy={busy} ready={ready} label="Back up" onCancel={onCancel} />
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
        Name files by their title instead of the original filename
      </Checkbox>
      <Checkbox checked={includeManifest} onChange={(e) => setIncludeManifest(e.target.checked)}>
        Include a manifest: JSON with checksums, plus a CSV you can open in a spreadsheet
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
