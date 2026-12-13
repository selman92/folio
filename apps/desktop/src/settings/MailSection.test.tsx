import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useApp } from '../app/state';
import { ClientProvider, createMockClient, emptyFilters, type DocumentClient, type MailStatus } from '../client';
import { SettingsHost } from './SettingsHost';
import { MailSourceLine } from './MailSection';

const initial = useApp.getState();
const CLIENT_ID = '123-abc.apps.googleusercontent.com';

afterEach(() => {
  cleanup();
  useApp.setState(initial, true);
  vi.restoreAllMocks();
});

function setup(client: DocumentClient = createMockClient()) {
  act(() => useApp.setState({ settings: 'mail' }));
  render(
    <ClientProvider client={client}>
      <SettingsHost />
    </ClientProvider>,
  );
  return client;
}

const button = (name: RegExp | string) => screen.getByRole<HTMLButtonElement>('button', { name });
const field = (name: RegExp) => screen.getByLabelText<HTMLInputElement>(name);

describe('Mail settings', () => {
  it('starts off, connects only through connectMail and clears the secret', async () => {
    const client = createMockClient();
    const update = vi.spyOn(client, 'updateSettings');
    const connect = vi.spyOn(client, 'connectMail');
    setup(client);

    expect(await screen.findByText('Off')).toBeTruthy();
    expect(screen.getByText(/does not contact Google/)).toBeTruthy();
    const go = button('Connect Gmail…');
    expect(go.disabled).toBe(true);
    fireEvent.change(field(/Client ID/), { target: { value: 'not-a-google-id' } });
    expect(go.disabled).toBe(true);
    expect(field(/Client ID/).getAttribute('aria-invalid')).toBe('true');

    fireEvent.change(field(/Client ID/), { target: { value: CLIENT_ID } });
    fireEvent.change(field(/Client secret/), { target: { value: 'GOCSPX-shh' } });
    fireEvent.change(screen.getByLabelText(/Mail already in the mailbox/), { target: { value: '30' } });
    fireEvent.click(go);

    expect(await screen.findByText('Connected: you@example.com')).toBeTruthy();
    expect(connect).toHaveBeenCalledWith({ clientId: CLIENT_ID, clientSecret: 'GOCSPX-shh', backfillDays: 30 });
    expect(update).not.toHaveBeenCalled();
    expect(screen.queryByDisplayValue('GOCSPX-shh')).toBeNull();
    expect(screen.queryByLabelText(/Client secret/)).toBeNull();
  });

  it('check now imports a document and shows the counts; disconnect turns it off', async () => {
    const client = createMockClient();
    await client.connectMail({ clientId: CLIENT_ID, clientSecret: '', backfillDays: 0 });
    setup(client);
    expect(await screen.findByText(/0 imported/)).toBeTruthy();

    fireEvent.click(button('Check now'));
    expect(await screen.findByText(/1 imported · 0 already in library · 0 could not be imported/)).toBeTruthy();
    const inbox = await client.listDocuments({ scope: { kind: 'inbox' }, filters: emptyFilters(), sort: 'recentlyAdded', limit: 5 });
    const doc = inbox.items[0];
    expect(await client.getMailSource(doc.id)).toMatchObject({ subject: 'Your document 1' });

    fireEvent.click(button('Disconnect'));
    expect(await screen.findByText('Off')).toBeTruthy();
    expect(screen.getByText(/Imported documents stay/)).toBeTruthy();
    expect((await client.getDocument(doc.id)).id).toBe(doc.id);
  });

  it('a declined or failed connection says why and stays off', async () => {
    const client = createMockClient();
    client.connectMail = async () => { throw { class: 'conflict', message: 'connecting Gmail was cancelled' }; };
    setup(client);
    fireEvent.change(await screen.findByLabelText(/Client ID/), { target: { value: CLIENT_ID } });
    fireEvent.click(button('Connect Gmail…'));
    expect(await screen.findByText('Connecting Gmail was cancelled')).toBeTruthy();
    expect(screen.getByText('Off')).toBeTruthy();
  });

  it('shows needs-reconnecting with the stored client and the last error', async () => {
    const client = createMockClient();
    const stale: MailStatus = {
      state: 'needsReconnect', address: 'you@example.com', clientId: CLIENT_ID, lastCheckAt: 1, lastError: 'Google no longer accepts this Gmail connection (revoked or expired)',
      imported: 4, duplicates: 1, failed: 0, options: { includeImages: false, senders: [], label: '' },
    };
    client.getMailStatus = async () => stale;
    setup(client);
    expect(await screen.findByText('Needs reconnecting: you@example.com')).toBeTruthy();
    expect(field(/Client ID/).value).toBe(CLIENT_ID);
    expect(button('Reconnect Gmail…').disabled).toBe(false);
    expect(button('Disconnect')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Check now' })).toBeNull();
  });

  it('saves filters through setMailOptions and shows refusals in place', async () => {
    const client = createMockClient();
    const set = vi.spyOn(client, 'setMailOptions');
    setup(client);
    await screen.findByText('Off');
    fireEvent.click(screen.getByRole('checkbox', { name: /Also import photos/ }));
    fireEvent.change(field(/Only from these senders/), { target: { value: '@Bank.example\nnot an address' } });
    fireEvent.click(button('Save filters'));
    expect(await screen.findByText(/is not an address or domain/)).toBeTruthy();

    fireEvent.change(field(/Only from these senders/), { target: { value: '@Bank.example\nbills@power.example' } });
    fireEvent.change(field(/Gmail label/), { target: { value: ' Paperwork ' } });
    fireEvent.click(button('Save filters'));
    await waitFor(() => expect(field(/Only from these senders/).value).toBe('bank.example\nbills@power.example'));
    expect(set).toHaveBeenLastCalledWith({ includeImages: true, senders: ['@Bank.example', 'bills@power.example'], label: 'Paperwork' });
    expect((await client.getMailStatus()).options).toEqual({ includeImages: true, senders: ['bank.example', 'bills@power.example'], label: 'Paperwork' });
  });

  it('shows where a mailed document came from as plain text', async () => {
    const client = createMockClient();
    client.getMailSource = async () => ({ sender: '<img src=x onerror=alert(1)>', subject: 'Invoice', receivedAt: 1, messageId: 'm1' });
    render(
      <ClientProvider client={client}>
        <MailSourceLine documentId="d_x" />
      </ClientProvider>,
    );
    expect(await screen.findByText('From mail: <img src=x onerror=alert(1)> · Invoice')).toBeTruthy();
    expect(document.querySelector('img')).toBeNull();
  });
});
