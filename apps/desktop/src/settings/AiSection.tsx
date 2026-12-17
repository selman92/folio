import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useId, useMemo, useState } from 'react';
import { useApp } from '../app/state';
import {
  mutationId, queryKeys, useClient, useSettings, useSidebar,
  type AiProvider, type AiSettings, type CliPreset, type LocalAiPreset, type LocalModelsResponse, type Settings,
} from '../client';
import { Button, Checkbox, Chip, Icon, OptionMenu, type MenuOption } from '../ui';
import { AgentIcon, LocalProviderIcon } from './AgentIcon';
import {
  LOCAL_PRESET_DEFAULTS, effectiveLocalBaseUrl, isLoopbackUrl, localDisplayName, localHostLabel, localPresetLabel,
} from './aiProviderLabel';
import { ConfirmDialog } from './ConfirmDialog';
import { SaveNote, errorText, setKeys, useSaveSettings, when, type Note } from './shared';
import {
  findTaxonomyDuplicates,
  orderTranslationStepsForExecution,
  planCatalogTranslation,
  type CatalogTranslationStep,
  type TaxonomyDuplicateGroup,
} from './taxonomyDuplicates';

const PROVIDERS: { id: AiProvider; label: string; hint: string }[] = [
  { id: 'off', label: 'Off', hint: 'No automatic suggestions.' },
  { id: 'rules', label: 'Basic rules (on this device)', hint: 'Keyword and date rules. Nothing leaves this computer.' },
  { id: 'local', label: 'Local model (on this device)', hint: 'Ollama, LM Studio, llama.cpp, Jan, or any OpenAI-compatible server.' },
  { id: 'cli', label: 'AI agent', hint: 'Uses an AI app installed on this computer.' },
];

const PRESETS: { id: CliPreset; label: string }[] = [
  { id: 'claude', label: 'Claude Code' },
  { id: 'codex', label: 'Codex' },
  { id: 'agy', label: 'Antigravity (agy)' },
  { id: 'gemini', label: 'Gemini CLI' },
  { id: 'opencode', label: 'OpenCode' },
  { id: 'copilot', label: 'GitHub Copilot' },
  { id: 'custom', label: 'Custom command' },
];

export const TITLE_LANGUAGES: { code: string; label: string }[] = [
  { code: '', label: 'Match document language' },
  { code: 'en', label: 'English' },
  { code: 'tr', label: 'Türkçe (Turkish)' },
  { code: 'de', label: 'Deutsch (German)' },
  { code: 'fr', label: 'Français (French)' },
  { code: 'es', label: 'Español (Spanish)' },
  { code: 'it', label: 'Italiano (Italian)' },
  { code: 'pt', label: 'Português (Portuguese)' },
  { code: 'nl', label: 'Nederlands (Dutch)' },
  { code: 'pl', label: 'Polski (Polish)' },
  { code: 'ru', label: 'Русский (Russian)' },
  { code: 'ar', label: 'العربية (Arabic)' },
  { code: 'ja', label: '日本語 (Japanese)' },
  { code: 'ko', label: '한국어 (Korean)' },
  { code: 'zh', label: '中文 (Chinese)' },
];

/** Single fixed organization language options (never `"auto"` or empty). */
export const ORGANIZATION_LANGUAGES: { code: string; label: string }[] =
  TITLE_LANGUAGES.filter((l) => l.code !== '');

export function titleLanguageLabel(code: string): string {
  const norm = code === 'auto' ? '' : code;
  return TITLE_LANGUAGES.find((l) => l.code === norm)?.label ?? code;
}

function shortLanguageLabel(code: string): string {
  return titleLanguageLabel(code).replace(/\s*\([^)]*\)$/, '');
}

/** What the user sees as the receiving agent: a preset's name or the custom command's program. */
export function agentName(preset: CliPreset, command: string): string {
  if (preset !== 'custom') return PRESETS.find((p) => p.id === preset)!.label;
  return command.trim().split(/\s+/)[0] || 'a custom command';
}

type Save = ReturnType<typeof useSaveSettings>['save'];

