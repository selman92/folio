import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useApp, type SettingsSection } from '../app/state';
import { ClientProvider, createMockClient, type DocumentClient, type FolioEvent, type Settings } from '../client';
import { ImportHost } from '../import/ImportHost';
import { ORGANIZATION_LANGUAGES, TITLE_LANGUAGES } from './AiSection';
import { useBackupProgress } from './backupProgress';
import { computeBackupMetrics, formatEta } from './BackupSection';
import { SettingsHost } from './SettingsHost';
import { secureAi } from './shared';

const initial = useApp.getState();

afterEach(() => {
  cleanup();
  useApp.setState(initial, true);
  useBackupProgress.getState().reset();
  vi.restoreAllMocks();
});

function setup(section: SettingsSection, client: DocumentClient = createMockClient()) {
  act(() => useApp.setState({ settings: section }));
  render(
    <ClientProvider client={client}>
      <SettingsHost />
    </ClientProvider>,
  );
  return client;
}

const radio = (name: RegExp) => screen.getByRole<HTMLInputElement>('radio', { name });
const button = (name: RegExp | string) => screen.getByRole<HTMLButtonElement>('button', { name });

/** A client whose stored settings already have Claude Code (or a custom command) turned on. */
async function cliOnClient(command = '') {
  const client = createMockClient();
  await client.enableCliProvider({ cliPreset: command ? 'custom' : 'claude', cliCommand: command });
  return client;
}

/** `updateSettings` never switches the CLI on, retargets it or writes an acceptance. */
function expectNoCliEnableThroughUpdate(update: { mock: { calls: [Settings][] } }, prev: Settings['ai'] | null) {
  for (const [s] of update.mock.calls) {
    if (s.ai.provider === 'cli') {
      expect(prev).toMatchObject({ provider: 'cli', cliPreset: s.ai.cliPreset, cliCommand: s.ai.cliCommand, disclosureAcceptedAt: s.ai.disclosureAcceptedAt });
    } else {
      expect(s.ai.disclosureAcceptedAt).toBeNull();
    }
  }
}

