import type { QueryClient } from '@tanstack/react-query';
import { create } from 'zustand';
import { useApp } from '../app/state';
import {
  isFolioError,
  queryKeys,
  type DocumentClient,
  type DocumentStageEvent,
  type LibraryStatus,
} from '../client';

export type SuggestPhase = 'queued' | 'running' | 'done' | 'failed';
export type SuggestTone = 'info' | 'warning' | 'error';
export type SuggestAction = 'openAiSettings';

export interface SuggestJob {
  phase: SuggestPhase;
  startedAt: number;
  requestedByUser: boolean;
  previousSuggestionId: string | null;
  paused?: boolean;
  message?: string;
  tone?: SuggestTone;
  action?: SuggestAction;
}

export const useSuggestProgress = create<{ jobs: Record<string, SuggestJob> }>(() => ({
  jobs: {},
}));

export const isSuggestActive = (job?: SuggestJob): boolean =>
  job?.phase === 'queued' || job?.phase === 'running';

export function clearSuggestJob(documentId: string): void {
  useSuggestProgress.setState((s) => {
    if (!(documentId in s.jobs)) return s;
    const { [documentId]: _, ...rest } = s.jobs;
    return { jobs: rest };
  });
}

export function resetSuggestProgress(): void {
  useSuggestProgress.setState({ jobs: {} });
}

function setSuggestJob(documentId: string, job: SuggestJob): void {
  useSuggestProgress.setState((s) => ({
    jobs: { ...s.jobs, [documentId]: job },
  }));
}

function classifyDetail(detail: string): { tone: 'info' | 'warning'; action?: SuggestAction } {
  const action: SuggestAction | undefined = /Settings/i.test(detail) ? 'openAiSettings' : undefined;
  const warning =
    /failed|not found|not confirmed|command changed|excluded|turned off|No readable text|still being extracted|fell back/i.test(
      detail,
    );
  return { tone: warning ? 'warning' : 'info', action };
}

async function reconcileSuggestDone(
  client: DocumentClient,
  qc: QueryClient,
  documentId: string,
  expectedStartedAt?: number,
  detail?: string,
): Promise<void> {
  const cur = useSuggestProgress.getState().jobs[documentId];
  if (!cur || (expectedStartedAt !== undefined && cur.startedAt !== expectedStartedAt)) {
    return;
  }

  let fresh;
  try {
    fresh = await qc.fetchQuery({
      queryKey: queryKeys.suggestion(documentId),
      queryFn: () => client.getSuggestion(documentId),
      staleTime: 0,
    });
  } catch (e) {
    const latest = useSuggestProgress.getState().jobs[documentId];
    if (!latest || latest.startedAt !== cur.startedAt) return;
    if (latest.requestedByUser) {
      setSuggestJob(documentId, {
        ...latest,
        phase: 'failed',
        paused: false,
        tone: 'error',
        action: undefined,
        message: isFolioError(e) ? e.message : 'Could not load suggestions.',
      });
    } else {
      clearSuggestJob(documentId);
    }
    return;
  }

  const latest = useSuggestProgress.getState().jobs[documentId];
  if (!latest || latest.startedAt !== cur.startedAt) return;

  const hasNewSuggestion = Boolean(
    fresh && (!latest.previousSuggestionId || fresh.id !== latest.previousSuggestionId),
  );
  const trimmedDetail = detail?.trim() || undefined;

  if (hasNewSuggestion && fresh) {
    if (trimmedDetail && latest.requestedByUser) {
      const meta = classifyDetail(trimmedDetail);
      setSuggestJob(documentId, {
        ...latest,
        phase: 'done',
        paused: false,
        previousSuggestionId: fresh.id,
        message: trimmedDetail,
        tone: meta.tone,
        action: meta.action,
      });
    } else {
      clearSuggestJob(documentId);
    }
    return;
  }

  if (latest.requestedByUser) {
    const fallbackMessage = latest.previousSuggestionId
      ? 'No additional AI suggestions found.'
      : 'No new filing suggestions for this document.';
    const message = trimmedDetail || fallbackMessage;
    const meta = trimmedDetail ? classifyDetail(trimmedDetail) : { tone: 'info' as const, action: undefined };
    setSuggestJob(documentId, {
      ...latest,
      phase: 'done',
      paused: false,
      message,
      tone: meta.tone,
      action: meta.action,
    });
  } else {
    clearSuggestJob(documentId);
  }
}

