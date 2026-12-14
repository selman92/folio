import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useApp } from '../app/state';
import { ClientProvider, createMockClient, emptyFilters, type DocumentClient, type MailStatus, type PastMailResult } from '../client';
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
  it('starts off, connects with an address and app password through connectMail and clears the password', async () => {
    const client = createMockClient();
    const update = vi.spyOn(client, 'updateSettings');
    const connect = vi.spyOn(client, 'connectMail');
    const past = vi.spyOn(client, 'importPastMail');
    setup(client);

    expect(await screen.findByText('Off')).toBeTruthy();
    expect(screen.getByText(/No mailbox connected\./)).toBeTruthy();
    // The help line names the page and the 2-Step Verification requirement.
    expect(screen.getByText('myaccount.google.com/apppasswords')).toBeTruthy();
    expect(screen.getByText(/requires 2-Step Verification/)).toBeTruthy();
    expect(field(/App password/).type).toBe('password');
    const go = button('Connect');
    expect(go.disabled).toBe(true);
    fireEvent.change(field(/Email address/), { target: { value: 'not an address' } });
    fireEvent.change(field(/App password/), { target: { value: 'abcd efgh ijkl mnop' } });
    expect(go.disabled).toBe(true);
    expect(field(/Email address/).getAttribute('aria-invalid')).toBe('true');

    fireEvent.change(field(/Email address/), { target: { value: ' you@gmail.com ' } });
    // A provider Folio knows: no server to enter.
    expect(screen.queryByLabelText(/Mail server/)).toBeNull();
    // Past mail at connect time: off by default (no cap to set), then the last 30 days, at most 2.
    expect(screen.queryByLabelText(/At most this many documents/)).toBeNull();
    fireEvent.change(screen.getByLabelText(/Mail already in the mailbox/), { target: { value: '30' } });
    fireEvent.change(field(/At most this many documents/), { target: { value: '2' } });
    fireEvent.click(go);
    fireEvent.click(within(await screen.findByRole('dialog', { name: 'Connect mailbox?' })).getByRole('button', { name: 'Connect' }));

    expect(await screen.findByText('Connected: you@gmail.com (imap.gmail.com)')).toBeTruthy();
    expect(connect).toHaveBeenCalledWith({
      method: 'password', address: 'you@gmail.com', password: 'abcd efgh ijkl mnop', server: '', clientId: '', clientSecret: '', backfillDays: 0,
    });
    expect(await screen.findByText(/2 imported · 0 already in your library · 0 could not be imported\. Stopped at your limit of 2/, {}, { timeout: 4000 })).toBeTruthy();
    expect(past).toHaveBeenCalledTimes(1);
    expect(past).toHaveBeenCalledWith({ days: 30, cap: 2 });
    expect(update).not.toHaveBeenCalled();
    expect(screen.queryByDisplayValue('abcd efgh ijkl mnop')).toBeNull();
    expect(screen.queryByLabelText(/App password/)).toBeNull();
  });

  it('asks for the mail server of other providers and says Outlook cannot connect this way', async () => {
    const client = createMockClient();
    const connect = vi.spyOn(client, 'connectMail');
    setup(client);
    fireEvent.change(await screen.findByLabelText(/Email address/), { target: { value: 'me@example.org' } });
    fireEvent.change(field(/App password/), { target: { value: 'secret-1' } });
    const go = button('Connect');
    expect(go.disabled).toBe(true);
    fireEvent.change(field(/Mail server/), { target: { value: 'imap.example.org:993' } });
    expect(field(/Mail server/).getAttribute('aria-invalid')).toBe('true');
    expect(go.disabled).toBe(true);
    fireEvent.change(field(/Mail server/), { target: { value: 'imap.example.org' } });
    expect(go.disabled).toBe(false);

    fireEvent.change(field(/Email address/), { target: { value: 'me@hotmail.com' } });
    expect(screen.getByText(/Outlook.com and Hotmail no longer let apps sign in with a password/)).toBeTruthy();
    expect(screen.queryByLabelText(/Mail server/)).toBeNull();
    expect(go.disabled).toBe(true);

    fireEvent.change(field(/Email address/), { target: { value: 'me@example.org' } });
    fireEvent.change(field(/Mail server/), { target: { value: 'imap.example.org' } });
    fireEvent.click(go);
    fireEvent.click(within(await screen.findByRole('dialog', { name: 'Connect mailbox?' })).getByRole('button', { name: 'Connect' }));
    expect(await screen.findByText('Connected: me@example.org (imap.example.org)')).toBeTruthy();
    expect(connect).toHaveBeenCalledWith(expect.objectContaining({ method: 'password', server: 'imap.example.org' }));
  });

  it('a failed connection says why, stays off and clears the password too', async () => {
    const client = createMockClient();
    client.connectMail = async () => { throw { class: 'invalid', message: 'the mail server did not accept this address and app password' }; };
    setup(client);
    fireEvent.change(await screen.findByLabelText(/Email address/), { target: { value: 'you@gmail.com' } });
    fireEvent.change(field(/App password/), { target: { value: 'wrong one' } });
    fireEvent.click(button('Connect'));
    fireEvent.click(within(await screen.findByRole('dialog', { name: 'Connect mailbox?' })).getByRole('button', { name: 'Connect' }));
    expect(await screen.findByText('The mail server did not accept this address and app password')).toBeTruthy();
    expect(screen.getByText('Off')).toBeTruthy();
    expect(field(/App password/).value).toBe('');
    expect(field(/Email address/).value).toBe('you@gmail.com');
  });

  it('check now imports a document and shows the counts; disconnect turns it off', async () => {
    const client = createMockClient();
    await client.connectMail({ method: 'password', address: 'you@gmail.com', password: 'x', server: '', clientId: '', clientSecret: '', backfillDays: 0 });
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

  it('keeps the Google sign-in route under Advanced, collapsed', async () => {
    const client = createMockClient();
    const connect = vi.spyOn(client, 'connectMail');
    setup(client);
    const summary = await screen.findByText('Advanced: Google OAuth (read-only)');
    const details = summary.closest('details')!;
    expect(details.open).toBe(false);
    fireEvent.click(summary);
    expect(details.open).toBe(true);
    expect(details.textContent).toContain('Gmail API');

    const go = button('Connect Gmail…');
    expect(go.disabled).toBe(true);
    fireEvent.change(field(/Client ID/), { target: { value: 'not-a-google-id' } });
    expect(go.disabled).toBe(true);
    expect(field(/Client ID/).getAttribute('aria-invalid')).toBe('true');
    fireEvent.change(field(/Client ID/), { target: { value: CLIENT_ID } });
    fireEvent.change(field(/Client secret/), { target: { value: 'GOCSPX-shh' } });
    fireEvent.change(screen.getByLabelText(/Mail already in the mailbox/), { target: { value: '7' } });
    const past = vi.spyOn(client, 'importPastMail');
    fireEvent.click(go);
    fireEvent.click(within(await screen.findByRole('dialog', { name: 'Connect Gmail?' })).getByRole('button', { name: 'Continue in browser' }));

    expect(await screen.findByText('Connected: you@example.com')).toBeTruthy();
    expect(connect).toHaveBeenCalledWith({ method: 'google', clientId: CLIENT_ID, clientSecret: 'GOCSPX-shh', backfillDays: 0, address: '', password: '', server: '' });
    await waitFor(() => expect(past).toHaveBeenCalledWith({ days: 7, cap: 100 }));
    expect(screen.queryByDisplayValue('GOCSPX-shh')).toBeNull();
    expect(screen.queryByLabelText(/Client secret/)).toBeNull();
  });

  it('a declined Google connection says why and stays off', async () => {
    const client = createMockClient();
    client.connectMail = async () => { throw { class: 'conflict', message: 'connecting Gmail was cancelled' }; };
    setup(client);
    fireEvent.change(await screen.findByLabelText(/Client ID/), { target: { value: CLIENT_ID } });
    fireEvent.click(button('Connect Gmail…'));
    fireEvent.click(within(await screen.findByRole('dialog', { name: 'Connect Gmail?' })).getByRole('button', { name: 'Continue in browser' }));
    expect(await screen.findByText('Connecting Gmail was cancelled')).toBeTruthy();
    expect(screen.getByText('Off')).toBeTruthy();
  });

  it('shows needs-reconnecting for an app password with the server and why', async () => {
    const client = createMockClient();
    const stale: MailStatus = {
      state: 'needsReconnect', address: 'you@gmail.com', clientId: null, lastCheckAt: 1,
      lastError: 'the mail server did not accept this address and app password', imported: 4, duplicates: 1, failed: 0,
      options: { includeImages: false, senders: [], label: '' }, method: 'password', server: 'imap.gmail.com',
    };
    client.getMailStatus = async () => stale;
    setup(client);
    expect(await screen.findByText('Needs reconnecting: you@gmail.com (imap.gmail.com)')).toBeTruthy();
    expect(screen.getByText(/The mail server did not accept this address and app password\. Folio has stopped checking/)).toBeTruthy();
    expect(field(/Email address/).value).toBe('you@gmail.com');
    expect(button('Reconnect').disabled).toBe(true);
    fireEvent.change(field(/App password/), { target: { value: 'new pass' } });
    expect(button('Reconnect').disabled).toBe(false);
    expect(button('Disconnect')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Check now' })).toBeNull();
    expect(screen.getByText('Advanced: Google OAuth (read-only)').closest('details')!.open).toBe(false);
  });

  it('shows needs-reconnecting for Google with the stored client, Advanced open', async () => {
    const client = createMockClient();
    const stale: MailStatus = {
      state: 'needsReconnect', address: 'you@example.com', clientId: CLIENT_ID, lastCheckAt: 1, lastError: 'Google no longer accepts this Gmail connection (revoked or expired)',
      imported: 4, duplicates: 1, failed: 0, options: { includeImages: false, senders: [], label: '' }, method: 'google', server: null,
    };
    client.getMailStatus = async () => stale;
    setup(client);
    expect(await screen.findByText('Needs reconnecting: you@example.com')).toBeTruthy();
    expect(screen.getByText('Advanced: Google OAuth (read-only)').closest('details')!.open).toBe(true);
    expect(field(/Client ID/).value).toBe(CLIENT_ID);
    expect(button('Reconnect Gmail…').disabled).toBe(false);
  });

  it('imports from past mail when connected: busy while running, then what happened', async () => {
    const client = createMockClient();
    await client.connectMail({ method: 'password', address: 'you@gmail.com', password: 'x', server: '', clientId: '', clientSecret: '', backfillDays: 0 });
    const past = vi.spyOn(client, 'importPastMail');
    setup(client);
    expect(await screen.findByRole('heading', { name: 'Import from past mail' })).toBeTruthy();
    fireEvent.change(screen.getByLabelText(/How far back/), { target: { value: 'all' } });
    fireEvent.change(field(/At most this many documents/), { target: { value: '3' } });
    const go = button('Import from past mail');
    fireEvent.click(go);
    // Busy: says so, and a second click does nothing (nor does Check now).
    const busy = button('Importing…');
    expect(busy.disabled).toBe(true);
    expect(busy.getAttribute('aria-busy')).toBe('true');
    expect(button('Check now').disabled).toBe(true);
    expect(screen.getByText(/keeps going if you close Settings/)).toBeTruthy();
    fireEvent.click(busy);
    // The mock takes about a second for this (progress events as it goes).
    expect(await screen.findByText(/^3 imported · 0 already in your library · 0 could not be imported\. Stopped at your limit of 3; run it again/, {}, { timeout: 4000 })).toBeTruthy();
    expect(past).toHaveBeenCalledTimes(1);
    expect(past).toHaveBeenCalledWith({ days: null, cap: 3 });
    // The status's counts follow.
    expect(screen.getByText(/3 imported · 0 already in library/)).toBeTruthy();
    const inbox = await client.listDocuments({ scope: { kind: 'inbox' }, filters: emptyFilters(), sort: 'recentlyAdded', limit: 10 });
    expect(inbox.items.length).toBeGreaterThanOrEqual(3);
  });

  it('reopened mid-run shows the run busy, and Stop stops it once', async () => {
    const client = createMockClient();
    await client.connectMail({ method: 'password', address: 'you@gmail.com', password: 'x', server: '', clientId: '', clientSecret: '', backfillDays: 0 });
    const stop = vi.spyOn(client, 'stopMailImport');
    // Started earlier (Settings since closed): about four seconds in the mock.
    const running = client.importPastMail({ days: null, cap: 100 });
    setup(client);
    const busy = await screen.findByRole<HTMLButtonElement>('button', { name: 'Importing…' });
    expect(busy.disabled).toBe(true);
    expect(busy.getAttribute('aria-busy')).toBe('true');
    expect(button('Check now').disabled).toBe(true);
    const halt = button('Stop');
    fireEvent.click(halt);
    fireEvent.click(halt);
    expect(stop).toHaveBeenCalledTimes(1);
    expect(button('Stopping…').disabled).toBe(true);
    expect((await running).stopped).toBe('stopped');
    expect(await screen.findByText(/Stopped as you asked; running it again continues from here\./)).toBeTruthy();
    expect(button('Import from past mail').disabled).toBe(false);
  });

  it('the cap must be a whole number from 1 to 5000', async () => {
    const client = createMockClient();
    await client.connectMail({ method: 'password', address: 'you@gmail.com', password: 'x', server: '', clientId: '', clientSecret: '', backfillDays: 0 });
    setup(client);
    const cap = await screen.findByLabelText<HTMLInputElement>(/At most this many documents/);
    expect(cap.value).toBe('100');
    for (const bad of ['0', '5001', '2.5', '', '-3']) {
      fireEvent.change(cap, { target: { value: bad } });
      expect(button('Import from past mail').disabled, bad).toBe(true);
      expect(cap.getAttribute('aria-invalid'), bad).toBe('true');
    }
    expect(screen.getByText('Enter a whole number from 1 to 5000.')).toBeTruthy();
    fireEvent.change(cap, { target: { value: '5000' } });
    expect(button('Import from past mail').disabled).toBe(false);
    expect(cap.getAttribute('aria-invalid')).toBe('false');
  });

  it('says why a past-mail run stopped', async () => {
    const client = createMockClient();
    await client.connectMail({ method: 'password', address: 'you@gmail.com', password: 'x', server: '', clientId: '', clientSecret: '', backfillDays: 0 });
    const status = await client.getMailStatus();
    const results: PastMailResult[] = [
      { imported: 4, duplicates: 2, failed: 1, messages: 300, earlier: 0, stopped: 'end', status },
      { imported: 0, duplicates: 0, failed: 0, messages: 0, earlier: 120, stopped: 'end', status },
      { imported: 1, duplicates: 0, failed: 0, messages: 2000, earlier: 0, stopped: 'bound', status },
      { imported: 2, duplicates: 0, failed: 0, messages: 9, earlier: 0, stopped: 'interrupted', status: { ...status, lastError: 'the mail server did not answer in time' } },
    ];
    client.importPastMail = async () => results.shift()!;
    setup(client);
    const go = await screen.findByRole<HTMLButtonElement>('button', { name: 'Import from past mail' });
    const expected = [
      '4 imported · 2 already in your library · 1 could not be imported. That is all the mail in this period.',
      'Nothing new: Folio had already looked at all 120 messages in this period.',
      '1 imported · 0 already in your library · 0 could not be imported. Looked at 2000 messages, as many as one run does; run it again to go further back.',
      '2 imported · 0 already in your library · 0 could not be imported. Stopped early: the mail server did not answer in time. Running it again continues from here.',
    ];
    for (const text of expected) {
      fireEvent.click(go);
      expect(await screen.findByText(text)).toBeTruthy();
    }
    expect(screen.getByText(expected[3]).className).toContain('set-note-error');
  });

  it('past mail waits for a reconnect, and is not offered while off', async () => {
    const client = createMockClient();
    const stale: MailStatus = {
      state: 'needsReconnect', address: 'you@gmail.com', clientId: null, lastCheckAt: 1, lastError: 'refused', imported: 0, duplicates: 0, failed: 0,
      options: { includeImages: false, senders: [], label: '' }, method: 'password', server: 'imap.gmail.com',
    };
    client.getMailStatus = async () => stale;
    setup(client);
    expect(await screen.findByText('Reconnect the mailbox above first.')).toBeTruthy();
    expect(button('Import from past mail').disabled).toBe(true);
    cleanup();
    setup(createMockClient());
    expect(await screen.findByText('Off')).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'Import from past mail' })).toBeNull();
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
    fireEvent.change(field(/folder or Gmail label/), { target: { value: ' Paperwork ' } });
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