describe('AI opt-in', () => {
  it('turns the CLI provider on only through enableCliProvider, after the brief warning', async () => {
    const client = createMockClient();
    const update = vi.spyOn(client, 'updateSettings');
    const enableCli = vi.spyOn(client, 'enableCliProvider');
    setup('ai', client);

    fireEvent.click(await screen.findByRole('radio', { name: /^AI agent/ }));
    await screen.findByText(/C:\\Tools\\claude\.exe/);
    expect(screen.getByText(/Sends page text and catalog names to Claude Code/)).toBeTruthy();
    expect(screen.queryByRole('combobox', { name: /See exactly/ })).toBeNull();
    const enable = button('Turn on Claude Code…');
    await waitFor(() => expect(enable.disabled).toBe(false));
    expect(update).not.toHaveBeenCalled();
    expect(screen.getByText('Now: Off')).toBeTruthy();

    fireEvent.click(enable);
    const confirmDialog = await screen.findByRole('dialog', { name: 'Turn on Claude Code?' });
    fireEvent.click(within(confirmDialog).getByRole('button', { name: 'Cancel' }));
    expect(enableCli).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog', { name: 'Turn on Claude Code?' })).toBeNull();

    fireEvent.click(enable);
    fireEvent.click(within(await screen.findByRole('dialog', { name: 'Turn on Claude Code?' })).getByRole('button', { name: 'Turn on Claude Code' }));
    await waitFor(() => expect(enableCli).toHaveBeenCalledTimes(1));
    expect(enableCli.mock.calls[0][0]).toEqual({ cliPreset: 'claude', cliCommand: '' });
    expect(update).not.toHaveBeenCalled();
    expect(await screen.findByText('Now: Sends text to Claude Code')).toBeTruthy();
    expect((await client.getSettings()).ai.disclosureAcceptedAt).toEqual(expect.any(Number));
  });

  it('a declined host confirmation leaves the provider off with a calm note', async () => {
    const client = createMockClient();
    client.enableCliProvider = async () => {
      throw { class: 'invalid', message: 'you chose not to turn on the CLI agent' };
    };
    const update = vi.spyOn(client, 'updateSettings');
    setup('ai', client);
    fireEvent.click(await screen.findByRole('radio', { name: /^AI agent/ }));
    await screen.findByText(/C:\\Tools\\claude\.exe/);
    const enable = button('Turn on Claude Code…');
    await waitFor(() => expect(enable.disabled).toBe(false));
    fireEvent.click(enable);
    fireEvent.click(within(await screen.findByRole('dialog', { name: 'Turn on Claude Code?' })).getByRole('button', { name: 'Turn on Claude Code' }));
    expect(await screen.findByText(/Not turned on; suggestions stay off\. You chose not to turn on the CLI agent/)).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByText('Now: Off')).toBeTruthy();
    expect((await client.getSettings()).ai.provider).toBe('off');
    expect(update).not.toHaveBeenCalled();
  });

  it('blocks an agent that was not found and a custom preset without a command', async () => {
    setup('ai');
    fireEvent.click(await screen.findByRole('radio', { name: /^AI agent/ }));
    fireEvent.click(await screen.findByRole('radio', { name: /^Codex/ }));
    expect(button('Turn on Codex…').disabled).toBe(true);
    expect(screen.getByText(/Codex is not installed/)).toBeTruthy();

    fireEvent.click(radio(/^Custom command/));
    expect(button(/Turn on a custom command/).disabled).toBe(true);
    fireEvent.change(screen.getByRole('textbox', { name: 'Command' }), { target: { value: 'my-agent --json' } });
    expect(button('Turn on my-agent…').disabled).toBe(false);
  });

  it('renders icons for all supported agents and enables Gemini CLI preset', async () => {
    const client = createMockClient();
    const enableCli = vi.spyOn(client, 'enableCliProvider');
    setup('ai', client);

    fireEvent.click(await screen.findByRole('radio', { name: /^AI agent/ }));
    await screen.findByText(/C:\\Tools\\gemini\.cmd/);

    for (const preset of ['claude', 'codex', 'agy', 'gemini', 'opencode', 'copilot', 'custom']) {
      expect(document.querySelector(`.set-agent-icon[data-agent="${preset}"] svg`)).toBeTruthy();
    }
    expect(screen.getByRole('radio', { name: /^Antigravity \(agy\).*1\.5\.30/ })).toBeTruthy();
    expect(screen.getByRole('radio', { name: /^OpenCode/ })).toBeTruthy();
    expect(screen.getByRole('radio', { name: /^GitHub Copilot/ })).toBeTruthy();

    fireEvent.click(radio(/^Gemini CLI/));
    const enable = button('Turn on Gemini CLI…');
    await waitFor(() => expect(enable.disabled).toBe(false));
    fireEvent.click(enable);
    fireEvent.click(within(await screen.findByRole('dialog', { name: 'Turn on Gemini CLI?' })).getByRole('button', { name: 'Turn on Gemini CLI' }));
    await waitFor(() => expect(enableCli).toHaveBeenCalledWith({ cliPreset: 'gemini', cliCommand: '' }));
    expect(await screen.findByText('Now: Sends text to Gemini CLI')).toBeTruthy();
  });

  it('turning the provider off clears the acceptance', async () => {
    const client = await cliOnClient();
    const update = vi.spyOn(client, 'updateSettings');
    setup('ai', client);
    expect(await screen.findByText('Now: Sends text to Claude Code')).toBeTruthy();
    fireEvent.click(radio(/^Off/));
    await waitFor(async () => expect((await client.getSettings()).ai).toMatchObject({ provider: 'off', disclosureAcceptedAt: null }));
    await waitFor(() => expect(screen.queryByText(/^Now:/)).toBeNull());
    expectNoCliEnableThroughUpdate(update, null);
  });

  it('changing the command or the agent clears the acceptance', async () => {
    const client = await cliOnClient('old-agent');
    const update = vi.spyOn(client, 'updateSettings');
    setup('ai', client);
    const field = await screen.findByRole('textbox', { name: 'Command' });
    fireEvent.change(field, { target: { value: 'new-agent --json' } });
    fireEvent.blur(field);
    await waitFor(async () =>
      expect((await client.getSettings()).ai).toMatchObject({ provider: 'off', cliCommand: 'new-agent --json', disclosureAcceptedAt: null }));
    expect(await screen.findByText(/Suggestions are off until you confirm new-agent/)).toBeTruthy();
    expect(button('Turn on new-agent…').disabled).toBe(false);
    expectNoCliEnableThroughUpdate(update, null);

    const other = await cliOnClient();
    cleanup();
    setup('ai', other);
    fireEvent.click(await screen.findByRole('radio', { name: /^Codex/ }));
    await waitFor(async () => expect((await other.getSettings()).ai).toMatchObject({ provider: 'off', cliPreset: 'codex', disclosureAcceptedAt: null }));
  });

  it('secureAi never lets updateSettings turn the CLI on or write an acceptance', () => {
    const base: Settings = {
      ai: { provider: 'cli', cliPreset: 'claude', cliCommand: '', disclosureAcceptedAt: 5, excludedCategoryIds: [], excludedFolderIds: [], titleLanguage: '', taxonomyLanguage: 'en', taxonomyStrict: false, localPreset: 'ollama', localBaseUrl: '', localModel: '' },
      hideThumbnails: false,
      ocrLanguages: ['eng'],
    };
    const ai = (patch: Partial<Settings['ai']>) => ({ ...base, ai: { ...base.ai, ...patch } });
    const off = ai({ provider: 'off', disclosureAcceptedAt: null });
    // Already on, same target: kept, with the stored acceptance whatever the change carries.
    expect(secureAi(base, ai({ excludedFolderIds: ['f_home'] })).ai).toMatchObject({ provider: 'cli', disclosureAcceptedAt: 5 });
    expect(secureAi(base, ai({ disclosureAcceptedAt: 9 })).ai).toMatchObject({ provider: 'cli', disclosureAcceptedAt: 5 });
    // Retargeted, switched away, or switched on from off: never cli, never an acceptance.
    expect(secureAi(base, ai({ cliPreset: 'codex', disclosureAcceptedAt: 9 })).ai).toMatchObject({ provider: 'off', disclosureAcceptedAt: null });
    expect(secureAi(base, ai({ provider: 'rules' })).ai).toMatchObject({ provider: 'rules', disclosureAcceptedAt: null });
    expect(secureAi(off, ai({ disclosureAcceptedAt: 9 })).ai).toMatchObject({ provider: 'off', disclosureAcceptedAt: null });
  });

  it('keeps the CLI on while keep-local exclusions change, without rewriting the acceptance', async () => {
    const client = await cliOnClient();
    const accepted = (await client.getSettings()).ai.disclosureAcceptedAt;
    const update = vi.spyOn(client, 'updateSettings');
    setup('ai', client);
    fireEvent.click(await screen.findByRole('button', { name: 'Add category' }));
    fireEvent.click(await screen.findByRole('option', { name: /Statement/ }));
    await waitFor(async () => expect((await client.getSettings()).ai).toMatchObject({ provider: 'cli', disclosureAcceptedAt: accepted, excludedCategoryIds: ['c_statement'] }));
    expectNoCliEnableThroughUpdate(update, { ...(await client.getSettings()).ai });
  });

  it('saves keep-local exclusions', async () => {
    const client = setup('ai');
    fireEvent.click(await screen.findByRole('button', { name: 'Add category' }));
    fireEvent.click(await screen.findByRole('option', { name: /Statement/ }));
    await waitFor(async () => expect((await client.getSettings()).ai.excludedCategoryIds).toEqual(['c_statement']));
    fireEvent.click(screen.getByRole('option', { name: /Invoice/ }));
    await waitFor(async () => expect((await client.getSettings()).ai.excludedCategoryIds).toEqual(['c_statement', 'c_invoice']));
    fireEvent.keyDown(screen.getByRole('combobox', { name: /Filter Categories never sent/ }), { key: 'Escape' });

    fireEvent.click(screen.getByRole('button', { name: 'Add folder' }));
    fireEvent.click(await screen.findByRole('option', { name: /Finance/ }));
    await waitFor(async () => expect((await client.getSettings()).ai.excludedFolderIds).toEqual(['f_finance']));
    fireEvent.keyDown(screen.getByRole('combobox', { name: /Filter Folders never sent/ }), { key: 'Escape' });

    fireEvent.click(screen.getByRole('button', { name: 'Allow sending Statement' }));
    await waitFor(async () => expect((await client.getSettings()).ai.excludedCategoryIds).toEqual(['c_invoice']));
  });
});

