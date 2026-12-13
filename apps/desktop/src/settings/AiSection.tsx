import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { useApp } from '../app/state';
import {
  emptyFilters, mutationId, queryKeys, useClient, useSettings, useSidebar,
  type AiProvider, type AiSettings, type CliPreset, type Settings,
} from '../client';
import { Button, Checkbox, Chip, OptionMenu, type MenuOption } from '../ui';
import { SaveNote, errorText, setKeys, useSaveSettings, when, type Note } from './shared';
import { findTaxonomyDuplicates, type TaxonomyDuplicateGroup } from './taxonomyDuplicates';

const PROVIDERS: { id: AiProvider; label: string; hint: string }[] = [
  { id: 'off', label: 'Off', hint: 'Folio makes no filing suggestions.' },
  { id: 'rules', label: 'Rules only (on this device)', hint: 'Basic keyword & date rules (not an AI model). Cannot understand document meaning or write descriptive titles. Nothing leaves this computer.' },
  { id: 'cli', label: 'Installed CLI agent', hint: 'Real AI (Claude Code or Codex) that reads and understands each document to write explanatory names and pick categories. Usually sends extracted text to the cloud.' },
];

const PRESETS: { id: CliPreset; label: string }[] = [
  { id: 'claude', label: 'Claude Code' },
  { id: 'codex', label: 'Codex' },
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
        <p>Suggestions propose a title, category, folder and tags for new documents. You review every one before anything changes.</p>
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
        <p>Keep folders, categories, tags and person roles in one unified language even when importing multi-language documents.</p>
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
          <span className="set-hint">
            Always uses one language for folders, categories, tags and person roles so receipts never split into “Fiş” and “Receipt”.
          </span>
        </label>
        <SaveNote note={note} at="taxonomyLanguage" />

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
              Reuse existing first, suggest new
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
              Strict (existing folders &amp; categories only)
            </label>
          </div>
          <span className="set-hint">
            {ai.taxonomyStrict
              ? 'AI will only choose from your existing folders and categories and will not propose new ones.'
              : 'AI reuses existing folders and categories first, and proposes new ones in your organization language when needed.'}
          </span>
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
          <span className="set-hint">AI writes an explanatory title so you know what is inside without opening the file.</span>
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
      <p>
        Detects existing split folders, categories and tags across languages or singular/plural forms and merges them into your organization language with Undo.
      </p>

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
          <p className="set-hint">No bilingual or singular/plural duplicates found in your folders, categories or tags.</p>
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
        `Turned on ${ai.disclosureAcceptedAt ? when(ai.disclosureAcceptedAt) : ''} after you reviewed what is sent. Document text goes to the agent’s provider.`]
      : ai.provider === 'rules'
        ? ['local', 'On this device', 'Rules run on this computer. Nothing is sent anywhere.']
        : ['off', 'Off', 'No suggestions are made and nothing is sent anywhere.'];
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
  const docs = useQuery({
    queryKey: setKeys.previewDocs,
    queryFn: () => client.listDocuments({ scope: { kind: 'library' }, filters: emptyFilters(), sort: 'recentlyAdded', limit: 200 }),
  });
  const [preset, setPreset] = useState(ai.cliPreset);
  const [command, setCommand] = useState(ai.cliCommand);
  const [docId, setDocId] = useState('');
  const doc = docs.data?.items.find((d) => d.id === docId);
  // ponytail: direct folder only; the core decides for subfolders. Hint only, the core enforces exclusions.
  const keptLocal = !!doc && ((doc.categoryId !== null && ai.excludedCategoryIds.includes(doc.categoryId)) ||
    (doc.folderId !== null && ai.excludedFolderIds.includes(doc.folderId)));
  const preview = useQuery({
    queryKey: ['set-preview', docId, ai.titleLanguage, ai.taxonomyLanguage, ai.taxonomyStrict, ai.excludedCategoryIds, ai.excludedFolderIds],
    queryFn: () => client.previewSuggestionPayload(docId),
    enabled: !!docId && !keptLocal,
  });

  const name = agentName(preset, command);
  const info = (p: CliPreset) => agents.data?.find((a) => a.preset === p);
  const runnable = preset === 'custom' ? !!command.trim() : !!info(preset)?.found;
  const canEnable = !on && runnable && !keptLocal && preview.isSuccess;

  /** While on, a new target is saved at once; `secureAi` then turns the provider off and clears the acceptance. */
  const retarget = (p: CliPreset, c: string) => {
    if (on && (p !== ai.cliPreset || c !== ai.cliCommand)) {
      keepOpen();
      void save('target', (s) => ({ ...s, ai: { ...s.ai, cliPreset: p, cliCommand: c } }),
        `Suggestions are off until you review what is sent to ${agentName(p, c)}`);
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
    if (p === 'custom') return 'Any command that reads text on standard input and prints JSON.';
    if (agents.isPending) return 'Looking for it…';
    const a = info(p);
    return a?.found ? `Found${a.path ? ` at ${a.path}` : ''}${a.version ? `, version ${a.version}` : ''}` : 'Not found on this computer';
  };

  return (
    <div className="set-sub">
      <fieldset className="set-field">
        <legend>Agent</legend>
        {PRESETS.map((p) => (
          <label key={p.id} className="set-radio">
            <input
              type="radio"
              name="set-preset"
              checked={preset === p.id}
              onChange={() => {
                setPreset(p.id);
                retarget(p.id, p.id === 'custom' ? command.trim() : ai.cliCommand);
              }}
            />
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

      <div className="set-disclosure" role="group" aria-labelledby="set-h-disclose">
        <h4 id="set-h-disclose">{on ? `What is sent to ${name}` : 'Before you turn this on'}</h4>
        <p>
          {name} runs on this computer, but it usually sends what it reads to its provider’s cloud service to work out an
          answer. For each document Folio asks about, it would send the text shown below: text from the first pages, the
          original filename and the names of your folders, categories, tags and people. It never sends the file itself or
          where it is stored, and the agent gets no access to your files or commands. Documents in categories and folders
          you keep local are never sent. What the provider does with the text is governed by its own terms.
        </p>
        <label className="set-label-block">
          <span className="set-label">See exactly what would be sent for</span>
          <select className="set-input" value={docId} onChange={(e) => setDocId(e.target.value)}>
            <option value="">Choose a document…</option>
            {docs.data?.items.map((d) => <option key={d.id} value={d.id}>{d.title}</option>)}
          </select>
        </label>
        {keptLocal ? (
          <p className="set-hint">This document is kept local, so nothing from it would be sent.</p>
        ) : preview.isError ? (
          <p className="set-error" role="alert">{errorText(preview.error)}</p>
        ) : preview.data ? (
          <>
            <span className="set-hint">
              {preview.data.text.length.toLocaleString()} characters, including {preview.data.candidateCount} folder, category, tag and person names to choose from:
            </span>
            {/* Rendered as text, never markup: React escapes it. */}
            <pre className="set-payload" tabIndex={0} aria-label="Text that would be sent">{preview.data.text}</pre>
          </>
        ) : docId ? (
          <p className="subtle">Preparing preview…</p>
        ) : null}
        <div className="set-row">
          {!on && (
            <Button variant="accent" disabled={!canEnable} onClick={() => void enable()}>
              Turn on and send text to {name}
            </Button>
          )}
          <SaveNote note={note} at="enable" />
        </div>
        {!on && !canEnable && (
          <span className="set-hint">
            {!runnable
              ? preset === 'custom' ? 'Enter the command to run.' : `${name} was not found. Install it or choose another agent.`
              : 'Step 1: Choose any document above to preview what text is sent, then click Turn on.'}
          </span>
        )}
      </div>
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
      <p>Documents filed in these categories or folders are never sent to a CLI agent, for example health, tax or finance papers.</p>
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
