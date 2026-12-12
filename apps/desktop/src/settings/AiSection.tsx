import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import {
  emptyFilters, queryKeys, useClient, useSettings, useSidebar,
  type AiProvider, type AiSettings, type CliPreset, type CliProviderClient, type Settings,
} from '../client';
import { Button, Chip, OptionMenu, type MenuOption } from '../ui';
import { SaveNote, errorText, setKeys, useSaveSettings, when, type Note } from './shared';

const PROVIDERS: { id: AiProvider; label: string; hint: string }[] = [
  { id: 'off', label: 'Off', hint: 'Folio makes no filing suggestions.' },
  { id: 'rules', label: 'Rules only (on this device)', hint: 'Built-in rules spot dates, issuers and reference numbers. Nothing leaves this computer.' },
  { id: 'cli', label: 'Installed CLI agent', hint: 'Uses an AI command-line tool you already have, such as Claude Code or Codex. These usually send text to the cloud.' },
];

const PRESETS: { id: CliPreset; label: string }[] = [
  { id: 'claude', label: 'Claude Code' },
  { id: 'codex', label: 'Codex' },
  { id: 'custom', label: 'Custom command' },
];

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
      <Exclusions ai={ai} save={save} note={note} />
    </>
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
    queryKey: ['set-preview', docId, ai.excludedCategoryIds, ai.excludedFolderIds],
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
      const stored = await (client as CliProviderClient).enableCliProvider({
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
              : 'Choose a document to see what would be sent before you turn this on.'}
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
