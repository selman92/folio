import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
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

/** Lets a fetch resolve and React Query tell its readers (on a timer). */
const settle = () => act(() => new Promise((r) => setTimeout(r, 20)));

/** The dock with a mock client whose events the test sends. */
function setup() {
  const listeners = new Set<(e: FolioEvent) => void>();
  const emit = (e: FolioEvent) => listeners.forEach((l) => l(e));
  const client = createMockClient();
  client.subscribe = (l) => {
    listeners.add(l);
    return () => listeners.delete(l);
  };
  render(
    <ClientProvider client={client}>
      <ImportHost />
    </ClientProvider>,
  );
  // React Query tells its readers on a timer: let it run.
  const send = (p: Partial<MailProgress>) =>
    act(async () => {
      emit({ type: 'mailProgress', ...RUN, ...p });
      await new Promise((r) => setTimeout(r, 1));
    });
  return { client, send };
}

const bar = () => screen.queryByRole('progressbar', { name: 'Mail import progress' });
/** The dock over the sidebar footer (the live region repeats its words for screen readers). */
const dock = () => within(screen.getByRole('region', { name: 'Import progress' }));
const said = () => document.querySelector('p.sr-only[aria-live]:not([role])')!.textContent;

describe('Mail import indicator', () => {
  it('is not there when idle, then shows a run with its counts and a labelled bar', async () => {
    const { send } = setup();
    await settle(); // the first getMailProgress (null)
    expect(screen.queryByRole('region', { name: 'Import progress' })).toBeNull();
    expect(bar()).toBeNull();

    // Before the mailbox is listed: no total, an indeterminate bar.
    await send({ imported: 0, messages: 0, total: null });
    expect(dock().getByText('Importing from mail')).toBeTruthy();
    expect(dock().getByText('Looking through the mailbox…')).toBeTruthy();
    expect(said()).toBe('Importing from mail');
    expect(bar()!.hasAttribute('value')).toBe(false);

    await send({});
    expect(dock().getByText('12 of 100 documents · 340 of 1,200 emails')).toBeTruthy();
    expect(said()).toBe('Importing from mail'); // not every tick
    // The emails are further along (28%) than the documents (12%): the bar follows them.
    expect(bar()!.getAttribute('value')).toBe('28');
    expect(bar()!.getAttribute('max')).toBe('100');
  });

  it('shows the outcome, then clears; a failure stays until dismissed', async () => {
    const { send } = setup();
    await send({});
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await send({ running: false, imported: 100, stopped: 'cap' });
    expect(dock().getByText('Imported from mail')).toBeTruthy();
    expect(dock().getByText(/^100 imported · 1 already in your library · 0 could not be imported\. Stopped at your limit of 100/)).toBeTruthy();
    expect(said()).toMatch(/^Imported from mail\. 100 imported/);
    expect(bar()).toBeNull();
    act(() => vi.advanceTimersByTime(OUTCOME_MS));
    expect(screen.queryByRole('region', { name: 'Import progress' })).toBeNull();

    await send({ startedAt: 2 });
    await send({ startedAt: 2, running: false, stopped: 'interrupted', error: 'the mail server did not answer in time' });
    act(() => vi.advanceTimersByTime(OUTCOME_MS * 10));
    expect(dock().getByText('Mail import stopped early')).toBeTruthy();
    expect(dock().getByText(/Stopped early: the mail server did not answer in time\./)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByRole('region', { name: 'Import progress' })).toBeNull();
  });

  it('a finished run it never saw going is not shown, a failed one is', async () => {
    const client = createMockClient();
    client.getMailProgress = async () => ({ ...RUN, running: false, stopped: 'end' });
    const fetched = vi.spyOn(client, 'getMailProgress');
    render(<ClientProvider client={client}><ImportHost /></ClientProvider>);
    await settle();
    expect(fetched).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('region', { name: 'Import progress' })).toBeNull();
    cleanup();
    client.getMailProgress = async () => ({ ...RUN, running: false, failed: 2, stopped: 'end' });
    render(<ClientProvider client={client}><ImportHost /></ClientProvider>);
    expect(await screen.findByRole('region', { name: 'Import progress' })).toBeTruthy();
    expect(dock().getByText('Imported from mail, with problems')).toBeTruthy();
  });

  it('Stop calls the command once', async () => {
    const { client, send } = setup();
    const stop = vi.spyOn(client, 'stopMailImport');
    await send({});
    const button = screen.getByRole<HTMLButtonElement>('button', { name: 'Stop importing from mail' });
    fireEvent.click(button);
    fireEvent.click(button);
    expect(stop).toHaveBeenCalledTimes(1);
    expect(button.disabled).toBe(true);
    expect(dock().getByText('Stopping…')).toBeTruthy();
  });

  it('a new-mail check has no Stop; clicking the text opens Settings > Mail', async () => {
    const { send } = setup();
    await send({ past: false, cap: null, imported: 2, messages: 3, total: 5 });
    expect(dock().getByText('Importing from new mail')).toBeTruthy();
    expect(dock().getByText('2 documents · 3 of 5 emails')).toBeTruthy();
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