describe('Local model opt-in', () => {
  const LAN = 'http://192.168.1.50:11434';
  const serverUrl = () => screen.getByRole<HTMLInputElement>('textbox', { name: 'Server URL' });

  async function openLocal(client: DocumentClient) {
    setup('ai', client);
    fireEvent.click(await screen.findByRole('radio', { name: /^Local model/ }));
    await screen.findByRole('radio', { name: /^Ollama.*Running · 2 models/ });
  }

  it('detects Ollama, tests a discovered model and turns a localhost model on directly', async () => {
    const client = createMockClient();
    const update = vi.spyOn(client, 'updateSettings');
    const enableLocal = vi.spyOn(client, 'enableLocalProvider');
    const testLocal = vi.spyOn(client, 'testLocalModel');
    await openLocal(client);

    for (const p of ['ollama', 'lmStudio', 'llamaCpp', 'jan', 'custom']) {
      expect(document.querySelector(`.set-agent-icon[data-local-provider="${p}"] svg`)).toBeTruthy();
    }
    expect(radio(/^Ollama/).checked).toBe(true);
    expect(radio(/^LM Studio.*Not running/)).toBeTruthy();
    expect(radio(/^Custom OpenAI server.*OpenAI-compatible \/v1 endpoint/)).toBeTruthy();
    expect(serverUrl().placeholder).toBe('http://127.0.0.1:11434');
    expect(screen.getByText('On this device — nothing leaves this computer. Analyzes all documents.')).toBeTruthy();
    expect(screen.getByText('Now: Off')).toBeTruthy();

    const model = screen.getByRole<HTMLSelectElement>('combobox', { name: 'Model' });
    expect(model.value).toBe('qwen2.5:7b');
    expect([...model.options].map((o) => o.value)).toEqual(['qwen2.5:7b', 'llama3.2:latest']);
    fireEvent.change(model, { target: { value: 'llama3.2:latest' } });
    // Manual entry is always one click away, and back.
    fireEvent.click(button('Enter manually'));
    expect(screen.getByRole<HTMLInputElement>('textbox', { name: 'Model' }).value).toBe('llama3.2:latest');
    fireEvent.click(button('Pick from list'));
    fireEvent.change(screen.getByRole('combobox', { name: 'Model' }), { target: { value: 'qwen2.5:7b' } });

    fireEvent.click(button('Test connection'));
    expect(await screen.findByText('Connected in 142 ms')).toBeTruthy();
    expect(testLocal).toHaveBeenCalledWith({ preset: 'ollama', baseUrl: '', model: 'qwen2.5:7b' });
    expect(update).not.toHaveBeenCalled();

    fireEvent.click(button('Use Ollama'));
    expect(await screen.findByText('Now: Local model · Ollama (qwen2.5:7b)')).toBeTruthy();
    expect(screen.getByText('Runs on this computer · nothing leaves your device.')).toBeTruthy();
    expect(screen.queryByRole('dialog', { name: /Turn on/ })).toBeNull();
    expect(enableLocal).not.toHaveBeenCalled();
    expect((await client.getSettings()).ai).toMatchObject({
      provider: 'local', localPreset: 'ollama', localBaseUrl: '', localModel: 'qwen2.5:7b', disclosureAcceptedAt: null,
    });
    // Nothing left to save.
    expect(screen.queryByRole('button', { name: 'Use Ollama' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Save changes' })).toBeNull();
  });

  it('asks before turning on a network server, keeps it for model changes, and asks again for a new address', async () => {
    const client = createMockClient();
    const update = vi.spyOn(client, 'updateSettings');
    const enableLocal = vi.spyOn(client, 'enableLocalProvider');
    await openLocal(client);

    fireEvent.change(serverUrl(), { target: { value: LAN } });
    expect(screen.getByText('Network server — sends extracted text to 192.168.1.50:11434 and honors the exclusions below.')).toBeTruthy();
    // The model chosen from the local list stays in hand; nothing is listed for the new address yet.
    expect(screen.getByRole<HTMLInputElement>('textbox', { name: 'Model' }).value).toBe('qwen2.5:7b');
    fireEvent.click(button('Refresh'));
    expect(await screen.findByText(/Could not reach a model server at http:\/\/192\.168\.1\.50:11434\. You can still type a model name\./)).toBeTruthy();

    fireEvent.click(button('Turn on Ollama…'));
    const dialog = await screen.findByRole('dialog', { name: 'Turn on Ollama?' });
    expect(within(dialog).getByText(/send page text and catalog names over your network to http:\/\/192\.168\.1\.50:11434/)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(enableLocal).not.toHaveBeenCalled();
    expect(screen.getByText('Now: Off')).toBeTruthy();

    fireEvent.click(button('Turn on Ollama…'));
    fireEvent.click(within(await screen.findByRole('dialog', { name: 'Turn on Ollama?' })).getByRole('button', { name: 'Turn on Ollama' }));
    await waitFor(() => expect(enableLocal).toHaveBeenCalledWith({ localPreset: 'ollama', localBaseUrl: LAN, localModel: 'qwen2.5:7b' }));
    expect(await screen.findByText('Now: Network server · Ollama (qwen2.5:7b)')).toBeTruthy();
    expect(screen.getByText(/sends extracted text to 192\.168\.1\.50:11434\.$/)).toBeTruthy();
    const accepted = (await client.getSettings()).ai.disclosureAcceptedAt;
    expect(accepted).toEqual(expect.any(Number));
    expect(update).not.toHaveBeenCalled();

    // Another model on the same confirmed server: saved directly, acceptance kept.
    fireEvent.change(screen.getByRole('textbox', { name: 'Model' }), { target: { value: 'llama3' } });
    fireEvent.click(button('Save changes'));
    await waitFor(async () => expect((await client.getSettings()).ai).toMatchObject({ provider: 'local', localBaseUrl: LAN, localModel: 'llama3', disclosureAcceptedAt: accepted }));
    expect(screen.queryByRole('dialog', { name: /Turn on/ })).toBeNull();

    // Another network address needs a fresh confirmation; it is never saved silently.
    fireEvent.change(serverUrl(), { target: { value: 'http://192.168.1.51:11434' } });
    expect(screen.queryByRole('button', { name: 'Save changes' })).toBeNull();
    fireEvent.click(button('Turn on Ollama…'));
    expect(await screen.findByRole('dialog', { name: 'Turn on Ollama?' })).toBeTruthy();
    for (const [s] of update.mock.calls) expect(s.ai.localBaseUrl).not.toContain('192.168.1.51');
    expect((await client.getSettings()).ai.localBaseUrl).toBe(LAN);
  });

  it('falls back to typing a model name when a server lists none', async () => {
    const client = createMockClient();
    const enableLocal = vi.spyOn(client, 'enableLocalProvider');
    await openLocal(client);

    fireEvent.click(radio(/^LM Studio/));
    expect(screen.queryByRole('combobox', { name: 'Model' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Enter manually' })).toBeNull();
    expect(screen.getByText(/No models found yet\. Start the LM Studio server/)).toBeTruthy();
    expect(serverUrl().placeholder).toBe('http://127.0.0.1:1234');
    const model = screen.getByRole<HTMLInputElement>('textbox', { name: 'Model' });
    expect(model.placeholder).toBe('qwen2.5:7b');
    expect(button('Use LM Studio').disabled).toBe(true);
    expect(button('Test connection').disabled).toBe(true);
    fireEvent.change(model, { target: { value: 'qwen3-8b' } });
    fireEvent.click(button('Test connection'));
    expect(await screen.findByText(/Could not reach a model server/)).toBeTruthy();
    fireEvent.click(button('Use LM Studio'));
    expect(await screen.findByText('Now: Local model · LM Studio (qwen3-8b)')).toBeTruthy();
    expect(enableLocal).not.toHaveBeenCalled();

    // A custom server needs its address first.
    fireEvent.click(radio(/^Custom OpenAI server/));
    expect(serverUrl().placeholder).toBe('http://127.0.0.1:8000/v1');
    expect(screen.getByText(/Enter your server’s address/)).toBeTruthy();
    fireEvent.change(screen.getByRole('textbox', { name: 'Model' }), { target: { value: 'my-model' } });
    expect(button('Save changes').disabled).toBe(true);
    fireEvent.change(serverUrl(), { target: { value: 'http://127.0.0.1:8000/v1' } });
    expect(screen.getByText(/On this device/)).toBeTruthy();
    fireEvent.click(button('Save changes'));
    await waitFor(async () => expect((await client.getSettings()).ai).toMatchObject({
      provider: 'local', localPreset: 'custom', localBaseUrl: 'http://127.0.0.1:8000/v1', localModel: 'my-model', disclosureAcceptedAt: null,
    }));
    expect(await screen.findByText('Now: Local model · Custom OpenAI server (my-model)')).toBeTruthy();
  });

  it('secureAi saves a localhost model directly but guards a network server', () => {
    const base: Settings = {
      ai: { provider: 'off', cliPreset: 'claude', cliCommand: '', disclosureAcceptedAt: null, excludedCategoryIds: [], excludedFolderIds: [], titleLanguage: '', taxonomyLanguage: 'en', taxonomyStrict: false, localPreset: 'ollama', localBaseUrl: '', localModel: 'qwen2.5:7b' },
      hideThumbnails: false,
      ocrLanguages: ['eng'],
    };
    const with_ = (s: Settings, patch: Partial<Settings['ai']>): Settings => ({ ...s, ai: { ...s.ai, ...patch } });
    // On this computer: allowed directly, never with an acceptance.
    expect(secureAi(base, with_(base, { provider: 'local', disclosureAcceptedAt: 9 })).ai).toMatchObject({ provider: 'local', disclosureAcceptedAt: null });
    expect(secureAi(base, with_(base, { provider: 'local', localPreset: 'lmStudio', localBaseUrl: 'http://localhost:1234' })).ai).toMatchObject({ provider: 'local', disclosureAcceptedAt: null });
    // A network server never confirmed: saved as off.
    expect(secureAi(base, with_(base, { provider: 'local', localBaseUrl: LAN, disclosureAcceptedAt: 9 })).ai).toMatchObject({ provider: 'off', disclosureAcceptedAt: null });

    const confirmed = with_(base, { provider: 'local', localBaseUrl: LAN, localModel: 'llama3', disclosureAcceptedAt: 5 });
    // Same confirmed server: another model, other edits or a trailing slash keep the stored acceptance.
    expect(secureAi(confirmed, with_(confirmed, { localModel: 'qwen2.5:7b', disclosureAcceptedAt: 9 })).ai)
      .toMatchObject({ provider: 'local', localModel: 'qwen2.5:7b', disclosureAcceptedAt: 5 });
    expect(secureAi(confirmed, with_(confirmed, { localBaseUrl: `${LAN}/`, excludedFolderIds: ['f_home'] })).ai)
      .toMatchObject({ provider: 'local', disclosureAcceptedAt: 5 });
    // Another address or preset: off until confirmed again.
    expect(secureAi(confirmed, with_(confirmed, { localBaseUrl: 'http://192.168.1.51:11434' })).ai).toMatchObject({ provider: 'off', disclosureAcceptedAt: null });
    expect(secureAi(confirmed, with_(confirmed, { localPreset: 'lmStudio' })).ai).toMatchObject({ provider: 'off', disclosureAcceptedAt: null });
    // A stored network setting without acceptance grants nothing.
    expect(secureAi(with_(confirmed, { disclosureAcceptedAt: null }), confirmed).ai).toMatchObject({ provider: 'off', disclosureAcceptedAt: null });
    // Back to this computer, or away from local: acceptance dropped.
    expect(secureAi(confirmed, with_(confirmed, { localBaseUrl: 'http://127.0.0.1:11434' })).ai).toMatchObject({ provider: 'local', disclosureAcceptedAt: null });
    expect(secureAi(confirmed, with_(confirmed, { provider: 'rules' })).ai).toMatchObject({ provider: 'rules', disclosureAcceptedAt: null });
    expect(secureAi(confirmed, with_(confirmed, { provider: 'cli' })).ai).toMatchObject({ provider: 'off', disclosureAcceptedAt: null });
  });
});

describe('Backup, restore and export', () => {
  const SECRET = 'correct horse battery';

  async function openBackup(client: DocumentClient) {
    setup('backup', client);
    fireEvent.click(await screen.findByRole('button', { name: /Back up now/ }));
    fireEvent.click(button('Choose destination'));
    await screen.findByText('D:\\Folio backups');
  }

  it('mismatched passphrases block the backup', async () => {
    const client = createMockClient();
    const backup = vi.spyOn(client, 'backupNow');
    await openBackup(client);
    fireEvent.change(screen.getByLabelText('Passphrase'), { target: { value: SECRET } });
    fireEvent.change(screen.getByLabelText('Enter the passphrase again'), { target: { value: SECRET + 'x' } });
    expect(screen.getByRole('alert').textContent).toBe('The passphrases do not match.');
    expect(button('Back up').disabled).toBe(true);
    fireEvent.submit(screen.getByRole('form', { name: 'Back up now' }));
    expect(backup).not.toHaveBeenCalled();
  });

  it('sends the passphrase only to backupNow: never app state, storage, a toast, a log or error text', async () => {
    const client = createMockClient();
    const logs = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m));
    client.backupNow = vi.fn(async (req) => {
      throw { class: 'io', message: `could not write with ${req.passphrase} to ${req.destinationDir}` };
    });
    await openBackup(client);
    fireEvent.change(screen.getByLabelText('Passphrase'), { target: { value: SECRET } });
    fireEvent.change(screen.getByLabelText('Enter the passphrase again'), { target: { value: SECRET } });
    fireEvent.click(button('Back up'));

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toBe('Could not write with ••• to D:\\Folio backups');
    expect(client.backupNow).toHaveBeenCalledWith({ destinationDir: 'D:\\Folio backups', passphrase: SECRET });
    expect(JSON.stringify(useApp.getState())).not.toContain(SECRET);
    expect(useApp.getState().toast).toBeNull();
    expect(JSON.stringify({ ...localStorage })).not.toContain(SECRET);
    for (const log of logs) expect(JSON.stringify(log.mock.calls)).not.toContain(SECRET);
    expect(document.body.textContent).not.toContain(SECRET);
  });

  it('backs up and shows the verified result, clearing the passphrase', async () => {
    const client = createMockClient();
    await openBackup(client);
    fireEvent.change(screen.getByLabelText('Passphrase'), { target: { value: SECRET } });
    fireEvent.change(screen.getByLabelText('Enter the passphrase again'), { target: { value: SECRET } });
    fireEvent.click(button('Back up'));
    expect(await screen.findByText(/Backup verified: 10 documents/)).toBeTruthy();
    expect(screen.queryByLabelText('Passphrase')).toBeNull();
    expect(await screen.findByText(/Last verified backup/)).toBeTruthy();
    expect(JSON.stringify(useApp.getState())).not.toContain(SECRET);
  });

  it('keeps backup running in the background when Settings closes, shows bottom-left progress, and resumes view on reopen', async () => {
    const listeners = new Set<(e: FolioEvent) => void>();
    const emit = (e: FolioEvent) => listeners.forEach((l) => l(e));
    let finishBackup!: () => void;
    const client = createMockClient();
    client.subscribe = (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    };
    client.backupNow = () =>
      new Promise((resolve) => {
        finishBackup = () =>
          resolve({ path: 'D:\\Folio backups\\folio-backup.folio', bytes: 1000, documents: 10, verified: true });
      });

    act(() => useApp.setState({ settings: 'backup' }));
    render(
      <ClientProvider client={client}>
        <SettingsHost />
        <ImportHost />
      </ClientProvider>,
    );
    fireEvent.click(await screen.findByRole('button', { name: /Back up now/ }));
    fireEvent.click(button('Choose destination'));
    await screen.findByText('D:\\Folio backups');
    fireEvent.change(screen.getByLabelText('Passphrase'), { target: { value: SECRET } });
    fireEvent.change(screen.getByLabelText('Enter the passphrase again'), { target: { value: SECRET } });
    fireEvent.click(button('Back up'));

    // Live progress appears in Settings AND in the bottom-left dock immediately.
    const bar = await screen.findByRole('progressbar', { name: 'Backup progress' });
    expect(screen.getByText(/Snapshotting library/)).toBeTruthy();
    expect(screen.getByRole('list', { name: 'Backup stages' })).toBeTruthy();
    const dock = within(screen.getByRole('region', { name: 'Import progress' }));
    expect(dock.getByText(/Snapshotting…/)).toBeTruthy();

    // Archiving stage updates both Settings and the bottom-left dock.
    act(() => {
      emit({ type: 'backupProgress', stage: 'archiving', filesDone: 40, filesTotal: 100, bytesDone: 5_000_000, bytesTotal: 10_000_000 });
    });
    expect(screen.getByText('Encrypting & archiving files')).toBeTruthy();
    expect(screen.getByText(/40 \/ 100 files/)).toBeTruthy();
    expect(bar.getAttribute('aria-valuenow')).toBe('35');
    expect(dock.getByText('Backing up · 35%')).toBeTruthy();

    // Close Settings: backup keeps running and bottom-left dock continues updating live.
    act(() => useApp.getState().closeSettings());
    expect(screen.queryByRole('dialog', { name: 'Settings' })).toBeNull();
    act(() => {
      emit({ type: 'backupProgress', stage: 'verifying', filesDone: 80, filesTotal: 100, bytesDone: 8_000_000, bytesTotal: 10_000_000 });
    });
    expect(dock.getByText(/Verifying backup · 91%/)).toBeTruthy();
    expect(dock.getByText(/80\/100 files/)).toBeTruthy();

    // Clicking the bottom-left dock row reopens Settings > Backup with the exact live progress.
    fireEvent.click(dock.getByRole('button', { name: /Verifying backup/ }));
    expect(useApp.getState().settings).toBe('backup');
    expect(await screen.findByText('Verifying encrypted archive')).toBeTruthy();
    expect(screen.getByText(/80 \/ 100 files/)).toBeTruthy();

    // Pure ETA & metrics helpers format remaining time cleanly.
    expect(formatEta(null)).toBe('Estimating time…');
    expect(formatEta(1.2)).toBe('Almost done…');
    expect(formatEta(18)).toBe('~18s left');
    expect(formatEta(95)).toBe('~1m 35s left');
    expect(
      computeBackupMetrics({ stage: 'verifying', filesDone: 50, filesTotal: 100, bytesDone: 50_000, bytesTotal: 100_000 }, 5000).etaSeconds,
    ).toBeCloseTo(5, 1);

    // Finishing updates Settings and shows "Backup verified" in the bottom-left dock.
    act(() => finishBackup());
    expect(await screen.findByText(/Backup verified: 10 documents/)).toBeTruthy();
    expect(dock.getByText('Backup verified')).toBeTruthy();
    expect(screen.queryByRole('progressbar', { name: 'Backup progress' })).toBeNull();
  });

  it('restores into a separate folder with the expected request', async () => {
    const client = createMockClient();
    const restore = vi.spyOn(client, 'restoreBackup');
    setup('backup', client);
    fireEvent.click(await screen.findByRole('button', { name: /Restore from backup/ }));
    fireEvent.click(button('Choose backup file'));
    await screen.findByText('D:\\Folio backups\\folio-backup.folio');
    fireEvent.change(screen.getByLabelText('Backup passphrase'), { target: { value: SECRET } });
    expect(button('Restore').disabled).toBe(true);
    fireEvent.click(button('Choose restore into'));
    await waitFor(() => expect(button('Restore').disabled).toBe(false));
    fireEvent.click(button('Restore'));
    expect(await screen.findByText(/Restored and verified 10 documents/)).toBeTruthy();
    expect(restore).toHaveBeenCalledWith({ archivePath: 'D:\\Folio backups\\folio-backup.folio', targetDir: 'D:\\Folio backups', passphrase: SECRET });

    // Then offers to switch to it.
    const open = vi.spyOn(client, 'openLibrary');
    const dir = (await restore.mock.results[0].value).libraryDir;
    fireEvent.click(button('Open restored library'));
    await waitFor(() => expect(open).toHaveBeenCalledWith(dir));
    await waitFor(() => expect(useApp.getState().settings).toBeNull());
  });

  it('shows the library folder in General', async () => {
    const client = createMockClient();
    const dir = (await client.getSidebar()).status.libraryDir;
    setup('general', client);
    expect(await screen.findByText(dir)).toBeTruthy();
  });

  it('exports every document with the chosen options', async () => {
    const client = createMockClient();
    const exp = vi.spyOn(client, 'exportDocuments');
    setup('backup', client);
    fireEvent.click(await screen.findByRole('button', { name: /Export everything/ }));
    fireEvent.click(button('Choose destination'));
    await screen.findByText('D:\\Folio backups');
    fireEvent.click(screen.getByRole('checkbox', { name: /Use document titles as filenames/ }));
    fireEvent.click(radio(/Keep both/));
    fireEvent.click(button('Export'));
    expect(await screen.findByText(/Exported 10 files/)).toBeTruthy();
    expect(exp).toHaveBeenCalledWith({ documentIds: null, destinationDir: 'D:\\Folio backups', useTitles: false, includeManifest: true, onConflict: 'rename' });
  });
});

describe('General and import', () => {
  it('saves hide thumbnails and shares the stored settings', async () => {
    const client = setup('general');
    const box = await screen.findByRole<HTMLInputElement>('checkbox', { name: /Hide thumbnails/ });
    await waitFor(() => expect(box.disabled).toBe(false));
    fireEvent.click(box);
    expect(await screen.findByText('Thumbnails hidden')).toBeTruthy();
    expect((await client.getSettings()).hideThumbnails).toBe(true);
    expect(box.checked).toBe(true);
  });

  it('uses the same theme preference as the topbar', async () => {
    setup('general');
    fireEvent.click(radio(/Dark/));
    expect(useApp.getState().theme).toBe('slate');
  });

  it('shows watch-folder errors in place and stops watching', async () => {
    const client = createMockClient();
    const set = client.setWatchFolder.bind(client);
    client.setWatchFolder = async (req) => {
      if (req.path) throw { class: 'invalid', message: 'the folder is inside the library' };
      return set(req);
    };
    setup('import', client);
    fireEvent.click(await screen.findByRole('button', { name: 'Choose folder…' }));
    expect(await screen.findByText('The folder is inside the library')).toBeTruthy();

    client.setWatchFolder = set;
    fireEvent.click(button('Choose folder…'));
    expect(await screen.findByText('Watching this folder')).toBeTruthy();
    fireEvent.click(button('Stop watching'));
    expect(await screen.findByText('No folder is being watched.')).toBeTruthy();
  });

  it('moves between sections with the arrow keys', async () => {
    setup('general');
    const tab = screen.getByRole('tab', { name: 'General' });
    expect(document.activeElement).toBe(tab);
    fireEvent.keyDown(tab, { key: 'ArrowDown' });
    expect(useApp.getState().settings).toBe('import');
    expect(document.activeElement).toBe(screen.getByRole('tab', { name: 'Import' }));
    fireEvent.keyDown(document.activeElement!, { key: 'End' });
    expect(useApp.getState().settings).toBe('telegram');
  });
});

describe('Organization language, strictness & bilingual duplicate cleanup', () => {
  it('excludes auto/empty from ORGANIZATION_LANGUAGES while preserving TITLE_LANGUAGES', () => {
    expect(TITLE_LANGUAGES.some((l) => l.code === '')).toBe(true);
    expect(ORGANIZATION_LANGUAGES.some((l) => l.code === '' || l.code === 'auto')).toBe(false);
    expect(ORGANIZATION_LANGUAGES.length).toBe(TITLE_LANGUAGES.length - 1);
  });

  it('persists taxonomyLanguage, taxonomyStrict, and titleLanguage and updates suggestion payloads', async () => {
    const client = createMockClient();
    setup('ai', client);

    const orgSelect = await screen.findByRole<HTMLSelectElement>('combobox', { name: /Folders, categories and tags/ });
    const orgValues = Array.from(orgSelect.options).map((o) => o.value);
    expect(orgValues).not.toContain('');
    expect(orgValues).not.toContain('auto');
    expect(orgSelect.value).toBe('en');

    const titleSelect = screen.getByRole<HTMLSelectElement>('combobox', { name: /^Titles/ });
    expect(titleSelect.value).toBe('');

    fireEvent.change(orgSelect, { target: { value: 'tr' } });
    await waitFor(async () => expect((await client.getSettings()).ai.taxonomyLanguage).toBe('tr'));
    expect((await client.previewSuggestionPayload('d_lease')).text).toContain('Organization language: tr');

    fireEvent.click(radio(/Existing only/));
    await waitFor(async () => expect((await client.getSettings()).ai.taxonomyStrict).toBe(true));
    expect((await client.previewSuggestionPayload('d_lease')).text).toContain('Taxonomy strictness: strict');

    fireEvent.change(titleSelect, { target: { value: 'de' } });
    await waitFor(async () => expect((await client.getSettings()).ai.titleLanguage).toBe('de'));
  });

  it('detects bilingual & nested folder duplicates, merges bottom-up via deleteEntity, and supports reverse Undo', async () => {
    const client = createMockClient();
    const receiptCat = (await client.getSidebar()).categories.find((c) => c.name === 'Receipt')!;
    const receiptFld = await client.saveFolder({ name: 'Receipts' });
    const groceriesFld = await client.saveFolder({ name: 'Groceries', parentId: receiptFld.id });
    const fisCat = await client.saveCategory({ name: 'Fiş' });
    const faturaTag = await client.saveTag({ name: 'Fatura' });
    const invoiceTag = await client.saveTag({ name: 'Invoice' });
    const fislerFld = await client.saveFolder({ name: 'Fişler' });
    const marketFld = await client.saveFolder({ name: 'Market', parentId: fislerFld.id });

    const delSpy = vi.spyOn(client, 'deleteEntity');
    const undoSpy = vi.spyOn(client, 'undo');
    setup('ai', client);

    const cleanupSection = await screen.findByRole('region', { name: 'Duplicates across languages' });
    expect(await within(cleanupSection).findByText(/“Fiş”/)).toBeTruthy();
    expect(within(cleanupSection).getByText(/→ Merge into Receipt \(/)).toBeTruthy();
    expect(within(cleanupSection).getByText(/“Fatura”/)).toBeTruthy();
    expect(within(cleanupSection).getByText(/→ Merge into Invoice \(/)).toBeTruthy();
    expect(within(cleanupSection).getByText(/“Fişler \/ Market”/)).toBeTruthy();
    expect(within(cleanupSection).getByText(/→ Merge into Receipts \/ Groceries \(/)).toBeTruthy();

    const boxes = within(cleanupSection).getAllByRole<HTMLInputElement>('checkbox');
    expect(boxes).toHaveLength(4);
    expect(boxes.every((b) => b.checked)).toBe(true);
    expect(within(cleanupSection).getByRole('button', { name: 'Merge 4 selected' })).toBeTruthy();

    // Uncheck one group and verify count updates, then re-check.
    fireEvent.click(boxes[0]);
    expect(within(cleanupSection).getByRole('button', { name: 'Merge 3 selected' })).toBeTruthy();
    fireEvent.click(boxes[0]);

    fireEvent.click(within(cleanupSection).getByRole('button', { name: 'Merge 4 selected' }));

    await waitFor(() => expect(delSpy).toHaveBeenCalledTimes(4));
    // Deepest folder (Market -> Groceries) MUST be merged before parent folder (Fişler -> Receipts).
    const folderCalls = delSpy.mock.calls.filter(([req]) => req.kind === 'folder').map(([req]) => req);
    expect(folderCalls.map((c) => [c.id, c.replaceWith])).toEqual([
      [marketFld.id, groceriesFld.id],
      [fislerFld.id, receiptFld.id],
    ]);
    expect(delSpy.mock.calls.some(([req]) => req.kind === 'category' && req.id === fisCat.id && req.replaceWith === receiptCat.id && !req.dryRun)).toBe(true);
    expect(delSpy.mock.calls.some(([req]) => req.kind === 'tag' && req.id === faturaTag.id && req.replaceWith === invoiceTag.id && !req.dryRun)).toBe(true);

    const undoBtn = await within(cleanupSection).findByRole('button', { name: 'Undo merge' });
    expect(within(cleanupSection).getByText(/Merged 4 duplicates/)).toBeTruthy();

    const sidebarAfterMerge = await client.getSidebar();
    expect(sidebarAfterMerge.categories.some((c) => c.id === fisCat.id)).toBe(false);
    expect(sidebarAfterMerge.tags.some((t) => t.id === faturaTag.id)).toBe(false);
    expect(sidebarAfterMerge.folders.some((f) => f.id === fislerFld.id || f.id === marketFld.id)).toBe(false);

    // Undo restores in reverse order (last merged first -> parent folder before child folder).
    const emittedUndoIds = (await Promise.all(delSpy.mock.results.map((r) => r.value))).map((v) => v.undoId);
    fireEvent.click(undoBtn);
    await waitFor(() => expect(undoSpy).toHaveBeenCalledTimes(4));
    expect(undoSpy.mock.calls.map(([id]) => id)).toEqual([...emittedUndoIds].reverse());

    await within(cleanupSection).findByRole('button', { name: 'Merge 4 selected' });
    const sidebarAfterUndo = await client.getSidebar();
    expect(sidebarAfterUndo.categories.some((c) => c.id === fisCat.id)).toBe(true);
    expect(sidebarAfterUndo.folders.some((f) => f.id === marketFld.id)).toBe(true);
  });

  it('passes undoId to showToast on single-entity merge and preserves partial undoIds on mid-batch error', async () => {
    const client = createMockClient();
    const fisCat = await client.saveCategory({ name: 'Fiş' });
    const faturaTag = await client.saveTag({ name: 'Fatura' });
    await client.saveTag({ name: 'Invoice' });

    // First test: single-group merge passes undoId to showToast.
    const realDel = client.deleteEntity.bind(client);
    setup('ai', client);
    const cleanupSection = await screen.findByRole('region', { name: 'Duplicates across languages' });
    const boxes = await within(cleanupSection).findAllByRole<HTMLInputElement>('checkbox');
    fireEvent.click(boxes[1]); // uncheck second group so only 1 entity merges
    fireEvent.click(within(cleanupSection).getByRole('button', { name: 'Merge 1 selected' }));

    await waitFor(() => expect(useApp.getState().toast?.undoId).toBeTruthy());
    await within(cleanupSection).findByRole('button', { name: 'Undo merge' });
    // Undo via button so both groups exist again, then re-check the second group for partial-failure test.
    fireEvent.click(within(cleanupSection).getByRole('button', { name: 'Undo merge' }));
    await waitFor(async () => expect((await client.getSidebar()).categories.some((c) => c.id === fisCat.id)).toBe(true));
    const boxesAfterUndo = await within(cleanupSection).findAllByRole<HTMLInputElement>('checkbox');
    expect(boxesAfterUndo).toHaveLength(2);
    fireEvent.click(boxesAfterUndo[1]);
    await within(cleanupSection).findByRole('button', { name: 'Merge 2 selected' });

    // Second test: fail on the 2nd deleteEntity call and verify first merge remains undoable.
    let calls = 0;
    client.deleteEntity = async (req) => {
      calls++;
      if (calls === 2) throw { class: 'conflict', message: 'a subfolder collision occurred' };
      return realDel(req);
    };
    const undoSpy = vi.spyOn(client, 'undo');

    fireEvent.click(within(cleanupSection).getByRole('button', { name: 'Merge 2 selected' }));
    const alert = await within(cleanupSection).findByRole('alert');
    expect(alert.textContent).toBe('A subfolder collision occurred');
    expect(within(cleanupSection).getByText(/Merged 1 duplicate before an error occurred/)).toBeTruthy();

    // First entity (Fiş category) was merged, second (Fatura tag) stayed.
    const midSidebar = await client.getSidebar();
    expect(midSidebar.categories.some((c) => c.id === fisCat.id)).toBe(false);
    expect(midSidebar.tags.some((t) => t.id === faturaTag.id)).toBe(true);

    // Undo restores the partial merge cleanly.
    fireEvent.click(within(cleanupSection).getByRole('button', { name: 'Undo merge' }));
    await waitFor(() => expect(undoSpy).toHaveBeenCalledTimes(1));
    await waitFor(async () => expect((await client.getSidebar()).categories.some((c) => c.id === fisCat.id)).toBe(true));
  });

  it('translates existing folders, categories & tags in 1 click (renaming & merging) with full reverse Undo', async () => {
    const client = createMockClient();
    const fisCat = await client.saveCategory({ name: 'Fiş', color: '#C67D24' });
    const sidebarBefore = await client.getSidebar();
    const rcptCat = sidebarBefore.categories.find((c) => c.name === 'Receipt')!;
    const invCat = sidebarBefore.categories.find((c) => c.name === 'Invoice')!;
    const homeFld = sidebarBefore.folders.find((f) => f.name === 'Home')!;

    const delSpy = vi.spyOn(client, 'deleteEntity');
    const undoSpy = vi.spyOn(client, 'undo');
    setup('ai', client);

    // Default English catalog has no English-to-English translations (Fiş is Turkish, Wait -> in EN mode Fiş translates Fiş -> Receipt!).
    // Switch Organization language to Turkish.
    fireEvent.change(await screen.findByLabelText(/Folders, categories and tags/), { target: { value: 'tr' } });
    await waitFor(async () => expect((await client.getSettings()).ai.taxonomyLanguage).toBe('tr'));

    const translateRegion = await screen.findByRole('region', { name: 'Translate existing catalog' });
    expect(within(translateRegion).getByText('Translate existing folders, categories & tags')).toBeTruthy();
    expect(within(translateRegion).getByText('→ Fatura')).toBeTruthy();
    expect(within(translateRegion).getByText('→ Ev')).toBeTruthy();
    expect(within(translateRegion).getByText(/→ Merge into Fiş/)).toBeTruthy();

    const boxes = within(translateRegion).getAllByRole<HTMLInputElement>('checkbox');
    expect(boxes.length).toBeGreaterThan(5);
    const translateBtn = within(translateRegion).getByRole('button', { name: new RegExp(`Translate ${boxes.length} items to Türkçe`) });
    fireEvent.click(translateBtn);

    const undoBtn = await within(translateRegion).findByRole('button', { name: 'Undo' });
    expect(within(translateRegion).getByText(new RegExp(`Translated ${boxes.length} items to Türkçe\\.`))).toBeTruthy();
    expect(delSpy).toHaveBeenCalledWith(expect.objectContaining({ kind: 'category', id: rcptCat.id, replaceWith: fisCat.id }));

    const sidebarAfter = await client.getSidebar();
    expect(sidebarAfter.categories.find((c) => c.id === invCat.id)).toMatchObject({ name: 'Fatura', color: invCat.color });
    expect(sidebarAfter.folders.find((f) => f.id === homeFld.id)).toMatchObject({ name: 'Ev' });
    expect(sidebarAfter.categories.some((c) => c.id === rcptCat.id)).toBe(false);

    // Undo restores both in-place renames (preserving color/id) and merged entities.
    fireEvent.click(undoBtn);
    await waitFor(() => expect(undoSpy).toHaveBeenCalledTimes(1));
    await waitFor(async () => {
      const restored = await client.getSidebar();
      expect(restored.categories.find((c) => c.id === invCat.id)).toMatchObject({ name: 'Invoice', color: invCat.color });
      expect(restored.folders.find((f) => f.id === homeFld.id)).toMatchObject({ name: 'Home' });
      expect(restored.categories.some((c) => c.id === rcptCat.id)).toBe(true);
    });
  });
});
