import type { AiSettings, CliPreset, LocalAiPreset } from '../client';

export const LOCAL_PRESET_DEFAULTS: Record<LocalAiPreset, string> = {
  ollama: 'http://127.0.0.1:11434',
  lmStudio: 'http://127.0.0.1:1234',
  llamaCpp: 'http://127.0.0.1:8080',
  jan: 'http://127.0.0.1:1337',
  custom: '',
};

export const LOCAL_PRESET_LABELS: Record<LocalAiPreset, string> = {
  ollama: 'Ollama',
  lmStudio: 'LM Studio',
  llamaCpp: 'llama.cpp',
  jan: 'Jan',
  custom: 'Custom OpenAI server',
};

const LOCAL_SLUGS: Record<LocalAiPreset, string> = {
  ollama: 'ollama',
  lmStudio: 'lmstudio',
  llamaCpp: 'llamacpp',
  jan: 'jan',
  custom: 'custom',
};

const SLUG_TO_LABEL: Record<string, string> = {
  ollama: 'Ollama',
  lmstudio: 'LM Studio',
  llamacpp: 'llama.cpp',
  jan: 'Jan',
  custom: 'Local server',
};

const CLI_LABELS: Record<Exclude<CliPreset, 'custom'>, string> = {
  claude: 'Claude Code',
  codex: 'Codex',
  agy: 'Antigravity (agy)',
  gemini: 'Gemini CLI',
  opencode: 'OpenCode',
  copilot: 'GitHub Copilot',
};

export function localPresetSlug(preset: LocalAiPreset): string {
  return LOCAL_SLUGS[preset];
}

export function localPresetLabel(preset: LocalAiPreset): string {
  return LOCAL_PRESET_LABELS[preset];
}

export function effectiveLocalBaseUrl(preset: LocalAiPreset, raw: string): string {
  const trimmed = raw.trim() || LOCAL_PRESET_DEFAULTS[preset];
  return trimmed.replace(/\/+$/, '');
}

/**
 * Mirrors folio-core's strict loopback check (`localhost`, `127.0.0.0/8`, `::1`).
 * Rejects malformed URLs, non-http(s) schemes, and URLs with userinfo (`@`).
 */
export function isLoopbackUrl(raw: string): boolean {
  const s = raw.trim();
  if (!s) return false;
  try {
    const u = new URL(s);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    if (u.username || u.password) return false;
    const host = u.hostname.toLowerCase();
    if (host === 'localhost' || host === '::1' || host === '[::1]') return true;
    const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
    if (m) {
      const octets = m.slice(1).map(Number);
      if (octets.every((n) => n >= 0 && n <= 255) && octets[0] === 127) return true;
    }
    return false;
  } catch {
    return false;
  }
}

export function localHostLabel(raw: string): string {
  const s = raw.trim();
  try {
    const u = new URL(s);
    return u.host || s;
  } catch {
    return s;
  }
}

export function localDisplayName(preset: LocalAiPreset, model: string): string {
  const base = localPresetLabel(preset);
  const m = model.trim();
  return m ? `${base} (${m})` : base;
}

export function cliAgentDisplayName(preset: CliPreset, command: string): string {
  if (preset !== 'custom') return CLI_LABELS[preset];
  return command.trim().split(/\s+/)[0] || 'a custom command';
}

export function activeAiDisplayName(ai?: AiSettings | null): string | null {
  if (!ai) return null;
  if (ai.provider === 'cli') return cliAgentDisplayName(ai.cliPreset, ai.cliCommand);
  if (ai.provider === 'local') return localDisplayName(ai.localPreset, ai.localModel);
  return null;
}

/** Parses `"local:<slug>:<model>"` into `{ label, model }`, or null for non-local provider IDs. */
export function parseLocalProviderId(provider?: string | null): { label: string; model: string } | null {
  if (!provider || !provider.startsWith('local:')) return null;
  const rest = provider.slice('local:'.length);
  const sep = rest.indexOf(':');
  if (sep === -1) {
    return { label: SLUG_TO_LABEL[rest] ?? 'Local model', model: '' };
  }
  const slug = rest.slice(0, sep);
  const model = rest.slice(sep + 1).trim();
  return { label: SLUG_TO_LABEL[slug] ?? 'Local model', model };
}

/** Concise badge for Inspector suggestion header (`"Ollama · qwen2.5:7b"`). */
export function formatLocalBadge(provider?: string | null): string | null {
  const parsed = parseLocalProviderId(provider);
  if (!parsed) return null;
  return parsed.model ? `${parsed.label} · ${parsed.model}` : parsed.label;
}

/** Prose name for receipts & progress (`"Ollama (qwen2.5:7b)"`). */
export function formatLocalProseName(provider?: string | null): string | null {
  const parsed = parseLocalProviderId(provider);
  if (!parsed) return null;
  return parsed.model ? `${parsed.label} (${parsed.model})` : parsed.label;
}
