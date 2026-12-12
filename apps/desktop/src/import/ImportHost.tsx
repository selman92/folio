import { useEffect, useState } from 'react';
import { useApp } from '../app/state';
import { useClient } from '../client';
import './import.css';

/**
 * Import surfaces outside the library view: the window-wide drop target, and (track J) the
 * progress row with pause and cancel, and the failure list.
 * ponytail: placeholder; drops only announce themselves until track J previews and imports them.
 */
export function ImportHost() {
  const client = useClient();
  const [dragging, setDragging] = useState(false);

  useEffect(
    () =>
      client.onFileDrop((e) => {
        setDragging(e.type === 'enter');
        if (e.type === 'drop') {
          const n = e.paths.length;
          useApp.getState().showToast(`${n} ${n === 1 ? 'item' : 'items'} dropped. Importing arrives in the next build.`);
        }
      }),
    [client],
  );

  if (!dragging) return null;
  return (
    <div className="imp-drop" aria-hidden="true">
      <p className="imp-drop-text">Drop to add to your library</p>
    </div>
  );
}