export function AiSection() {
  const settings = useSettings().data;
  const { note, setNote, save } = useSaveSettings();
  /** The radio's unsaved choice: picking the CLI or a local model opens its setup but saves nothing. */
  const [choice, setChoice] = useState<AiProvider | null>(null);
  if (!settings) return <p className="subtle">Loading…</p>;
  const ai = settings.ai;
  const shown = choice ?? ai.provider;

  const pick = (p: AiProvider) => {
    if (p === 'cli' || p === 'local') return setChoice(p);
    setChoice(null);
    void save('provider', (s) => ({ ...s, ai: { ...s.ai, provider: p, disclosureAcceptedAt: null } }),
      p === 'off' ? 'Suggestions are off' : 'Basic rules: nothing leaves this computer');
  };

  return (
    <>
      <section className="set-group" aria-labelledby="set-h-ai">
        <h3 id="set-h-ai">AI suggestions</h3>
        <p>Suggest titles, folders, categories, and tags on import.</p>
        {/* Off and Basic rules need no status line once the radio shows them; an agent's, a local model's or an unconfirmed pick's does. */}
        {(ai.provider === 'cli' || ai.provider === 'local' || shown !== ai.provider) && <CurrentState ai={ai} />}
        <fieldset className="set-field">
          <legend>Provider</legend>
          {PROVIDERS.map((p) => (
            <label key={p.id} className="set-radio">
              <input type="radio" name="set-provider" checked={shown === p.id} onChange={() => pick(p.id)} />
              <span>
                <span className="set-strong">{p.label}</span>
                <span className="set-hint">{p.hint}</span>
              </span>
            </label>
          ))}
        </fieldset>
        <SaveNote note={note} at="provider" />
        {shown === 'cli' && <CliSetup settings={settings} save={save} note={note} setNote={setNote} keepOpen={() => setChoice('cli')} />}
        {shown === 'local' && <LocalSetup settings={settings} save={save} note={note} setNote={setNote} />}
      </section>

      <section className="set-group" aria-labelledby="set-h-lang">
        <h3 id="set-h-lang">Languages</h3>
        <label className="set-label-block">
          <span className="set-label">Folders, categories and tags</span>
          <select
            className="set-input"
            value={ai.taxonomyLanguage || 'en'}
            onChange={(e) => {
              const taxonomyLanguage = e.target.value;
              void save(
                'taxonomyLanguage',
                (s) => ({ ...s, ai: { ...s.ai, taxonomyLanguage } }),
                `Folders, categories and tags will use ${titleLanguageLabel(taxonomyLanguage)}`,
              );
            }}
          >
            {ORGANIZATION_LANGUAGES.map((l) => (
              <option key={l.code} value={l.code}>{l.label}</option>
            ))}
          </select>
        </label>
        <SaveNote note={note} at="taxonomyLanguage" />
        <TranslateCatalog taxonomyLanguage={ai.taxonomyLanguage || 'en'} />

        <fieldset className="set-field">
          <legend>New folders and categories</legend>
          <div className="set-seg">
            <label>
              <input
                type="radio"
                name="set-taxonomy-strict"
                checked={!ai.taxonomyStrict}
                onChange={() =>
                  void save(
                    'taxonomyStrict',
                    (s) => ({ ...s, ai: { ...s.ai, taxonomyStrict: false } }),
                    'New folders and categories allowed',
                  )
                }
              />
              Allow new
            </label>
            <label>
              <input
                type="radio"
                name="set-taxonomy-strict"
                checked={ai.taxonomyStrict}
                onChange={() =>
                  void save(
                    'taxonomyStrict',
                    (s) => ({ ...s, ai: { ...s.ai, taxonomyStrict: true } }),
                    'Existing folders and categories only',
                  )
                }
              />
              Existing only
            </label>
          </div>
        </fieldset>
        <SaveNote note={note} at="taxonomyStrict" />

        <label className="set-label-block">
          <span className="set-label">Titles</span>
          <select
            className="set-input"
            value={ai.titleLanguage === 'auto' ? '' : ai.titleLanguage}
            onChange={(e) => {
              const titleLanguage = e.target.value;
              void save(
                'titleLanguage',
                (s) => ({ ...s, ai: { ...s.ai, titleLanguage } }),
                titleLanguage ? `Titles will use ${titleLanguageLabel(titleLanguage)}` : 'Titles will match each document’s language',
              );
            }}
          >
            {TITLE_LANGUAGES.map((l) => (
              <option key={l.code || 'auto'} value={l.code}>{l.label}</option>
            ))}
          </select>
        </label>
        <SaveNote note={note} at="titleLanguage" />
      </section>

      <DuplicateCleanup taxonomyLanguage={ai.taxonomyLanguage || 'en'} />
      <Exclusions ai={ai} save={save} note={note} />
    </>
  );
}

const KIND_LABEL: Record<TaxonomyDuplicateGroup['kind'], string> = {
  category: 'Category',
  tag: 'Tag',
  folder: 'Folder',
};

type ExecutedTranslationOp =
  | { op: 'merge'; undoId: string }
  | {
      op: 'rename';
      kind: CatalogTranslationStep['kind'];
      id: string;
      previousName: string;
      parentId: string | null;
      color: string | null;
    };

