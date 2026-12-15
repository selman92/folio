import { Fragment, useEffect, useState } from 'react';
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
    <Dialog title="From phone" onClose={closeFlow} footer={<Button variant="primary" onClick={closeFlow}>Done</Button>}>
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
              <li>Join the same Wi-Fi as this computer.</li>
              <li>Scan the code with the phone camera and open the link.</li>
              <li>If your phone warns the connection isn’t private, continue.</li>
            </ol>
            {session && (
              <>
                {/* Line breaks go after a slash first, so the token wraps whole when it fits. */}
                <p className="imp-phone-url mono">
                  {session.url.split('/').map((part, i) => <Fragment key={i}>{i > 0 && <>/<wbr /></>}{part}</Fragment>)}
                </p>
                <p className="imp-phone-count" role="status" aria-live="polite">
                  {received} {received === 1 ? 'document' : 'documents'} received
                </p>
              </>
            )}
          </div>
        </div>
      )}
      <p className="imp-hint">If asked, allow Folio on private networks.</p>
    </Dialog>
  );
}
