import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useApp } from '../app/state';
import { ClientProvider, createMockClient, type FolioEvent, type MailProgress } from '../client';
import { ImportHost } from './ImportHost';
import { OUTCOME_MS, mailFraction } from './MailProgress';

const initial = useApp.getState();

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  useApp.setState(initial, true);
  vi.restoreAllMocks();
});

const RUN: MailProgress = {
  startedAt: 1, past: true, running: true, imported: 12, duplicates: 1, failed: 0, cap: 100,
  messages: 340, total: 1200, earlier: 0, stopped: null, error: null,
};

/** The dock with a mock client whose events the test sends. */
function setup() {
  let emit: (e: FolioEvent) => void = () => {};
  const client = createMockClient();
  const subscribe = client.subscribe.bind(client);
  client.subscribe = (l) => {
    emit = l;
    return subscribe(l);
  };
  render(
    <ClientProvider client={client}>
      <ImportHost />
    </ClientProvider>,
  );
  const send = (p: Partial<MailProgress>) => act(() => emit({ type: 'mailProgress', ...RUN, ...p }));
  return { client, send };
}

const bar = () => screen.queryByRole('progressbar', { name: 'Mail import progress' });

describe('Mail import indicator', () => {
  it('is not there when idle, then shows a run with its counts and a labelled bar', async () => {
    const { send } = setup();
    await act(async () => {}); // the first getMailProgress (null)
    expect(screen.queryByText('Importing from mail')).toBeNull();
    expect(bar()).toBeNull();

    // Before the mailbox is listed: no total, an indeterminate bar.
    send({ imported: 0, messages: 0, total: null });
    expect(screen.getByText('Importing from mail')).toBeTruthy();
    expect(screen.getByText('Looking through the mailbox…')).toBeTruthy();
    expect(bar()!.hasAttribute('value')).toBe(false);

    send({});
    expect(screen.getByText('12 of 100 documents · 340 of 1,200 emails')).toBeTruthy();
    // The emails are further along (28%) than the documents (12%): the bar follows them.
    expect(bar()!.getAttribute('value')).toBe('28');
    expect(bar()!.getAttribute('max')).toBe('100');
  });

  it('shows the outcome, then clears; a failure stays until dismissed', async () => {
    const { send } = setup();
    send({});
    vi.useFakeTimers();
    send({ running: false, imported: 100, stopped: 'cap' });
    expect(screen.getByText('Imported from mail')).toBeTruthy();
    expect(screen.getByText(/^100 imported · 1 already in your library · 0 could not be imported\. Stopped at your limit of 100/)).toBeTruthy();
    expect(bar()).toBeNull();
    act(() => vi.advanceTimersByTime(OUTCOME_MS));
    expect(screen.queryByText('Imported from mail')).toBeNull();

    send({ startedAt: 2 });
    send({ startedAt: 2, running: false, stopped: 'interrupted', error: 'the mail server did not answer in time' });
    act(() => vi.advanceTimersByTime(OUTCOME_MS * 10));
    expect(screen.getByText('Mail import stopped early')).toBeTruthy();
    expect(screen.getByText(/Stopped early: the mail server did not answer in time\./)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByText('Mail import stopped early')).toBeNull();
  });

  it('a finished run it never saw going is not shown, a failed one is', async () => {
    const client = createMockClient();
    client.getMailProgress = async () => ({ ...RUN, running: false, stopped: 'end' });
    render(<ClientProvider client={client}><ImportHost /></ClientProvider>);
    await act(async () => {});
    expect(screen.queryByText('Imported from mail')).toBeNull();
    cleanup();
    client.getMailProgress = async () => ({ ...RUN, running: false, failed: 2, stopped: 'end' });
    render(<ClientProvider client={client}><ImportHost /></ClientProvider>);
    expect(await screen.findByText('Imported from mail, with problems')).toBeTruthy();
  });

  it('Stop calls the command once', () => {
    const { client, send } = setup();
    const stop = vi.spyOn(client, 'stopMailImport');
    send({});
    const button = screen.getByRole<HTMLButtonElement>('button', { name: 'Stop importing from mail' });
    fireEvent.click(button);
    fireEvent.click(button);
    expect(stop).toHaveBeenCalledTimes(1);
    expect(button.disabled).toBe(true);
    expect(screen.getByText('Stopping…')).toBeTruthy();
  });

  it('a new-mail check has no Stop; clicking the text opens Settings > Mail', () => {
    const { send } = setup();
    send({ past: false, cap: null, imported: 2, messages: 3, total: 5 });
    expect(screen.getByText('Importing from new mail')).toBeTruthy();
    expect(screen.getByText('2 documents · 3 of 5 emails')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Stop importing from mail' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Importing from new mail/ }));
    expect(useApp.getState().settings).toBe('mail');
  });

  it('the bar fills when the run ends, by whichever limit comes first', () => {
    // The cap reached long before the emails run out.
    expect(mailFraction({ ...RUN, imported: 100, messages: 400 })).toBe(1);
    // The emails run out long before the cap.
    expect(mailFraction({ ...RUN, imported: 3, messages: 1200 })).toBe(1);
    expect(mailFraction({ ...RUN, total: 0, messages: 0, imported: 0 })).toBe(1);
    expect(mailFraction({ ...RUN, total: null })).toBeNull();
    // A check: emails only.
    expect(mailFraction({ ...RUN, past: false, cap: null, imported: 4, messages: 1, total: 4 })).toBe(0.25);
  });
});
