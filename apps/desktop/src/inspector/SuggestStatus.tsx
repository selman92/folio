import { useEffect, useState } from 'react';
import { useApp } from '../app/state';
import type { AiSettings } from '../client';
import { agentName } from '../settings/AiSection';
import { Icon } from '../ui';
import { clearSuggestJob, isSuggestActive, type SuggestJob } from './suggestProgress';

export function SuggestSpinner() {
  return (
    <svg className="insp-spinner" width={14} height={14} viewBox="0 0 16 16" aria-hidden="true">
      <circle className="insp-spinner-track" cx="8" cy="8" r="6" />
      <circle className="insp-spinner-arc" cx="8" cy="8" r="6" />
    </svg>
  );
}

function formatElapsed(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  const mins = Math.floor(seconds / 60);
  const rem = seconds % 60;
  return `${mins}m ${String(rem).padStart(2, '0')}s`;
}

export function suggestButtonLabel(
  job: SuggestJob | undefined,
  idleLabel: string,
  runningLabel = 'Analyzing…',
): string {
  if (job?.phase === 'queued') return job.paused ? 'Queued (paused)' : 'Queued…';
  if (job?.phase === 'running') return runningLabel;
  return idleLabel;
}

export function SuggestStatus({
  documentId,
  job,
  ai,
}: {
  documentId: string;
  job?: SuggestJob;
  ai?: AiSettings;
}) {
  const active = isSuggestActive(job);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!active || !job) return;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [active, job?.startedAt]);

  if (!job) return null;

  if (active) {
    const elapsed = Math.max(0, Math.floor((now - job.startedAt) / 1000));
    const provider = ai?.provider === 'cli' ? agentName(ai.cliPreset, ai.cliCommand) : null;
    const label = job.paused
      ? 'Queued — processing is paused'
      : job.phase === 'queued'
        ? provider
          ? `Queued for ${provider}…`
          : 'Queued for analysis…'
        : provider
          ? `Analyzing with ${provider}…`
          : 'Analyzing document…';
    const subHint =
      !job.paused && elapsed >= 6
        ? provider
          ? `Waiting for ${provider} response…`
          : 'Reading document & matching your folders…'
        : null;

    return (
      <div
        className="insp-suggest-progress"
        role="status"
        aria-live="polite"
        data-paused={job.paused ? 'true' : undefined}
      >
        <div className="insp-suggest-row">
          <SuggestSpinner />
          <span className="grow trunc">{label}</span>
          {elapsed >= 1 && <span className="insp-suggest-elapsed mono">{formatElapsed(elapsed)}</span>}
        </div>
        {subHint && <p className="insp-suggest-sub">{subHint}</p>}
        <div className="insp-progress-track" aria-hidden="true">
          <div className="insp-progress-bar" />
        </div>
      </div>
    );
  }

  if ((job.phase === 'done' || job.phase === 'failed') && job.message) {
    const tone = job.tone ?? (job.phase === 'failed' ? 'error' : 'info');
    return (
      <div className="insp-suggest-banner" data-tone={tone} role="status">
        <span className="insp-suggest-banner-icon" aria-hidden="true">
          <Icon name={tone === 'info' ? 'check' : 'alert'} size={13} />
        </span>
        <div className="insp-suggest-banner-body grow">
          <p className="insp-suggest-banner-text">{job.message}</p>
          {job.action === 'openAiSettings' && (
            <button
              type="button"
              className="insp-ai-link"
              onClick={() => useApp.getState().openSettings('ai')}
            >
              Open AI settings →
            </button>
          )}
        </div>
        <button
          type="button"
          className="insp-suggest-dismiss"
          aria-label="Dismiss status"
          title="Dismiss"
          onClick={() => clearSuggestJob(documentId)}
        >
          <Icon name="close" size={12} />
        </button>
      </div>
    );
  }

  return null;
}
