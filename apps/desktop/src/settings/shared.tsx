import { useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { isFolioError, queryKeys, useClient, type Settings } from '../client';
import { Button } from '../ui';

/** Inline result of the last change in a section, shown beside the control it belongs to. */
export type Note = { at: string; ok: boolean; text: string } | null;

/** Settings-only cache keys; kept off the `settings` prefix so they never match its invalidation. */
export const setKeys = {
  watch: ['set-watch'] as const,
  backup: ['set-backup'] as const,
  agents: ['set-agents'] as const,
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
 * The CLI provider stays on only with an acceptance given for this exact preset and command.
 * Every settings write passes through here, so no control can enable it any other way.
 */
export function secureAi(prev: Settings, next: Settings): Settings {
  const a = next.ai;
  const retargeted = a.cliPreset !== prev.ai.cliPreset || a.cliCommand !== prev.ai.cliCommand;
  const fresh = a.disclosureAcceptedAt !== null && a.disclosureAcceptedAt !== prev.ai.disclosureAcceptedAt;
  const keep = a.provider === 'cli' && a.disclosureAcceptedAt !== null && (fresh || !retargeted);
  if (keep) return next;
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
