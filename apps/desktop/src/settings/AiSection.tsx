import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { useApp } from '../app/state';
import {
  mutationId, queryKeys, useClient, useSettings, useSidebar,
  type AiProvider, type AiSettings, type CliPreset, type Settings,
} from '../client';
import { Button, Checkbox, Chip, Icon, OptionMenu, type MenuOption } from '../ui';
import { AgentIcon } from './AgentIcon';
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
  { id: 'rules', label: 'Rules only (on this device)', hint: 'Local keyword & date rules only.' },
  { id: 'cli', label: 'Installed CLI agent', hint: 'Use an installed AI CLI (Claude, Codex, agy, Gemini, etc.).' },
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
  /** The radio's unsaved choice: picking the CLI opens its setup but saves nothing. */
  const [choice, setChoice] = useState<AiProvider | null>(null);
  if (!settings) return <p className="subtle">Loading…</p>;
  const ai = settings.ai;
  const shown = choice ?? ai.provider;

  const pick = (p: AiProvider) => {
    if (p === 'cli') return setChoice('cli');
    setChoice(null);
    void save('provider', (s) => ({ ...s, ai: { ...s.ai, provider: p, disclosureAcceptedAt: null } }),
      p === 'off' ? 'Suggestions are off' : 'Rules only: nothing leaves this computer');
  };

  return (
    <>
      <section className="set-group" aria-labelledby="set-h-ai">
        <h3 id="set-h-ai">AI suggestions</h3>
        <p>Suggest titles, folders, categories, and tags on import.</p>
        <CurrentState ai={ai} />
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
      </section>

      <section className="set-group" aria-labelledby="set-h-lang">
        <h3 id="set-h-lang">Organization &amp; title language</h3>
        <label className="set-label-block">
          <span className="set-label">Organization language</span>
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
          <span className="set-hint">Used for all suggested folders, categories, tags, and roles.</span>
        </label>
        <SaveNote note={note} at="taxonomyLanguage" />
        <TranslateCatalog taxonomyLanguage={ai.taxonomyLanguage || 'en'} />

        <fieldset className="set-field">
          <legend>Taxonomy strictness</legend>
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
                    'Reuses existing folders and categories first, suggests new when needed',
                  )
                }
              />
              Reuse first, suggest new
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
                    'Strict: existing folders & categories only',
                  )
                }
              />
              Strict (existing only)
            </label>
          </div>
        </fieldset>
        <SaveNote note={note} at="taxonomyStrict" />

        <label className="set-label-block">
          <span className="set-label">Document title language</span>
          <select
            className="set-input"
            aria-label="Document title language (Suggested name language)"
            value={ai.titleLanguage === 'auto' ? '' : ai.titleLanguage}
            onChange={(e) => {
              const titleLanguage = e.target.value;
              void save(
                'titleLanguage',
                (s) => ({ ...s, ai: { ...s.ai, titleLanguage } }),
                titleLanguage ? `Suggested names will use ${titleLanguageLabel(titleLanguage)}` : 'Suggested names will match each document’s language',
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
        showToast(`Merged ${mergedCount} bilingual duplicate${mergedCount === 1 ? '' : 's'}`);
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
      <h3 id="set-h-cleanup">Bilingual duplicate cleanup</h3>
      <p>Merge split folders, categories, and tags across languages.</p>

      {error && (
        <p className="set-error" role="alert">{error}</p>
      )}

      {lastMerge && (
        <div className="set-result set-cleanup-done" role="status">
          <span className="set-cleanup-done-text">
            {lastMerge.partial
              ? `Merged ${lastMerge.count} ${lastMerge.count === 1 ? 'duplicate' : 'duplicates'} before an error occurred.`
              : `Merged ${lastMerge.count} bilingual ${lastMerge.count === 1 ? 'duplicate' : 'duplicates'}.`}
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
                      → Merge into {group.target.name} ({group.target.documentCount} {group.target.documentCount === 1 ? 'doc' : 'docs'})
                    </span>
                  </span>
                </Checkbox>
              </div>
            ))}
          </div>
          <div className="set-row">
            <Button variant="primary" disabled={selectedCount === 0 || busy} onClick={() => void runMerge()}>
              Merge {selectedCount} selected (Undoable)
            </Button>
          </div>
        </>
      )}
    </section>
  );
}

/** Off / On this device / Sends text to <agent>, from what is stored rather than what is being edited. */
function CurrentState({ ai }: { ai: AiSettings }) {
  const [tone, title, detail] =
    ai.provider === 'cli'
      ? ['cloud', `Sends text to ${agentName(ai.cliPreset, ai.cliCommand)}`,
        `Active${ai.disclosureAcceptedAt ? ` since ${when(ai.disclosureAcceptedAt)}` : ''} · sends extracted text to cloud.`]
      : ai.provider === 'rules'
        ? ['local', 'On this device', 'Local rules only. Nothing leaves this device.']
        : ['off', 'Off', 'Suggestions disabled.'];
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
          Sends page text and catalog names to {name} (kept-local items stay local).
        </span>
      </p>
      {!on && (
        <div className="set-row">
          <Button variant="accent" disabled={!canEnable} onClick={() => setConfirming(true)}>
            Turn on and send text to {name}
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
          title={`Enable ${name}?`}
          body={`Folio will run ${name} locally and send extracted page text and catalog names to its cloud provider. Kept-local items stay local.`}
          detail={preset === 'custom' ? command.trim() : (info(preset)?.path ?? undefined)}
          confirmLabel={`Enable ${name}`}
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

function Exclusions({ ai, save, note }: { ai: AiSettings; save: Save; note: Note }) {
  const sidebar = useSidebar().data;
  const categories: MenuOption[] = (sidebar?.categories ?? []).map((c) => ({ id: c.id, label: c.name, color: c.color ?? undefined }));
  const folders: MenuOption[] = (sidebar?.folders ?? []).map((f) => ({ id: f.id, label: f.name, icon: 'folder' }));
  const set = (key: 'excludedCategoryIds' | 'excludedFolderIds', ids: string[]) =>
    void save(key, (s) => ({ ...s, ai: { ...s.ai, [key]: ids } }), 'Saved');

  return (
    <section className="set-group" aria-labelledby="set-h-local">
      <h3 id="set-h-local">Keep local</h3>
      <p>Never sent to cloud AI agents.</p>
      <Picker label="Categories" add="Add category" options={categories} value={ai.excludedCategoryIds} onChange={(ids) => set('excludedCategoryIds', ids)} />
      <SaveNote note={note} at="excludedCategoryIds" />
      <Picker label="Folders" add="Add folder" options={folders} value={ai.excludedFolderIds} onChange={(ids) => set('excludedFolderIds', ids)} />
      <SaveNote note={note} at="excludedFolderIds" />
    </section>
  );
}

function Picker({ label, add, options, value, onChange }: { label: string; add: string; options: MenuOption[]; value: string[]; onChange: (ids: string[]) => void }) {
  return (
    <div className="set-picker" role="group" aria-label={`${label} kept local`}>
      <span className="set-label">{label}</span>
      {value.map((id) => {
        const o = options.find((x) => x.id === id);
        return (
          <Chip key={id} color={o?.color} icon={o?.icon} onRemove={() => onChange(value.filter((v) => v !== id))} removeLabel={`Stop keeping ${o?.label ?? id} local`}>
            {o?.label ?? id}
          </Chip>
        );
      })}
      <OptionMenu label={`${label} kept local`} options={options} value={value} onChange={onChange} multiple searchable>
        <Chip variant="add" onClick={() => {}}>{add}</Chip>
      </OptionMenu>
    </div>
  );
}
