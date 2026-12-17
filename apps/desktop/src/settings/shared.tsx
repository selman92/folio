import { useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { isFolioError, queryKeys, useClient, type Settings } from '../client';
import { Button } from '../ui';
import { effectiveLocalBaseUrl, isLoopbackUrl } from './aiProviderLabel';

/** Inline result of the last change in a section, shown beside the control it belongs to. */
export type Note = { at: string; ok: boolean; text: string } | null;

/** Settings-only cache keys; kept off the `settings` prefix so they never match its invalidation. */
export const setKeys = {
  watch: ['set-watch'] as const,
  backup: ['set-backup'] as const,
  agents: ['set-agents'] as const,
  localProviders: ['set-local-providers'] as const,
  previewDocs: ['set-preview-docs'] as const,
};

/** A client rejection as a sentence; `secret` (a passphrase) never survives into the text. */
export function errorText(e: unknown, secret = ''): string {
  const raw = isFolioError(e) ? e.message : e instanceof Error ? e.message : 'Something went wrong';
  const text = raw.charAt(0).toUpperCase() + raw.slice(1);
  return secret ? text.split(secret).join('•••') : text;
}

export function when(ms: number): string {
  return new Date(ms).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

/**
 * `updateSettings` never turns the CLI provider on (only `enableCliProvider`, behind the host's
 * confirmation, does) and never writes an acceptance: the stored one is kept while the provider
 * stays on for the same preset and command, and cleared otherwise. A local model server on this
 * device needs no acceptance; one on the network stays on only for the already-confirmed preset
 * and address (another model is fine), otherwise it is saved as off until confirmed again
 * through `enableLocalProvider`. Every settings write passes here.
 */
export function secureAi(prev: Settings, next: Settings): Settings {
  const a = next.ai, p = prev.ai;
  if (a.provider === 'local') {
    const url = effectiveLocalBaseUrl(a.localPreset, a.localBaseUrl);
    if (isLoopbackUrl(url)) return { ...next, ai: { ...a, disclosureAcceptedAt: null } };
    const confirmed = p.provider === 'local'
      && p.localPreset === a.localPreset
      && effectiveLocalBaseUrl(p.localPreset, p.localBaseUrl) === url
      && p.disclosureAcceptedAt !== null;
    if (confirmed) return { ...next, ai: { ...a, provider: 'local', disclosureAcceptedAt: p.disclosureAcceptedAt } };
    return { ...next, ai: { ...a, provider: 'off', disclosureAcceptedAt: null } };
  }
  const keep = a.provider === 'cli' && p.provider === 'cli' && a.cliPreset === p.cliPreset && a.cliCommand === p.cliCommand;
  if (keep) return { ...next, ai: { ...a, disclosureAcceptedAt: p.disclosureAcceptedAt } };
  return { ...next, ai: { ...a, provider: a.provider === 'cli' ? 'off' : a.provider, disclosureAcceptedAt: null } };
}

/**
 * Applies a change through `updateSettings` at once and shares the stored result with every reader.
 * Writes are queued so quick successive changes never overwrite each other.
 */
export function useSaveSettings() {
  const client = useClient();
  const qc = useQueryClient();
  const [note, setNote] = useState<Note>(null);
  const queue = useRef<Promise<unknown>>(Promise.resolve());

  const save = (at: string, change: (s: Settings) => Settings, done = 'Saved'): Promise<boolean> => {
    const run = queue.current.then(async () => {
      try {
        const prev = qc.getQueryData<Settings>(queryKeys.settings) ?? (await client.getSettings());
        const stored = await client.updateSettings(secureAi(prev, change(prev)));
        qc.setQueryData(queryKeys.settings, stored);
        setNote({ at, ok: true, text: done });
        return true;
      } catch (e) {
        setNote({ at, ok: false, text: errorText(e) });
        return false;
      }
    });
    queue.current = run;
    return run;
  };
  return { note, setNote, save };
}

/** Live region for one control's note; always mounted so screen readers announce changes. */
export function SaveNote({ note, at }: { note: Note; at: string }) {
  const n = note?.at === at ? note : null;
  return (
    <span className={`set-note${n && !n.ok ? ' set-note-error' : ''}`} role="status">
      {n?.text}
    </span>
  );
}

/** A chosen path with its picker button; the path is shown, never typed. */
export function PathField({ label, value, empty, pick }: { label: string; value: string; empty: string; pick: () => void }) {
  return (
    <div className="set-pathrow">
      <span className="set-label">{label}</span>
      <span className={`set-path mono${value ? '' : ' subtle'}`}>{value || empty}</span>
      <Button onClick={pick} aria-label={`Choose ${label.toLowerCase()}`}>Choose…</Button>
    </div>
  );
}
