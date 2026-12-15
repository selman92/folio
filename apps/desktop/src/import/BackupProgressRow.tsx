import { useEffect, useState } from 'react';
import { useApp } from '../app/state';
import {
  BACKUP_OUTCOME_MS,
  computeBackupMetrics,
  formatEta,
  useBackupProgress,
  type BackupRun,
} from '../settings/backupProgress';
import { IconButton, formatBytes } from '../ui';

const troubled = (r: BackupRun) => !r.running && (!!r.error || (r.receipt !== null && !r.receipt.verified));

/**
 * Backup run to display in the bottom-left progress dock: active while running, briefly after
 * verified completion, or until dismissed when it failed / could not be verified.
 */
export function useBackupIndicator() {
  const run = useBackupProgress((s) => s.run);
  const dismissDock = useBackupProgress((s) => s.dismissDock);
  const endedCleanly = !!run && !run.running && !troubled(run);

  useEffect(() => {
    if (!run || !endedCleanly || run.dockDismissed) return;
    const t = setTimeout(() => dismissDock(), BACKUP_OUTCOME_MS);
    return () => clearTimeout(t);
  }, [run, endedCleanly, dismissDock]);

  const shown = !!run && !run.dockDismissed;
  return { run: shown ? run : null, dismiss: dismissDock };
}

/** Compact bottom-left dock row for an active or recently finished backup. Clicking opens Settings > Backup. */
export function BackupRow({ run, dismiss }: { run: BackupRun; dismiss: () => void }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!run.running) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [run.running]);

  const isTroubled = troubled(run);
  const metrics = computeBackupMetrics(run.progress, Math.max(0, now - run.phaseStartedAt));
  const fmt = (v: number) => v.toLocaleString('en-US');

  let title: string;
  let detail: string;
  if (run.running) {
    title = metrics.indeterminate ? `${metrics.shortStage}…` : `${metrics.shortStage} · ${metrics.percent}%`;
    detail =
      run.progress.filesTotal > 0
        ? `${fmt(run.progress.filesDone)}/${fmt(run.progress.filesTotal)} files · ${formatEta(metrics.etaSeconds)}`
        : 'Preparing encrypted snapshot…';
  } else if (run.error) {
    title = 'Backup failed';
    detail = run.error;
  } else if (run.receipt && !run.receipt.verified) {
    title = 'Backup unverified';
    detail = 'Written, but verification failed';
  } else if (run.receipt) {
    title = 'Backup verified';
    detail = `${fmt(run.receipt.documents)} docs · ${formatBytes(run.receipt.bytes)}`;
  } else {
    title = 'Backup finished';
    detail = '';
  }

  return (
    <div className="imp-mail imp-backup">
      <div className="imp-row">
        <span className={`imp-dot ${run.running ? 'is-working' : isTroubled ? '' : 'is-done'}`} aria-hidden="true" />
        <button
          type="button"
          className="imp-mail-open grow"
          onClick={() => useApp.getState().openSettings('backup')}
        >
          <span className="imp-row-title trunc">{title}</span>
          {detail && <span className="imp-row-sub trunc">{detail}</span>}
        </button>
        {isTroubled && <IconButton icon="close" label="Dismiss backup status" size={14} onClick={dismiss} />}
      </div>
      {run.running && (
        <div
          className="imp-bk-track"
          role="progressbar"
          aria-label="Background backup progress"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={metrics.indeterminate ? undefined : metrics.percent}
        >
          <div
            className={`imp-bk-fill${metrics.indeterminate ? ' is-indet' : ''}`}
            style={metrics.indeterminate ? undefined : { width: `${metrics.percent}%` }}
          />
        </div>
      )}
    </div>
  );
}
