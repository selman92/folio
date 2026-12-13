import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { StrictMode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ClientProvider, createMockClient } from '../client';
import { requestImport, useImport } from './actions';
import { ImportHost } from './ImportHost';

afterEach(() => {
  cleanup();
  useImport.setState({ flow: null, batchId: null });
  vi.restoreAllMocks();
});

describe('Capture from phone', () => {
  it('listens only while open, shows the link and the documents received', async () => {
    const client = createMockClient();
    const start = vi.spyOn(client, 'startPhoneCapture');
    const stop = vi.spyOn(client, 'stopPhoneCapture');
    let received = 0;
    client.phoneCaptureStatus = async () => received;
    render(
      <StrictMode>
        <ClientProvider client={client}>
          <ImportHost />
        </ClientProvider>
      </StrictMode>,
    );

    act(() => requestImport('phone'));
    expect(await screen.findByText('https://192.168.1.23:49213/c/3f9a6c0e8b7d4e21a5c9f0b1d2e3a4b5/')).toBeTruthy();
    expect(screen.getByRole('img', { name: 'QR code for the capture link' }).getAttribute('src')).toMatch(/^data:image\/svg\+xml/);
    expect(screen.getByText('0 documents received')).toBeTruthy();
    received = 1;
    expect(await screen.findByText('1 document received', undefined, { timeout: 3000 })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(useImport.getState().flow).toBeNull();
    // Strict mode mounts twice; start and stop still alternate, ending stopped.
    await waitFor(() => expect(stop).toHaveBeenCalledTimes(start.mock.calls.length));
    const order = [...start.mock.invocationCallOrder.map((n) => [n, 'start']), ...stop.mock.invocationCallOrder.map((n) => [n, 'stop'])]
      .sort((a, b) => (a[0] as number) - (b[0] as number))
      .map(([, what]) => what);
    expect(order.join(' ')).toMatch(/^start stop( start stop)*$/);
  });

  it('shows why when it cannot start', async () => {
    const client = createMockClient();
    client.startPhoneCapture = async () => {
      throw { class: 'conflict', message: 'this computer is not connected to a network' };
    };
    render(
      <ClientProvider client={client}>
        <ImportHost />
      </ClientProvider>,
    );
    act(() => requestImport('phone'));
    expect((await screen.findByRole('alert')).textContent).toBe(
      'Could not start listening for the phone: this computer is not connected to a network',
    );
  });
});
