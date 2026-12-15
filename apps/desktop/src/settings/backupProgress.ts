import type { QueryClient } from '@tanstack/react-query';
import { create } from 'zustand';
import {
  queryKeys,
  type BackupProgress,
  type BackupReceipt,
  type BackupStage,
  type DocumentClient,
} from '../client';
import { errorText } from './shared';

/** How long a verified backup stays in the bottom-left dock before clearing (errors stay until dismissed). */
export const BACKUP_OUTCOME_MS = 8000;

export interface BackupRun {
  startedAt: number;
  phaseStartedAt: number;
  destination: string;
  running: boolean;
  progress: BackupProgress;
  receipt: BackupReceipt | null;
  error: string | null;
  /** Hidden from the bottom-left dock once auto-cleared or dismissed by the user. */
  dockDismissed: boolean;
}

interface BackupProgressStore {
  run: BackupRun | null;
  dismissDock(): void;
  clearOutcome(): void;
  reset(): void;
}

export const useBackupProgress = create<BackupProgressStore>((set) => ({
  run: null,
  dismissDock: () =>
    set((s) => (s.run ? { run: { ...s.run, dockDismissed: true } } : s)),
  clearOutcome: () =>
    set((s) => (s.run && !s.run.running ? { run: null } : s)),
  reset: () => set({ run: null }),
}));

export function formatEta(seconds: number | null): string {
  if (seconds === null || !Number.isFinite(seconds)) return 'Estimating time…';
  if (seconds < 2) return 'Almost done…';
  const s = Math.ceil(seconds);
  if (s < 60) return `~${s}s left`;
  const m = Math.floor(s / 60);
  const remS = s % 60;
  if (m < 60) return remS > 0 ? `~${m}m ${remS}s left` : `~${m}m left`;
  const h = Math.floor(m / 60);
  const remM = m % 60;
  return remM > 0 ? `~${h}h ${remM}m left` : `~${h}h left`;
}

export function computeBackupMetrics(
  p: BackupProgress,
  phaseElapsedMs: number,
): { percent: number; indeterminate: boolean; etaSeconds: number | null; headline: string; shortStage: string } {
  const ratio =
    p.bytesTotal > 0
      ? Math.min(1, p.bytesDone / p.bytesTotal)
      : p.filesTotal > 0
        ? Math.min(1, p.filesDone / p.filesTotal)
        : 0;

  if (p.stage === 'preparing') {
    return {
      percent: 4,
      indeterminate: true,
      etaSeconds: null,
      headline: 'Snapshotting library & deriving key…',
      shortStage: 'Snapshotting',
    };
  }
  if (p.stage === 'archiving') {
    const percent = Math.min(64, Math.max(6, Math.round(6 + 58 * ratio)));
    let etaSeconds: number | null = null;
    if (p.bytesDone > 0 && p.bytesTotal > 0 && phaseElapsedMs >= 600) {
      const rate = p.bytesDone / (phaseElapsedMs / 1000);
      if (rate > 0) {
        const remWrite = Math.max(0, p.bytesTotal - p.bytesDone) / rate;
        const estVerify = (p.bytesTotal / rate) * 0.55;
        etaSeconds = remWrite + estVerify;
      }
    }
    return {
      percent,
      indeterminate: false,
      etaSeconds,
      headline: 'Encrypting & archiving files',
      shortStage: 'Backing up',
    };
  }
  if (p.stage === 'verifying') {
    const percent = Math.min(97, Math.max(65, Math.round(65 + 32 * ratio)));
    let etaSeconds: number | null = null;
    if (p.bytesDone > 0 && p.bytesTotal > 0 && phaseElapsedMs >= 400) {
      const rate = p.bytesDone / (phaseElapsedMs / 1000);
      if (rate > 0) etaSeconds = Math.max(0, p.bytesTotal - p.bytesDone) / rate;
    }
    return {
      percent,
      indeterminate: false,
      etaSeconds,
      headline: 'Verifying encrypted archive',
      shortStage: 'Verifying backup',
    };
  }
  return {
    percent: 99,
    indeterminate: false,
    etaSeconds: 1,
    headline: 'Sealing verified backup…',
    shortStage: 'Sealing backup',
  };
}

/** Updates the active backup run from core `backupProgress` events (lives in EventBridge). */
export function handleBackupProgressEvent(e: BackupProgress): void {
  useBackupProgress.setState((s) => {
    const t = Date.now();
    const cur = s.run;
    if (!cur || !cur.running) return s;
    const phaseStartedAt = cur.progress.stage !== e.stage ? t : cur.phaseStartedAt;
    return {
      run: {
        ...cur,
        phaseStartedAt,
        progress: {
          stage: e.stage,
          filesDone: e.filesDone,
          filesTotal: e.filesTotal,
          bytesDone: e.bytesDone,
          bytesTotal: e.bytesTotal,
        },
      },
    };
  });
}

let activeId = 0;

/**
 * Starts a backup detached from the Settings dialog lifecycle so closing Settings never interrupts
 * or hides progress. Passphrase is passed directly to `client.backupNow` and never stored in state.
 */
export async function startBackupRun(
  client: DocumentClient,
  qc: QueryClient,
  destinationDir: string,
  passphrase: string,
): Promise<{ ok: boolean; receipt?: BackupReceipt; error?: string }> {
  const runId = ++activeId;
  const t = Date.now();
  const initialProgress: BackupProgress = {
    stage: 'preparing' as BackupStage,
    filesDone: 0,
    filesTotal: 0,
    bytesDone: 0,
    bytesTotal: 0,
  };
  useBackupProgress.setState({
    run: {
      startedAt: t,
      phaseStartedAt: t,
      destination: destinationDir,
      running: true,
      progress: initialProgress,
      receipt: null,
      error: null,
      dockDismissed: false,
    },
  });

  try {
    const receipt = await client.backupNow({ destinationDir, passphrase });
    if (activeId === runId) {
      useBackupProgress.setState((s) =>
        s.run
          ? {
              run: {
                ...s.run,
                running: false,
                receipt,
                error: null,
                progress: { ...s.run.progress, stage: 'finalizing' },
              },
            }
          : s,
      );
      void qc.invalidateQueries({ queryKey: queryKeys.backupStatus });
    }
    return { ok: true, receipt };
  } catch (e) {
    const msg = errorText(e, passphrase);
    if (activeId === runId) {
      useBackupProgress.setState((s) =>
        s.run
          ? {
              run: {
                ...s.run,
                running: false,
                receipt: null,
                error: msg,
              },
            }
          : s,
      );
    }
    return { ok: false, error: msg };
  }
}