export async function startSuggestion(
  client: DocumentClient,
  qc: QueryClient,
  documentId: string,
  opts?: { previousSuggestionId?: string | null },
): Promise<void> {
  const startedAt = Date.now();
  setSuggestJob(documentId, {
    phase: 'queued',
    startedAt,
    requestedByUser: true,
    previousSuggestionId: opts?.previousSuggestionId ?? null,
    paused: false,
  });

  try {
    await client.requestSuggestion(documentId);
  } catch (e) {
    const message = isFolioError(e) ? e.message : 'Could not start AI suggestion.';
    const cur = useSuggestProgress.getState().jobs[documentId];
    if (cur && cur.startedAt === startedAt) {
      setSuggestJob(documentId, {
        ...cur,
        phase: 'failed',
        paused: false,
        tone: 'error',
        action: undefined,
        message,
      });
    }
    useApp.getState().showToast(`Could not save: ${message}`);
    return;
  }

  const afterRequest = useSuggestProgress.getState().jobs[documentId];
  if (!afterRequest || afterRequest.startedAt !== startedAt || afterRequest.phase !== 'queued') {
    return;
  }

  const status = await client.getLibraryStatus().catch(() => null);
  const afterStatus = useSuggestProgress.getState().jobs[documentId];
  if (!afterStatus || afterStatus.startedAt !== startedAt || afterStatus.phase !== 'queued') {
    return;
  }

  if (status?.processingPaused) {
    setSuggestJob(documentId, { ...afterStatus, paused: true });
  }
  if (status && status.pendingJobs === 0) {
    await reconcileSuggestDone(client, qc, documentId, startedAt);
  }
}

export function handleSuggestStageEvent(
  e: DocumentStageEvent,
  client: DocumentClient,
  qc: QueryClient,
): void {
  if (e.stage !== 'suggest') return;
  const prev = useSuggestProgress.getState().jobs[e.documentId];

  if (e.state === 'started') {
    setSuggestJob(e.documentId, {
      phase: 'running',
      startedAt: prev?.startedAt ?? Date.now(),
      requestedByUser: prev?.requestedByUser ?? false,
      previousSuggestionId: prev?.previousSuggestionId ?? null,
      paused: false,
    });
    return;
  }

  if (e.state === 'done') {
    if (prev) {
      void reconcileSuggestDone(client, qc, e.documentId, prev.startedAt, e.detail);
    } else {
      void qc.invalidateQueries({ queryKey: queryKeys.suggestion(e.documentId) });
    }
    return;
  }

  if (e.state === 'failed') {
    setSuggestJob(e.documentId, {
      phase: 'failed',
      startedAt: prev?.startedAt ?? Date.now(),
      requestedByUser: prev?.requestedByUser ?? false,
      previousSuggestionId: prev?.previousSuggestionId ?? null,
      paused: false,
      tone: 'error',
      action: undefined,
      message: e.detail || 'Could not generate suggestions.',
    });
  }
}

export function handleSuggestLibraryStatus(
  status: LibraryStatus,
  client: DocumentClient,
  qc: QueryClient,
): void {
  const jobs = useSuggestProgress.getState().jobs;
  for (const [docId, job] of Object.entries(jobs)) {
    if (!isSuggestActive(job)) continue;
    if (status.pendingJobs === 0) {
      void reconcileSuggestDone(client, qc, docId, job.startedAt);
    } else if (job.phase === 'queued' && Boolean(job.paused) !== status.processingPaused) {
      setSuggestJob(docId, { ...job, paused: status.processingPaused });
    }
  }
}
