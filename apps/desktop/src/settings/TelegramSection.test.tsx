import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useApp } from '../app/state';
import { ClientProvider, createMockClient, emptyFilters, type DocumentClient, type FolioEvent, type ParsedReceipt, type TelegramStatus } from '../client';
import { SettingsHost } from './SettingsHost';
import { TelegramSourceLine } from './TelegramSection';

const initial = useApp.getState();
const TOKEN = '123456789:ABCdefGHIjklMNOpqrsTUVwxyz012345';

afterEach(() => {
  cleanup();
  useApp.setState(initial, true);
  vi.restoreAllMocks();
});

function setup(client: DocumentClient = createMockClient()) {
  act(() => useApp.setState({ settings: 'telegram' }));
  render(
    <ClientProvider client={client}>
      <SettingsHost />
    </ClientProvider>,
  );
  return client;
}

const button = (name: RegExp | string) => screen.getByRole<HTMLButtonElement>('button', { name });
const field = (name: RegExp) => screen.getByLabelText<HTMLInputElement>(name);

describe('Telegram settings', () => {
  it('starts off, validates token, enters pairing and clears token from input', async () => {
    const client = createMockClient();
    const connect = vi.spyOn(client, 'connectTelegram');
    setup(client);

    expect(await screen.findByText('Off')).toBeTruthy();
    expect(screen.getByText(/No bot connected\./)).toBeTruthy();
    const go = button('Connect bot…');
    expect(go.disabled).toBe(true);

    fireEvent.change(field(/Bot token/), { target: { value: 'bad-token' } });
    expect(go.disabled).toBe(true);
    expect(field(/Bot token/).getAttribute('aria-invalid')).toBe('true');

    fireEvent.change(field(/Bot token/), { target: { value: TOKEN } });
    expect(go.disabled).toBe(false);
    fireEvent.click(go);
    fireEvent.click(within(await screen.findByRole('dialog', { name: 'Connect Telegram bot?' })).getByRole('button', { name: 'Connect bot' }));

    expect(await screen.findByText('Waiting to pair: @my_folio_bot')).toBeTruthy();
    expect(connect).toHaveBeenCalledWith({ botToken: TOKEN });
    expect(screen.getByText('/start F7K2-9P4M')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Open in Telegram' }).getAttribute('href')).toBe('https://t.me/my_folio_bot?start=F7K2-9P4M');
    expect(screen.queryByDisplayValue(TOKEN)).toBeNull();
  });

  it('pairs and imports on check now, and disconnects cleanly', async () => {
    const client = createMockClient();
    await client.connectTelegram({ botToken: TOKEN });
    setup(client);

    expect(await screen.findByText('Waiting to pair: @my_folio_bot')).toBeTruthy();
    fireEvent.click(button('Check now'));
    expect(await screen.findByText('Connected: @my_folio_bot (@selman)')).toBeTruthy();

    fireEvent.click(button('Check now'));
    expect(await screen.findByText(/1 imported \(1 receipts\) · 0 already in library · 0 could not be imported/)).toBeTruthy();
    const inbox = await client.listDocuments({ scope: { kind: 'inbox' }, filters: emptyFilters(), sort: 'recentlyAdded', limit: 5 });
    const doc = inbox.items[0];
    expect(await client.getTelegramSource(doc.id)).toMatchObject({ sender: '@selman', isReceipt: true });

    fireEvent.click(button('Disconnect'));
    expect(await screen.findByText('Off')).toBeTruthy();
    expect(screen.getByText(/Imported documents stay/)).toBeTruthy();
  });

  it('shows needsReconnect and saves processing options through setTelegramOptions', async () => {
    const client = createMockClient();
    const stale: TelegramStatus = {
      state: 'needsReconnect',
      botUsername: 'my_folio_bot',
      pairCode: null,
      pairedUser: '@selman',
      lastCheckAt: 1,
      lastError: 'Telegram no longer accepts this bot token',
      imported: 3,
      receipts: 2,
      duplicates: 0,
      failed: 0,
      options: { receiptMode: 'auto', replyConfirmations: true, translateReceiptsTo: '' },
    };
    client.getTelegramStatus = async () => stale;
    const set = vi.spyOn(client, 'setTelegramOptions');
    setup(client);

    expect(await screen.findByText('Needs reconnecting: @my_folio_bot')).toBeTruthy();
    expect(button('Reconnect bot…').disabled).toBe(true);

    fireEvent.change(screen.getByLabelText(/Structured receipt parsing/), { target: { value: 'always' } });
    fireEvent.change(screen.getByLabelText(/Translate receipt items/), { target: { value: 'en' } });
    fireEvent.click(screen.getByRole('checkbox', { name: /Send confirmation replies/ }));
    fireEvent.click(button('Save options'));

    await waitFor(() => expect(set).toHaveBeenCalledWith({ receiptMode: 'always', replyConfirmations: false, translateReceiptsTo: 'en' }));
    expect(await screen.findByText('Saved')).toBeTruthy();
  });

  it('renders Telegram provenance as plain text without executing HTML', async () => {
    const client = createMockClient();
    client.getTelegramSource = async () => ({
      sender: '@selman',
      caption: '<img src=x onerror=alert(1)> market',
      receivedAt: 1,
      isReceipt: true,
    });
    render(
      <ClientProvider client={client}>
        <TelegramSourceLine documentId="d_x" />
      </ClientProvider>,
    );
    expect(await screen.findByText('From Telegram: @selman · Receipt · <img src=x onerror=alert(1)> market')).toBeTruthy();
    expect(document.querySelector('img')).toBeNull();
  });

  it('auto-renders pending and live receiptNeedsRender events via ClientProvider', async () => {
    const client = createMockClient();
    const receipt: ParsedReceipt = {
      title: '2026-12-12 Migros Fişi',
      merchant: 'Migros',
      date: '2026-12-12',
      time: '16:42',
      currency: '₺',
      items: [{ name: 'Süt 1L', price: '45.90' }],
      total: '45.90',
      rawText: '',
      parser: 'cli:claude',
      sourceLanguage: 'tr',
    };
    let listener: ((e: FolioEvent) => void) | null = null;
    client.subscribe = (fn) => {
      listener = fn;
      return () => {
        listener = null;
      };
    };
    client.listPendingReceiptRenders = async () => [{ documentId: 'd_pending', receipt }];
    const finalize = vi.spyOn(client, 'finalizeReceiptRender');

    render(
      <ClientProvider client={client}>
        <div />
      </ClientProvider>,
    );

    await waitFor(() => expect(finalize).toHaveBeenCalledWith(expect.objectContaining({ documentId: 'd_pending' })));
    act(() => listener?.({ type: 'receiptNeedsRender', documentId: 'd_live', receipt }));
    await waitFor(() => expect(finalize).toHaveBeenCalledWith(expect.objectContaining({ documentId: 'd_live' })));
  });
});
