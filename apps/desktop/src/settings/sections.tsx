import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useApp, type ThemePref } from '../app/state';
import { useClient, useSettings, useSidebar } from '../client';
import { Button, Checkbox } from '../ui';
import { SaveNote, errorText, setKeys, useSaveSettings, when, type Note } from './shared';

const THEMES: { id: ThemePref; label: string }[] = [
  { id: 'system', label: 'System' },
  { id: 'vellum', label: 'Vellum' },
  { id: 'slate', label: 'Slate' },
];

export function GeneralSection() {
  const client = useClient();
  const theme = useApp((s) => s.theme);
  const setTheme = useApp((s) => s.setTheme);
  const settings = useSettings().data;
  const status = useSidebar().data?.status;
  const count = status?.documentCount;
  const dir = status?.libraryDir;
  const { note, setNote, save } = useSaveSettings();

  const reveal = async () => {
    try {
      await client.revealLibraryFolder();
      setNote(null);
    } catch (e) {
      setNote({ at: 'reveal', ok: false, text: errorText(e) });
    }
  };

  return (
    <>
      <section className="set-group" aria-labelledby="set-h-look">
        <h3 id="set-h-look">Appearance</h3>
        <fieldset className="set-field">
          <legend>Theme</legend>
          <div className="set-seg">
            {THEMES.map((t) => (
              <label key={t.id}>
                <input type="radio" name="set-theme" checked={theme === t.id} onChange={() => setTheme(t.id)} />
                {t.label}
              </label>
            ))}
          </div>
        </fieldset>
        <div className="set-row">
          <Checkbox
            checked={!!settings?.hideThumbnails}
            disabled={!settings}
            onChange={(e) => {
              const hide = e.target.checked;
              void save('thumbs', (s) => ({ ...s, hideThumbnails: hide }), hide ? 'Thumbnails hidden' : 'Thumbnails shown');
            }}
          >
            <span className="set-strong">Hide thumbnails when presenting</span>
            <span className="set-hint">Replace cover previews with file format badges.</span>
          </Checkbox>
          <SaveNote note={note} at="thumbs" />
        </div>
      </section>

      <section className="set-group" aria-labelledby="set-h-lib">
        <h3 id="set-h-lib">Library</h3>
        <p>
          Local folder{count !== undefined && <> with {count} {count === 1 ? 'document' : 'documents'}</>}. Stored on this device with no cloud sync.
        </p>
        {dir && (
          <div className="set-pathrow">
            <span className="set-label">Library folder</span>
            <span className="set-path mono">{dir}</span>
          </div>
        )}
        <div className="set-row">
          <Button icon="folder" onClick={() => void reveal()}>Show in folder</Button>
          <SaveNote note={note} at="reveal" />
        </div>
      </section>
    </>
  );
}

export function ImportSection() {
  const client = useClient();
  const qc = useQueryClient();
  const watch = useQuery({ queryKey: setKeys.watch, queryFn: () => client.getWatchFolder() });
  const [note, setNote] = useState<Note>(null);
  const status = watch.data;

  const set = async (pick: boolean) => {
    try {
      const path = pick ? await client.pickDirectory() : null;
      if (pick && !path) return;
      qc.setQueryData(setKeys.watch, await client.setWatchFolder({ path }));
      setNote({ at: 'watch', ok: true, text: path ? 'Watching this folder' : 'Stopped watching' });
    } catch (e) {
      setNote({ at: 'watch', ok: false, text: errorText(e) });
    }
  };

  return (
    <section className="set-group" aria-labelledby="set-h-watch">
      <h3 id="set-h-watch">Watch folder</h3>
      <p>Auto-copy new files from a folder (like a scanner output) without modifying originals.</p>
      {watch.isPending ? (
        <p className="subtle">Checking…</p>
      ) : watch.isError ? (
        <p className="set-error">{errorText(watch.error)}</p>
      ) : status ? (
        <div className="set-box">
          <span className="set-path mono">{status.path}</span>
          {status.available ? (
            <span className="set-hint">
              <span className="set-dot set-dot-ok" aria-hidden="true" /> Watching · {status.imported} {status.imported === 1 ? 'file' : 'files'} imported
              {status.lastImportedAt !== null && <>, last on {when(status.lastImportedAt)}</>}
            </span>
          ) : (
            <span className="set-hint set-error">This folder is not available. Reconnect its drive or choose another folder.</span>
          )}
        </div>
      ) : (
        <p className="subtle">No folder is being watched.</p>
      )}
      <div className="set-row">
        <Button icon="folder" onClick={() => void set(true)}>{status ? 'Choose another folder…' : 'Choose folder…'}</Button>
        {status && <Button onClick={() => void set(false)}>Stop watching</Button>}
        <SaveNote note={note} at="watch" />
      </div>
    </section>
  );
}
