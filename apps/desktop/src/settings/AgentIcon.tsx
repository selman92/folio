import type { CliPreset, LocalAiPreset } from '../client';

/** Crisp 28x28 agent badge with a recognizable inline mark for each CLI preset. */
export function AgentIcon({ preset, size = 16 }: { preset: CliPreset; size?: number }) {
  return (
    <span className="set-agent-icon" data-agent={preset} aria-hidden="true">
      <AgentMark preset={preset} size={size} />
    </span>
  );
}

/** Same 28x28 badge, for the local model servers (`data-local-provider` carries the accent). */
export function LocalProviderIcon({ preset, size = 16 }: { preset: LocalAiPreset; size?: number }) {
  return (
    <span className="set-agent-icon" data-local-provider={preset} aria-hidden="true">
      <LocalMark preset={preset} size={size} />
    </span>
  );
}

function LocalMark({ preset, size }: { preset: LocalAiPreset; size: number }) {
  if (preset === 'ollama') {
    // A llama's head: two tall ears, a rounded face, eyes and a muzzle.
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" fill="none">
        <path
          d="M8.4 9.2V5a1.6 1.6 0 0 1 3.2 0v3.6M12.4 8.6V5a1.6 1.6 0 0 1 3.2 0v4.2"
          stroke="currentColor"
          strokeWidth="1.6"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <path d="M6.6 20.5v-6.3a5.4 5.4 0 0 1 10.8 0v6.3" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
        <circle cx="10" cy="13.6" r="1" fill="currentColor" />
        <circle cx="14" cy="13.6" r="1" fill="currentColor" />
        <path d="M10.6 17.1c.8.6 2 .6 2.8 0" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
      </svg>
    );
  }

  if (preset === 'lmStudio') {
    // Staggered bars, as in LM Studio's mark.
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" fill="none">
        <path d="M4.5 6.5h10M8 10.2h11.5M4.5 13.9h9M9.5 17.6h8" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" />
      </svg>
    );
  }

  if (preset === 'llamaCpp') {
    // Code braces around a plus: the C/C++ runtime.
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" fill="none">
        <path
          d="M8 4.5c-1.6 0-2.4.8-2.4 2.3v2.4c0 1.3-.7 2-2 2.3v1c1.3.3 2 1 2 2.3v2.4c0 1.5.8 2.3 2.4 2.3M16 4.5c1.6 0 2.4.8 2.4 2.3v2.4c0 1.3.7 2 2 2.3v1c-1.3.3-2 1-2 2.3v2.4c0 1.5-.8 2.3-2.4 2.3"
          stroke="currentColor"
          strokeWidth="1.6"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <path d="M12 9.4v5.2M9.4 12h5.2" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
      </svg>
    );
  }

  if (preset === 'jan') {
    // A bold J with its dot.
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" fill="none">
        <path d="M14.6 9v6a4.1 4.1 0 0 1-8.2 0" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" />
        <circle cx="14.6" cy="5" r="1.6" fill="currentColor" />
      </svg>
    );
  }

  // Custom OpenAI-compatible server: a small two-unit rack.
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none">
      <rect x="4" y="4.5" width="16" height="6.4" rx="1.8" stroke="currentColor" strokeWidth="1.6" />
      <rect x="4" y="13.1" width="16" height="6.4" rx="1.8" stroke="currentColor" strokeWidth="1.6" />
      <circle cx="7.6" cy="7.7" r="1" fill="currentColor" />
      <circle cx="7.6" cy="16.3" r="1" fill="currentColor" />
      <path d="M11 7.7h5.6M11 16.3h5.6" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  );
}

function AgentMark({ preset, size }: { preset: CliPreset; size: number }) {
  if (preset === 'claude') {
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" fill="none">
        <path
          d="M12 2.6v18.8M3.9 7.3l16.2 9.4M20.1 7.3L3.9 16.7M6.3 3.9l11.4 16.2M17.7 3.9L6.3 20.1M2.6 12h18.8"
          stroke="currentColor"
          strokeWidth="2.1"
          strokeLinecap="round"
        />
        <circle cx="12" cy="12" r="2.2" fill="currentColor" />
      </svg>
    );
  }

  if (preset === 'codex') {
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" fill="none">
        <path
          d="M12 3.2a4.4 4.4 0 0 1 3.8 2.2 4.4 4.4 0 0 1 4.4 6.2 4.4 4.4 0 0 1-2.2 6 4.4 4.4 0 0 1-6 2.8 4.4 4.4 0 0 1-6-2.8 4.4 4.4 0 0 1-2.2-6 4.4 4.4 0 0 1 4.4-6.2A4.4 4.4 0 0 1 12 3.2Z"
          stroke="currentColor"
          strokeWidth="1.65"
          strokeLinejoin="round"
        />
        <polygon
          points="12,8.1 15.4,10.1 15.4,13.9 12,15.9 8.6,13.9 8.6,10.1"
          stroke="currentColor"
          strokeWidth="1.55"
          strokeLinejoin="round"
        />
      </svg>
    );
  }

  if (preset === 'agy') {
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" fill="none">
        <path
          d="M5.2 18.8L11.2 4.6a.9.9 0 0 1 1.6 0l6 14.2"
          stroke="currentColor"
          strokeWidth="1.95"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <path
          d="M4.2 15.2c4.4-2.8 11.2-2.8 15.6 0"
          stroke="currentColor"
          strokeWidth="1.75"
          strokeLinecap="round"
        />
      </svg>
    );
  }

  if (preset === 'gemini') {
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" fill="none">
        <path
          d="M12 2.5C12.8 8.3 15.7 11.2 21.5 12c-5.8.8-8.7 3.7-9.5 9.5-.8-5.8-3.7-8.7-9.5-9.5 5.8-.8 8.7-3.7 9.5-9.5Z"
          fill="currentColor"
        />
      </svg>
    );
  }

  if (preset === 'opencode') {
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" fill="none">
        <rect x="3.5" y="4.5" width="17" height="15" rx="3" stroke="currentColor" strokeWidth="1.75" />
        <path d="M8 10l2.6 2-2.6 2M12.8 14.2H16" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    );
  }

  if (preset === 'copilot') {
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" fill="none">
        <path
          d="M4.5 11.5C4.5 7.9 7.8 5.5 12 5.5s7.5 2.4 7.5 6v3.2a2.8 2.8 0 0 1-2.8 2.8h-2.1a1.9 1.9 0 0 1-1.7-1.1l-.9-1.9-.9 1.9a1.9 1.9 0 0 1-1.7 1.1H7.3a2.8 2.8 0 0 1-2.8-2.8v-3.2Z"
          stroke="currentColor"
          strokeWidth="1.7"
          strokeLinejoin="round"
        />
        <path d="M8.5 11.5v2M15.5 11.5v2" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
      </svg>
    );
  }

  // Custom command: clean terminal prompt
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none">
      <path d="M6 7l5 5-5 5M12.5 17H19" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}
