import { useId, useRef, useState, type FormEvent } from 'react';
import { isFolioError, useClient } from '../client';
import { Button, Dialog } from '../ui';
import { closeFlow, toast, type Flow } from './actions';

const WRONG = 'That password did not unlock it. Check it and try again.';

/**
 * Waiting for password. The password exists only in this component's state: it is sent once to
 * `unlockDocument` and never stored, logged or shown in a toast. A wrong one keeps the dialog open.
 */
export function PasswordDialog({ flow }: { flow: Extract<Flow, { step: 'password' }> }) {
  const client = useClient();
  const { doc } = flow;
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const formId = useId();
  const errorId = useId();

  const fail = (message: string) => {
    setError(message);
    setBusy(false);
    input.current?.select();
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!password || busy) return;
    setBusy(true);
    setError('');
    try {
      const r = await client.unlockDocument({ documentId: doc.id, password });
      if (r.flags.includes('needsPassword')) return fail(WRONG);
      closeFlow();
      toast(`Unlocked "${doc.title}"`);
    } catch (err) {
      // Error text comes from the core, which never echoes the password.
      fail(isFolioError(err) && err.class !== 'needsPassword' ? `Could not unlock it: ${err.message}` : WRONG);
    }
  };

  return (
    <Dialog
      title="Enter password"
      onClose={closeFlow}
      footer={
        <>
          <Button onClick={closeFlow}>Cancel</Button>
          <Button variant="primary" type="submit" form={formId} disabled={!password || busy}>
            {busy ? 'Unlocking…' : 'Unlock'}
          </Button>
        </>
      }
    >
      <form id={formId} className="imp-password" onSubmit={(e) => void submit(e)}>
        <p>
          <span className="imp-doc-title">{doc.title}</span> is locked. Its password is used once to read it and is not kept.
        </p>
        <label className="imp-field">
          <span>Password</span>
          <input
            ref={input}
            type="password"
            autoComplete="off"
            spellCheck={false}
            value={password}
            aria-invalid={!!error || undefined}
            aria-describedby={error ? errorId : undefined}
            onChange={(e) => setPassword(e.target.value)}
          />
        </label>
        {error && <p id={errorId} className="imp-error" role="alert">{error}</p>}
      </form>
    </Dialog>
  );
}
