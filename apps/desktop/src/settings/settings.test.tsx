import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useApp, type SettingsSection } from '../app/state';
import { ClientProvider, createMockClient, type DocumentClient, type Settings } from '../client';
import { SettingsHost } from './SettingsHost';
import { secureAi } from './shared';

const initial = useApp.getState();

afterEach(() => {
  cleanup();
  useApp.setState(initial, true);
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

/** A client whose stored settings already have Claude Code turned on. */
async function cliOnClient(command = '') {
  const client = createMockClient();
  const s = await client.getSettings();
  await client.updateSettings({ ...s, ai: { ...s.ai, provider: 'cli', cliPreset: command ? 'custom' : 'claude', cliCommand: command, disclosureAcceptedAt: 1 } });
  return client;
}

describe('AI opt-in', () => {
  it('never enables the CLI provider without the disclosure confirmation', async () => {
    const client = createMockClient();
    client.previewSuggestionPayload = async () => ({ provider: 'off', text: 'Page 1: <img src=x onerror=alert(1)> deposit', candidateCount: 3 });
    const update = vi.spyOn(client, 'updateSettings');
    setup('ai', client);

    fireEvent.click(await screen.findByRole('radio', { name: /Installed CLI agent/ }));
    await screen.findByText(/Found at C:\\Tools\\claude.exe/);
    expect(screen.getByText(/usually sends what it reads to its provider’s cloud service/)).toBeTruthy();
    const enable = button('Turn on and send text to Claude Code');
    expect(enable.disabled).toBe(true);
    expect(update).not.toHaveBeenCalled();
    expect(screen.getByText('Now: Off')).toBeTruthy();

    // The payload preview is plain text, never markup.
    const select = screen.getByRole('combobox', { name: /See exactly what would be sent/ });
    fireEvent.change(select, { target: { value: 'd_lease' } });
    const payload = await screen.findByLabelText('Text that would be sent');
    expect(payload.textContent).toBe('Page 1: <img src=x onerror=alert(1)> deposit');
    expect(document.querySelector('img')).toBeNull();

    await waitFor(() => expect(enable.disabled).toBe(false));
    fireEvent.click(enable);
    await waitFor(() => expect(update).toHaveBeenCalledTimes(1));
    const sent = update.mock.calls[0][0].ai;
    expect(sent).toMatchObject({ provider: 'cli', cliPreset: 'claude' });
    expect(sent.disclosureAcceptedAt).toEqual(expect.any(Number));
    expect(await screen.findByText('Now: Sends text to Claude Code')).toBeTruthy();
  });

  it('blocks an agent that was not found and a custom preset without a command', async () => {
    setup('ai');
    fireEvent.click(await screen.findByRole('radio', { name: /Installed CLI agent/ }));
    fireEvent.click(await screen.findByRole('radio', { name: /^Codex/ }));
    fireEvent.change(screen.getByRole('combobox', { name: /See exactly/ }), { target: { value: 'd_lease' } });
    await screen.findByLabelText('Text that would be sent');
    expect(button('Turn on and send text to Codex').disabled).toBe(true);
    expect(screen.getByText(/Codex was not found/)).toBeTruthy();

    fireEvent.click(radio(/^Custom command/));
    expect(button(/Turn on and send text to a custom command/).disabled).toBe(true);
    fireEvent.change(screen.getByRole('textbox', { name: 'Command' }), { target: { value: 'my-agent --json' } });
    expect(button('Turn on and send text to my-agent').disabled).toBe(false);
  });

  it('turning the provider off clears the acceptance', async () => {
    const client = await cliOnClient();
    setup('ai', client);
    expect(await screen.findByText('Now: Sends text to Claude Code')).toBeTruthy();
    fireEvent.click(radio(/^Off/));
    await waitFor(async () => expect((await client.getSettings()).ai).toMatchObject({ provider: 'off', disclosureAcceptedAt: null }));
    expect(await screen.findByText('Now: Off')).toBeTruthy();
  });

  it('changing the command or the agent clears the acceptance', async () => {
    const client = await cliOnClient('old-agent');
    setup('ai', client);
    const field = await screen.findByRole('textbox', { name: 'Command' });
    fireEvent.change(field, { target: { value: 'new-agent --json' } });
    fireEvent.blur(field);
    await waitFor(async () =>
      expect((await client.getSettings()).ai).toMatchObject({ provider: 'off', cliCommand: 'new-agent --json', disclosureAcceptedAt: null }));
    // The disclosure is shown again for the new command.
    expect(await screen.findByText(/Suggestions are off until you review what is sent to new-agent/)).toBeTruthy();
    expect(button('Turn on and send text to new-agent').disabled).toBe(true);

    const other = await cliOnClient();
    cleanup();
    setup('ai', other);
    fireEvent.click(await screen.findByRole('radio', { name: /^Codex/ }));
    await waitFor(async () => expect((await other.getSettings()).ai).toMatchObject({ provider: 'off', cliPreset: 'codex', disclosureAcceptedAt: null }));
  });

  it('secureAi keeps the CLI on only with an acceptance for the current target', () => {
    const base: Settings = {
      ai: { provider: 'cli', cliPreset: 'claude', cliCommand: '', disclosureAcceptedAt: 5, excludedCategoryIds: [], excludedFolderIds: [] },
      hideThumbnails: false,
      ocrLanguages: ['eng'],
    };
    const ai = (patch: Partial<Settings['ai']>) => ({ ...base, ai: { ...base.ai, ...patch } });
    expect(secureAi(base, ai({ disclosureAcceptedAt: null })).ai.provider).toBe('off');
    expect(secureAi(base, ai({ cliPreset: 'codex' })).ai).toMatchObject({ provider: 'off', disclosureAcceptedAt: null });
    expect(secureAi(base, ai({ provider: 'rules' })).ai).toMatchObject({ provider: 'rules', disclosureAcceptedAt: null });
    expect(secureAi(base, ai({ excludedFolderIds: ['f_home'] })).ai).toMatchObject({ provider: 'cli', disclosureAcceptedAt: 5 });
    expect(secureAi(base, ai({ cliPreset: 'codex', disclosureAcceptedAt: 9 })).ai).toMatchObject({ provider: 'cli', disclosureAcceptedAt: 9 });
  });

  it('saves keep-local exclusions', async () => {
    const client = setup('ai');
    fireEvent.click(await screen.findByRole('button', { name: 'Add category' }));
    fireEvent.click(await screen.findByRole('option', { name: /Statement/ }));
    await waitFor(async () => expect((await client.getSettings()).ai.excludedCategoryIds).toEqual(['c_statement']));
    fireEvent.click(screen.getByRole('option', { name: /Invoice/ }));
    await waitFor(async () => expect((await client.getSettings()).ai.excludedCategoryIds).toEqual(['c_statement', 'c_invoice']));
    fireEvent.keyDown(screen.getByRole('combobox', { name: /Filter Categories kept local/ }), { key: 'Escape' });

    fireEvent.click(screen.getByRole('button', { name: 'Add folder' }));
    fireEvent.click(await screen.findByRole('option', { name: /Finance/ }));
    await waitFor(async () => expect((await client.getSettings()).ai.excludedFolderIds).toEqual(['f_finance']));
    fireEvent.keyDown(screen.getByRole('combobox', { name: /Filter Folders kept local/ }), { key: 'Escape' });

    fireEvent.click(screen.getByRole('button', { name: 'Stop keeping Statement local' }));
    await waitFor(async () => expect((await client.getSettings()).ai.excludedCategoryIds).toEqual(['c_invoice']));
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
  });

  it('exports every document with the chosen options', async () => {
    const client = createMockClient();
    const exp = vi.spyOn(client, 'exportDocuments');
    setup('backup', client);
    fireEvent.click(await screen.findByRole('button', { name: /Export everything/ }));
    fireEvent.click(button('Choose destination'));
    await screen.findByText('D:\\Folio backups');
    fireEvent.click(screen.getByRole('checkbox', { name: /Name files by their title/ }));
    fireEvent.click(radio(/Keep both/));
    fireEvent.click(button('Export'));
    expect(await screen.findByText(/Exported 10 files/)).toBeTruthy();
    expect(exp).toHaveBeenCalledWith({ documentIds: null, destinationDir: 'D:\\Folio backups', useTitles: false, includeManifest: true, onConflict: 'rename' });
  });
});

describe('General and import', () => {
  it('saves hide thumbnails and shares the stored settings', async () => {
    const client = setup('general');
    const box = await screen.findByRole<HTMLInputElement>('checkbox', { name: /Hide thumbnails when presenting/ });
    await waitFor(() => expect(box.disabled).toBe(false));
    fireEvent.click(box);
    expect(await screen.findByText('Thumbnails hidden')).toBeTruthy();
    expect((await client.getSettings()).hideThumbnails).toBe(true);
    expect(box.checked).toBe(true);
  });

  it('uses the same theme preference as the topbar', async () => {
    setup('general');
    fireEvent.click(radio(/Slate/));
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
    expect(useApp.getState().settings).toBe('backup');
  });
});