function TranslateCatalog({ taxonomyLanguage }: { taxonomyLanguage: string }) {
  const client = useClient();
  const qc = useQueryClient();
  const showToast = useApp((s) => s.showToast);
  const sidebar = useSidebar().data;
  const steps = useMemo(
    () => (sidebar ? planCatalogTranslation(sidebar, taxonomyLanguage) : []),
    [sidebar, taxonomyLanguage],
  );
  const [unchecked, setUnchecked] = useState<Record<string, boolean>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [lastRun, setLastRun] = useState<{
    ops: ExecutedTranslationOp[];
    count: number;
    langLabel: string;
    partial: boolean;
  } | null>(null);

  if (steps.length === 0 && !lastRun && !error) return null;

  const langLabel = shortLanguageLabel(taxonomyLanguage);
  const stepKey = (id: string) => `${taxonomyLanguage}:${id}`;
  const checkedSteps = steps.filter((s) => !unchecked[stepKey(s.id)]);
  const selectedCount = checkedSteps.length;

  const renameEntity = async (
    kind: CatalogTranslationStep['kind'],
    id: string,
    name: string,
    parentId: string | null,
    color: string | null,
  ) => {
    if (kind === 'folder') {
      await client.saveFolder({ id, name, parentId: parentId ?? undefined });
    } else if (kind === 'category') {
      await client.saveCategory({ id, name, color: color ?? undefined });
    } else {
      await client.saveTag({ id, name });
    }
  };

  const runTranslate = async () => {
    if (checkedSteps.length === 0 || busy) return;
    setBusy(true);
    setError(null);
    const ops: ExecutedTranslationOp[] = [];
    let count = 0;
    const ordered = orderTranslationStepsForExecution(checkedSteps);
    try {
      for (const step of ordered) {
        if (step.action === 'merge') {
          const receipt = await client.deleteEntity({
            kind: step.kind,
            id: step.source.id,
            replaceWith: step.targetId!,
            dryRun: false,
            mutationId: mutationId(),
          });
          if (receipt.undoId) ops.push({ op: 'merge', undoId: receipt.undoId });
        } else {
          await renameEntity(step.kind, step.source.id, step.targetName, step.source.parentId, step.source.color);
          ops.push({
            op: 'rename',
            kind: step.kind,
            id: step.source.id,
            previousName: step.source.name,
            parentId: step.source.parentId,
            color: step.source.color,
          });
        }
        count++;
      }
      setLastRun({ ops, count, langLabel, partial: false });
      await qc.invalidateQueries();
      showToast(`Translated ${count} catalog ${count === 1 ? 'item' : 'items'} to ${langLabel}`);
    } catch (e) {
      if (ops.length > 0) {
        setLastRun({ ops, count, langLabel, partial: true });
      }
      await qc.invalidateQueries();
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const undoTranslate = async () => {
    if (!lastRun || lastRun.ops.length === 0 || busy) return;
    setBusy(true);
    setError(null);
    const remaining = [...lastRun.ops];
    try {
      while (remaining.length > 0) {
        const op = remaining[remaining.length - 1];
        if (op.op === 'merge') {
          await client.undo(op.undoId);
        } else {
          await renameEntity(op.kind, op.id, op.previousName, op.parentId, op.color);
        }
        remaining.pop();
      }
      setLastRun(null);
      await qc.invalidateQueries();
      showToast('Catalog translation undone');
    } catch (e) {
      setLastRun(remaining.length > 0 ? { ...lastRun, ops: remaining } : null);
      await qc.invalidateQueries();
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="set-translate" role="region" aria-label="Translate existing catalog">
      <div className="set-translate-head">
        <span className="set-strong">Translate existing folders, categories &amp; tags</span>
      </div>

      {error && (
        <p className="set-error" role="alert">{error}</p>
      )}

      {lastRun && (
        <div className="set-result set-cleanup-done" role="status">
          <span className="set-cleanup-done-text">
            {lastRun.partial
              ? `Translated ${lastRun.count} ${lastRun.count === 1 ? 'item' : 'items'} before an error occurred.`
              : `Translated ${lastRun.count} ${lastRun.count === 1 ? 'item' : 'items'} to ${lastRun.langLabel}.`}
          </span>
          <Button onClick={() => void undoTranslate()} disabled={busy}>
            Undo
          </Button>
        </div>
      )}

      {steps.length > 0 && (
        <>
          <div className="set-translate-list">
            {steps.map((step) => (
              <div key={step.id} className="set-translate-row">
                <Checkbox
                  checked={!unchecked[stepKey(step.id)]}
                  disabled={busy}
                  onChange={(e) => setUnchecked((prev) => ({ ...prev, [stepKey(step.id)]: !e.target.checked }))}
                >
                  <span className="set-translate-meta">
                    <span className="set-cleanup-kind">{KIND_LABEL[step.kind]}</span>
                    <span className="set-cleanup-sources">{step.source.displayPath}</span>
                    <span className="set-cleanup-target">
                      {step.action === 'merge'
                        ? `→ Merge into ${step.targetDisplay ?? step.targetName}`
                        : `→ ${step.targetName}`}
                    </span>
                  </span>
                </Checkbox>
              </div>
            ))}
          </div>
          <div className="set-row">
            <Button variant="accent" disabled={selectedCount === 0 || busy} onClick={() => void runTranslate()}>
              Translate {selectedCount} {selectedCount === 1 ? 'item' : 'items'} to {langLabel}
            </Button>
          </div>
        </>
      )}
    </div>
  );
}

function DuplicateCleanup({ taxonomyLanguage }: { taxonomyLanguage: string }) {
  const client = useClient();
  const qc = useQueryClient();
  const showToast = useApp((s) => s.showToast);
  const sidebar = useSidebar().data;
  const groups = useMemo(
    () => (sidebar ? findTaxonomyDuplicates(sidebar, taxonomyLanguage) : []),
    [sidebar, taxonomyLanguage],
  );
  const [unchecked, setUnchecked] = useState<Record<string, boolean>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [lastMerge, setLastMerge] = useState<{ undoIds: string[]; count: number; partial: boolean } | null>(null);

  const checkedGroups = groups.filter((g) => !unchecked[g.id]);
  const selectedCount = checkedGroups.length;

  const runMerge = async () => {
    if (checkedGroups.length === 0 || busy) return;
    setBusy(true);
    setError(null);
    const undoIds: string[] = [];
    let mergedCount = 0;
    const ordered = [...checkedGroups].sort((a, b) =>
      a.kind === 'folder' && b.kind === 'folder' ? b.depth - a.depth : 0,
    );
    try {
      for (const group of ordered) {
        for (const src of group.sources) {
          const receipt = await client.deleteEntity({
            kind: group.kind,
            id: src.id,
            replaceWith: group.target.id,
            dryRun: false,
            mutationId: mutationId(),
          });
          if (receipt.undoId) undoIds.push(receipt.undoId);
          mergedCount++;
        }
      }
      if (undoIds.length > 0) {
        setLastMerge({ undoIds, count: mergedCount, partial: false });
      }
      await qc.invalidateQueries();
      if (mergedCount === 1 && undoIds.length === 1) {
        showToast(`Merged “${ordered[0].sources[0].name}” into “${ordered[0].target.name}”`, undoIds[0]);
      } else if (mergedCount > 0) {
        showToast(`Merged ${mergedCount} duplicate${mergedCount === 1 ? '' : 's'}`);
      }
    } catch (e) {
      if (undoIds.length > 0) {
        setLastMerge({ undoIds, count: mergedCount, partial: true });
      }
      await qc.invalidateQueries();
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const undoMerge = async () => {
    if (!lastMerge || lastMerge.undoIds.length === 0 || busy) return;
    setBusy(true);
    setError(null);
    const remaining = [...lastMerge.undoIds];
    try {
      while (remaining.length > 0) {
        const id = remaining[remaining.length - 1];
        await client.undo(id);
        remaining.pop();
      }
      setLastMerge(null);
      await qc.invalidateQueries();
      showToast('Duplicate merge undone');
    } catch (e) {
      setLastMerge(remaining.length > 0 ? { ...lastMerge, undoIds: remaining } : null);
      await qc.invalidateQueries();
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="set-group" aria-labelledby="set-h-cleanup">
      <h3 id="set-h-cleanup">Duplicates across languages</h3>
      <p>Merge split folders, categories, and tags across languages.</p>

      {error && (
        <p className="set-error" role="alert">{error}</p>
      )}

      {lastMerge && (
        <div className="set-result set-cleanup-done" role="status">
          <span className="set-cleanup-done-text">
            {lastMerge.partial
              ? `Merged ${lastMerge.count} ${lastMerge.count === 1 ? 'duplicate' : 'duplicates'} before an error occurred.`
              : `Merged ${lastMerge.count} ${lastMerge.count === 1 ? 'duplicate' : 'duplicates'}`}
          </span>
          <Button onClick={() => void undoMerge()} disabled={busy}>
            Undo merge
          </Button>
        </div>
      )}

      {groups.length === 0 ? (
        !lastMerge && (
          <p className="set-hint">No duplicates found.</p>
        )
      ) : (
        <>
          <div className="set-cleanup-list">
            {groups.map((group) => (
              <div key={group.id} className="set-cleanup-row">
                <Checkbox
                  checked={!unchecked[group.id]}
                  disabled={busy}
                  onChange={(e) => setUnchecked((prev) => ({ ...prev, [group.id]: !e.target.checked }))}
                >
                  <span className="set-cleanup-meta">
                    <span className="set-cleanup-kind">{KIND_LABEL[group.kind]}</span>
                    <span className="set-cleanup-sources">
                      {group.sources.map((s) => `“${s.name}” (${s.documentCount})`).join(' + ')}
                    </span>
                    <span className="set-cleanup-target">
                      → Merge into {group.target.name} ({group.target.documentCount} {group.target.documentCount === 1 ? 'document' : 'documents'})
                    </span>
                  </span>
                </Checkbox>
              </div>
            ))}
          </div>
          <div className="set-row">
            <Button variant="primary" disabled={selectedCount === 0 || busy} onClick={() => void runMerge()}>
              Merge {selectedCount} selected
            </Button>
          </div>
        </>
      )}
    </section>
  );
}

/** Off / On this device / Sends text to <agent or server>, from what is stored rather than what is being edited. */
function CurrentState({ ai }: { ai: AiSettings }) {
  const [tone, title, detail] = currentState(ai);
  return (
    <div className="set-state" data-tone={tone}>
      <span className="set-dot" aria-hidden="true" />
      <span>
        <span className="set-strong">Now: {title}</span>
        <span className="set-hint">{detail}</span>
      </span>
    </div>
  );
}

function CliSetup({ settings, save, note, setNote, keepOpen }: { settings: Settings; save: Save; note: Note; setNote: (n: Note) => void; keepOpen: () => void }) {
  const client = useClient();
  const qc = useQueryClient();
  const ai = settings.ai;
  const on = ai.provider === 'cli';
  const agents = useQuery({ queryKey: setKeys.agents, queryFn: () => client.detectCliAgents(), staleTime: Infinity });
  const [preset, setPreset] = useState(ai.cliPreset);
  const [command, setCommand] = useState(ai.cliCommand);
  const [confirming, setConfirming] = useState(false);

  const name = agentName(preset, command);
  const info = (p: CliPreset) => agents.data?.find((a) => a.preset === p);
  const runnable = preset === 'custom' ? !!command.trim() : !!info(preset)?.found;
  const canEnable = !on && runnable;

  /** While on, a new target is saved at once; `secureAi` then turns the provider off and clears the acceptance. */
  const retarget = (p: CliPreset, c: string) => {
    if (on && (p !== ai.cliPreset || c !== ai.cliCommand)) {
      keepOpen();
      void save('target', (s) => ({ ...s, ai: { ...s.ai, cliPreset: p, cliCommand: c } }),
        `Suggestions are off until you confirm ${agentName(p, c)}`);
    }
  };

  /**
   * Only the host turns the CLI on, after its own confirmation naming the exact command; the
   * acceptance time is its to write. A decline leaves the provider off and says so quietly.
   */
  const enable = async () => {
    try {
      const stored = await client.enableCliProvider({
        cliPreset: preset,
        cliCommand: preset === 'custom' ? command.trim() : ai.cliCommand,
      });
      qc.setQueryData(queryKeys.settings, stored);
      setNote({ at: 'enable', ok: true, text: `On: sends text to ${name}` });
    } catch (e) {
      setNote({ at: 'enable', ok: true, text: `Not turned on; suggestions stay off. ${errorText(e)}` });
    }
  };

  const detail = (p: CliPreset) => {
    if (p === 'custom') return 'Reads prompt on stdin, prints JSON.';
    if (agents.isPending) return 'Looking…';
    const a = info(p);
    return a?.found ? `${a.version ? `v${a.version} · ` : ''}${a.path ?? 'Installed'}` : 'Not installed';
  };

  return (
    <div className="set-sub">
      <fieldset className="set-field">
        <legend>Agent</legend>
        {PRESETS.map((p) => (
          <label key={p.id} className="set-radio set-agent-radio">
            <input
              type="radio"
              name="set-preset"
              checked={preset === p.id}
              onChange={() => {
                setPreset(p.id);
                retarget(p.id, p.id === 'custom' ? command.trim() : ai.cliCommand);
              }}
            />
            <AgentIcon preset={p.id} />
            <span>
              <span className="set-strong">{p.label}</span>
              <span className={`set-hint${p.id !== 'custom' && agents.data && !info(p.id)?.found ? ' set-error' : ''}`}>{detail(p.id)}</span>
            </span>
          </label>
        ))}
      </fieldset>
      {preset === 'custom' && (
        <label className="set-label-block">
          <span className="set-label">Command</span>
          <input
            className="set-input mono"
            value={command}
            spellCheck={false}
            placeholder="my-agent --json"
            onChange={(e) => setCommand(e.target.value)}
            onBlur={() => retarget('custom', command.trim())}
          />
        </label>
      )}
      <SaveNote note={note} at="target" />

      <p className="set-cli-note">
        <Icon name="alert" size={14} />
        <span>
          Sends page text and catalog names to {name}, except what you list under “Never send to an AI agent”.
        </span>
      </p>
      {!on && (
        <div className="set-row">
          <Button variant="accent" disabled={!canEnable} onClick={() => setConfirming(true)}>
            Turn on {name}…
          </Button>
          <SaveNote note={note} at="enable" />
        </div>
      )}
      {on && <SaveNote note={note} at="enable" />}
      {!on && !runnable && (
        <span className="set-hint">
          {preset === 'custom' ? 'Enter a command to run.' : `${name} is not installed.`}
        </span>
      )}
      {confirming && (
        <ConfirmDialog
          title={`Turn on ${name}?`}
          body={`Folio will run ${name} on this computer. It sends page text and catalog names to its cloud provider, except what you list under “Never send to an AI agent”.`}
          detail={preset === 'custom' ? command.trim() : (info(preset)?.path ?? undefined)}
          confirmLabel={`Turn on ${name}`}
          confirmVariant="accent"
          icon="alert"
          onConfirm={() => {
            setConfirming(false);
            void enable();
          }}
          onCancel={() => setConfirming(false)}
        />
      )}
    </div>
  );
}

function currentState(ai: AiSettings): [tone: string, title: string, detail: string] {
  const since = ai.disclosureAcceptedAt ? ` since ${when(ai.disclosureAcceptedAt)}` : '';
  if (ai.provider === 'cli') {
    return ['cloud', `Sends text to ${agentName(ai.cliPreset, ai.cliCommand)}`, `Active${since} · sends extracted text to cloud.`];
  }
  if (ai.provider === 'local') {
    const url = effectiveLocalBaseUrl(ai.localPreset, ai.localBaseUrl);
    const name = localDisplayName(ai.localPreset, ai.localModel);
    return isLoopbackUrl(url)
      ? ['local', `Local model · ${name}`, 'Runs on this computer · nothing leaves your device.']
      : ['cloud', `Network server · ${name}`, `Active${since} · sends extracted text to ${localHostLabel(url)}.`];
  }
  if (ai.provider === 'rules') return ['local', 'Basic rules', 'Nothing leaves this computer.'];
  return ['off', 'Off', 'No suggestions.'];
}

const LOCAL_PRESETS: LocalAiPreset[] = ['ollama', 'lmStudio', 'llamaCpp', 'jan', 'custom'];
const CUSTOM_URL_PLACEHOLDER = 'http://127.0.0.1:8000/v1';

/** A well-formed http(s) address without a user name or password, as the core requires. */
function isServerUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    return (u.protocol === 'http:' || u.protocol === 'https:') && !u.username && !u.password;
  } catch {
    return false;
  }
}

function sentence(text: string): string {
  return text ? text.charAt(0).toUpperCase() + text.slice(1) : text;
}

function withStop(text: string): string {
  return /[.!?…]$/.test(text) ? text : `${text}.`;
}

/** What to do when a server lists no models: per preset, the shortest way to get one. */
function NoModelsHint({ preset }: { preset: LocalAiPreset }) {
  if (preset === 'ollama') {
    return (
      <span className="set-hint">
        No models found yet. Start Ollama and run <code className="mono">ollama pull qwen2.5:7b</code>, or type a model name.
      </span>
    );
  }
  const text: Record<Exclude<LocalAiPreset, 'ollama'>, string> = {
    lmStudio: 'No models found yet. Start the LM Studio server and load a model, or type a model name.',
    llamaCpp: 'No models found yet. Start llama-server with a model, or type its name.',
    jan: 'No models found yet. Turn on Jan’s local API server, or type a model name.',
    custom: 'Type the model name your server expects, or press Refresh to list its models.',
  };
  return <span className="set-hint">{text[preset]}</span>;
}

/**
 * Local model server setup. Edits stay drafts until saved: a server on this computer is saved
 * directly (nothing leaves the device); a network server is turned on only after a confirmation
 * naming its address, through `enableLocalProvider`. Changing just the model of an already
 * confirmed network server saves directly; `secureAi` keeps its acceptance.
 */
function LocalSetup({ settings, save, note, setNote }: { settings: Settings; save: Save; note: Note; setNote: (n: Note) => void }) {
  const client = useClient();
  const qc = useQueryClient();
  const urlId = useId();
  const ai = settings.ai;
  const on = ai.provider === 'local';
  const detect = useQuery({ queryKey: setKeys.localProviders, queryFn: () => client.detectLocalProviders(), staleTime: 30_000 });

  const [picked, setPicked] = useState<LocalAiPreset | null>(null);
  const [urlDraft, setUrlDraft] = useState<string | null>(null);
  const [modelDraft, setModelDraft] = useState<string | null>(null);
  const [manual, setManual] = useState(false);
  const [listed, setListed] = useState<{ key: string; res: LocalModelsResponse } | null>(null);
  const [listError, setListError] = useState<{ key: string; text: string } | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [test, setTest] = useState<{ key: string; ok: boolean; text: string } | null>(null);
  const [testing, setTesting] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);

  const info = (p: LocalAiPreset) => detect.data?.find((d) => d.preset === p);
  // Until the user picks, open on the stored server, else on the first one found running.
  const autoPreset = on || info(ai.localPreset)?.reachable
    ? ai.localPreset
    : (detect.data?.find((d) => d.reachable)?.preset ?? ai.localPreset);
  const preset = picked ?? autoPreset;
  const label = localPresetLabel(preset);
  const url = urlDraft ?? (preset === ai.localPreset ? ai.localBaseUrl : '');
  const effectiveUrl = effectiveLocalBaseUrl(preset, url);
  const validUrl = isServerUrl(effectiveUrl);
  const loopback = validUrl && isLoopbackUrl(effectiveUrl);
  const host = localHostLabel(effectiveUrl);

  const serverKey = `${preset}|${effectiveUrl}`;
  const listedHere = listed?.key === serverKey ? listed.res : null;
  const listErrorHere = listError?.key === serverKey ? listError.text : null;
  const detectedHere = effectiveUrl === effectiveLocalBaseUrl(preset, '') ? info(preset) : undefined;
  const found = listedHere ? listedHere.models : detectedHere?.reachable ? detectedHere.models : [];
  const model = modelDraft ?? (preset === ai.localPreset && ai.localModel ? ai.localModel : (found[0] ?? ''));
  const trimmedModel = model.trim();
  const options = trimmedModel && !found.includes(trimmedModel) ? [...found, trimmedModel] : found;
  const fromList = found.length > 0 && !manual;
  const testKey = `${serverKey}|${trimmedModel}`;
  const testHere = test?.key === testKey ? test : null;

  const storedUrl = effectiveLocalBaseUrl(ai.localPreset, ai.localBaseUrl);
  const sameServer = on && preset === ai.localPreset && effectiveUrl === storedUrl;
  const unchanged = sameServer && trimmedModel === ai.localModel;
  // A network server needs a confirmation naming it, unless it is the one already confirmed.
  const needsConfirm = validUrl && !loopback && !(sameServer && ai.disclosureAcceptedAt !== null);
  const ready = validUrl && !!trimmedModel && !busy;
  const name = localDisplayName(preset, trimmedModel);

  const choosePreset = (p: LocalAiPreset) => {
    setPicked(p);
    setUrlDraft(p === ai.localPreset ? ai.localBaseUrl : '');
    setModelDraft(null);
    setManual(false);
  };

  const refresh = async () => {
    const key = serverKey;
    setRefreshing(true);
    setListError(null);
    try {
      const res = await client.listLocalModels({ preset, baseUrl: url.trim() });
      setListed({ key, res });
      if (effectiveUrl === effectiveLocalBaseUrl(preset, '')) void qc.invalidateQueries({ queryKey: setKeys.localProviders });
    } catch (e) {
      setListError({ key, text: errorText(e) });
    } finally {
      setRefreshing(false);
    }
  };

  const runTest = async () => {
    const key = testKey;
    setTesting(true);
    try {
      const r = await client.testLocalModel({ preset, baseUrl: url.trim(), model: trimmedModel });
      setTest({ key, ok: r.ok, text: r.ok ? `Connected in ${r.latencyMs} ms` : sentence(r.message) });
    } catch (e) {
      setTest({ key, ok: false, text: errorText(e) });
    } finally {
      setTesting(false);
    }
  };

  /** This computer, or the model of the already-confirmed network server: saved directly. */
  const saveDirect = () =>
    void save(
      'localEnable',
      (s) => ({ ...s, ai: { ...s.ai, provider: 'local', localPreset: preset, localBaseUrl: url.trim(), localModel: trimmedModel, disclosureAcceptedAt: loopback ? null : s.ai.disclosureAcceptedAt } }),
      loopback ? `On: ${name} runs on this computer` : `Saved: ${name} on ${host}`,
    );

  /** A network server, after the confirmation naming its address. */
  const enableNetwork = async () => {
    setBusy(true);
    try {
      const stored = await client.enableLocalProvider({ localPreset: preset, localBaseUrl: url.trim(), localModel: trimmedModel });
      qc.setQueryData(queryKeys.settings, stored);
      setNote({ at: 'localEnable', ok: true, text: `On: sends text to ${name} on ${host}` });
    } catch (e) {
      setNote({ at: 'localEnable', ok: false, text: `Not turned on. ${errorText(e)}` });
    } finally {
      setBusy(false);
    }
  };

  const status = (p: LocalAiPreset): { text: string; running: boolean } => {
    if (p === 'custom') return { text: 'OpenAI-compatible /v1 endpoint', running: false };
    if (detect.isPending) return { text: 'Looking…', running: false };
    const d = info(p);
    if (!d?.reachable) return { text: 'Not running', running: false };
    const n = d.models.length;
    return { text: n ? `Running · ${n} ${n === 1 ? 'model' : 'models'}` : 'Running · no models pulled', running: true };
  };

  const primaryLabel = needsConfirm ? `Turn on ${label}…` : on ? 'Save changes' : `Use ${label}`;

  return (
    <div className="set-sub">
      <fieldset className="set-field">
        <legend>Server</legend>
        {LOCAL_PRESETS.map((p) => {
          const st = status(p);
          return (
            <label key={p} className="set-radio set-agent-radio">
              <input type="radio" name="set-local-preset" checked={preset === p} onChange={() => choosePreset(p)} />
              <LocalProviderIcon preset={p} />
              <span>
                <span className="set-strong">{localPresetLabel(p)}</span>
                <span className={`set-hint${st.running ? ' set-local-status-ok' : ''}`}>{st.text}</span>
              </span>
            </label>
          );
        })}
      </fieldset>

      <div className="set-box">
        <label className="set-label" htmlFor={urlId}>Server URL</label>
        <div className="set-local-url">
          <input
            id={urlId}
            className="set-input mono"
            value={url}
            spellCheck={false}
            autoComplete="off"
            placeholder={LOCAL_PRESET_DEFAULTS[preset] || CUSTOM_URL_PLACEHOLDER}
            aria-invalid={url.trim() !== '' && !validUrl}
            onChange={(e) => {
              // Keep the model in hand while the address changes (the list belongs to the old one).
              if (modelDraft === null) setModelDraft(model);
              setUrlDraft(e.target.value);
            }}
          />
          <Button icon="refresh" disabled={!validUrl || refreshing} onClick={() => void refresh()}>
            Refresh
          </Button>
        </div>
        {!effectiveUrl ? (
          <span className="set-hint">Enter your server’s address, such as {CUSTOM_URL_PLACEHOLDER}.</span>
        ) : !validUrl ? (
          <span className="set-hint set-error">Enter an http:// or https:// address.</span>
        ) : loopback ? (
          <p className="set-privacy" data-scope="device">
            <Icon name="lock" size={13} />
            <span>On this device — nothing leaves this computer. Analyzes all documents.</span>
          </p>
        ) : (
          <p className="set-privacy" data-scope="network">
            <Icon name="alert" size={13} />
            <span>Network server — sends extracted text to {host} and honors the exclusions below.</span>
          </p>
        )}
      </div>

      <div className="set-box">
        <span className="set-label" aria-hidden="true">Model</span>
        <div className="set-model-row">
          {fromList ? (
            <select className="set-input mono" aria-label="Model" value={trimmedModel} onChange={(e) => setModelDraft(e.target.value)}>
              {options.map((m) => (
                <option key={m} value={m}>{m}</option>
              ))}
            </select>
          ) : (
            <input
              className="set-input mono"
              aria-label="Model"
              value={model}
              spellCheck={false}
              autoComplete="off"
              placeholder="qwen2.5:7b"
              onChange={(e) => setModelDraft(e.target.value)}
            />
          )}
          {found.length > 0 && (
            <button
              type="button"
              className="set-linkbtn"
              onClick={() => {
                if (manual && !found.includes(trimmedModel)) setModelDraft(found[0]);
                setManual(!manual);
              }}
            >
              {manual ? 'Pick from list' : 'Enter manually'}
            </button>
          )}
        </div>
        {listErrorHere ? (
          <span className="set-hint set-error">{listErrorHere}</span>
        ) : listedHere && !listedHere.reachable ? (
          <span className="set-hint set-error">
            {withStop(sentence(listedHere.error ?? `could not reach ${host}`))} You can still type a model name.
          </span>
        ) : found.length === 0 ? (
          <NoModelsHint preset={preset} />
        ) : listedHere ? (
          <span className="set-hint">Found {found.length} {found.length === 1 ? 'model' : 'models'} on {host}.</span>
        ) : null}
      </div>

      <div className="set-row">
        <Button disabled={!validUrl || !trimmedModel || testing} onClick={() => void runTest()}>
          {testing ? 'Testing…' : 'Test connection'}
        </Button>
        {!unchanged && (
          <Button variant="accent" disabled={!ready} onClick={() => (needsConfirm ? setConfirming(true) : saveDirect())}>
            {primaryLabel}
          </Button>
        )}
        <span className="set-test" role="status" data-ok={testHere ? String(testHere.ok) : undefined}>
          {testHere && <Icon name={testHere.ok ? 'check' : 'alert'} size={12} />}
          {testHere?.text}
        </span>
      </div>
      <SaveNote note={note} at="localEnable" />

      {confirming && (
        <ConfirmDialog
          title={`Turn on ${label}?`}
          body={`Folio will send page text and catalog names over your network to ${effectiveUrl}, except what you list under “Never send to an AI agent”.`}
          detail={`${effectiveUrl} · ${trimmedModel}`}
          confirmLabel={`Turn on ${label}`}
          confirmVariant="accent"
          icon="alert"
          busy={busy}
          onConfirm={() => {
            setConfirming(false);
            void enableNetwork();
          }}
          onCancel={() => setConfirming(false)}
        />
      )}
    </div>
  );
}

function Exclusions({ ai, save, note }: { ai: AiSettings; save: Save; note: Note }) {
  const sidebar = useSidebar().data;
  const categories: MenuOption[] = (sidebar?.categories ?? []).map((c) => ({ id: c.id, label: c.name, color: c.color ?? undefined }));
  const folders: MenuOption[] = (sidebar?.folders ?? []).map((f) => ({ id: f.id, label: f.name, icon: 'folder' }));
  const set = (key: 'excludedCategoryIds' | 'excludedFolderIds', ids: string[]) =>
    void save(key, (s) => ({ ...s, ai: { ...s.ai, [key]: ids } }), 'Saved');

  return (
    <section className="set-group" aria-labelledby="set-h-local">
      <h3 id="set-h-local">Never send to an AI agent</h3>
      <p>Documents in these categories and folders stay on this computer. Cloud CLI agents and network servers skip them; localhost models still analyze them.</p>
      <Picker label="Categories" add="Add category" options={categories} value={ai.excludedCategoryIds} onChange={(ids) => set('excludedCategoryIds', ids)} />
      <SaveNote note={note} at="excludedCategoryIds" />
      <Picker label="Folders" add="Add folder" options={folders} value={ai.excludedFolderIds} onChange={(ids) => set('excludedFolderIds', ids)} />
      <SaveNote note={note} at="excludedFolderIds" />
    </section>
  );
}

function Picker({ label, add, options, value, onChange }: { label: string; add: string; options: MenuOption[]; value: string[]; onChange: (ids: string[]) => void }) {
  return (
    <div className="set-picker" role="group" aria-label={`${label} never sent`}>
      <span className="set-label">{label}</span>
      {value.map((id) => {
        const o = options.find((x) => x.id === id);
        return (
          <Chip key={id} color={o?.color} icon={o?.icon} onRemove={() => onChange(value.filter((v) => v !== id))} removeLabel={`Allow sending ${o?.label ?? id}`}>
            {o?.label ?? id}
          </Chip>
        );
      })}
      <OptionMenu label={`${label} never sent`} options={options} value={value} onChange={onChange} multiple searchable>
        <Chip variant="add" onClick={() => {}}>{add}</Chip>
      </OptionMenu>
    </div>
  );
}
