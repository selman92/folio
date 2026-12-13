import { useEffect, useState } from 'react';
import { useClient, type PhoneCaptureSession } from '../client';
import { Button, Dialog } from '../ui';
import { closeFlow, errorText } from './actions';

const POLL_MS = 1500;

// Start and stop reach the host strictly one after another, so a mount, unmount, mount (React's
// development double effects, or closing and reopening quickly) cannot leave a listener running.
let queue: Promise<unknown> = Promise.resolve();
function inTurn<T>(f: () => Promise<T>): Promise<T> {
  const next = queue.then(f, f);
  queue = next.catch(() => undefined);
  return next;
}

/**
 * A QR code a phone on the same Wi-Fi opens to send photos into the Inbox. The host listens only
 * while this dialog is open; new documents show up in the Inbox through the usual change events.
 */
export function PhoneCaptureDialog() {
  const client = useClient();
  const [session, setSession] = useState<PhoneCaptureSession | null>(null);
  const [error, setError] = useState('');
  const [received, setReceived] = useState(0);

  useEffect(() => {
    let live = true;
    inTurn(() => client.startPhoneCapture()).then(
      (s) => {
        if (live) setSession(s);
      },
      (e) => {
        if (live) setError(errorText('Could not start listening for the phone', e));
      },
    );
    return () => {
      live = false;
      void inTurn(() => client.stopPhoneCapture()).catch(() => undefined);
    };
  }, [client]);

  useEffect(() => {
    if (!session) return;
    const timer = setInterval(() => void client.phoneCaptureStatus().then(setReceived, () => undefined), POLL_MS);
    return () => clearInterval(timer);
  }, [client, session]);

  return (
    <Dialog title="Capture from phone" onClose={closeFlow} footer={<Button variant="primary" onClick={closeFlow}>Done</Button>}>
      {error ? (
        <p className="imp-error" role="alert">{error}</p>
      ) : (
        <div className="imp-phone">
          <div className="imp-phone-qr">
            {session ? (
              <img src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(session.qrSvg)}`} alt="QR code for the capture link" />
            ) : (
              <p className="subtle">Starting…</p>
            )}
          </div>
          <div className="grow">
            <ol className="imp-phone-steps">
              <li>Connect the phone to the same Wi-Fi as this computer.</li>
              <li>Point the phone camera at the code and open the link.</li>
              <li>The phone will warn that the connection is not private. That is expected for a direct link to this computer; choose to continue.</li>
            </ol>
            {session && (
              <>
                <p className="imp-phone-url mono">{session.url}</p>
                <p className="imp-phone-count" role="status" aria-live="polite">
                  {received} {received === 1 ? 'document' : 'documents'} received
                </p>
              </>
            )}
          </div>
        </div>
      )}
      <p className="imp-hint">Windows may ask once to allow Folio on private networks; allow it, or the phone cannot connect.</p>
    </Dialog>
  );
}
