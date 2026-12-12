import { useEffect, useRef, useState } from 'react';
import './App.css';
import { NARROW_SPLIT, applyTheme, useApp } from './app/state';
import { isFolioError, useClient } from './client';
import { ImportHost } from './import/ImportHost';
import { Inspector } from './inspector/Inspector';
import { LibraryView } from './library/LibraryView';
import { ManageHost } from './manage/ManageHost';
import { Reader } from './reader/Reader';
import { SettingsHost } from './settings/SettingsHost';
import { Sidebar } from './shell/Sidebar';
import { Topbar } from './shell/Topbar';

/** Below this width the inspector collapses on its own (I still reopens it). */
const NARROW_INSPECTOR = '(max-width: 1080px)';
/** Matches --dur-panel: how long the inspector stays mounted while it animates closed. */
const PANEL_MS = 220;

type Presence = { mounted: boolean; closing: boolean };

/**
 * The app frame. Split: sidebar | list | reader | inspector. Gallery and List: sidebar | view,
 * with reader and inspector in an overlay (also used by Split when the window is too narrow).
 */
export function App() {
  const layout = useApp((s) => s.layout);
  const inspector = usePresence(useApp((s) => s.inspectorOpen));
  const readerOpen = useApp((s) => s.readerOpen);
  const narrowSplit = useMedia(NARROW_SPLIT);
  useThemeSync();
  useFrameShortcuts();
  useAutoInspector();
  const split = layout === 'split' && !narrowSplit;
  const overlay = readerOpen && !split;

  return (
    <div className="app-frame" data-layout={split ? 'split' : 'full'} data-inspector={inspector.mounted ? 'open' : 'closed'}>
      <nav className="app-sidebar" aria-label="Library navigation" inert={overlay}>
        <Sidebar />
      </nav>
      <header className="app-topbar" inert={overlay}>
        <Topbar />
      </header>
      <main className="app-library" inert={overlay}>
        <LibraryView />
      </main>
      {split && (
        <section className="app-reader" aria-label="Reader">
          <Reader />
        </section>
      )}
      {split && <InspectorPanel presence={inspector} />}
      {overlay && <ReaderOverlay inspector={inspector} />}
      <ToastHost />
      <ImportHost />
      <SettingsHost />
      <ManageHost />
    </div>
  );
}

function InspectorPanel({ presence }: { presence: Presence }) {
  if (!presence.mounted) return null;
  return (
    <aside className="app-inspector" aria-label="Inspector" data-closing={presence.closing || undefined} inert={presence.closing}>
      <Inspector />
    </aside>
  );
}

/** Keeps a panel mounted for its closing animation after `open` turns false. */
function usePresence(open: boolean): Presence {
  const [mounted, setMounted] = useState(open);
  useEffect(() => {
    if (open) return setMounted(true);
    const timer = setTimeout(() => setMounted(false), PANEL_MS);
    return () => clearTimeout(timer);
  }, [open]);
  return { mounted: open || mounted, closing: !open && mounted };
}

function ReaderOverlay({ inspector }: { inspector: Presence }) {
  const closeReader = useApp((s) => s.closeReader);
  const dialog = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    dialog.current?.focus();
    return () => {
      // Runs after the dialog left the DOM. Something else may already hold focus (Ctrl+K).
      if (document.activeElement && document.activeElement !== document.body) return;
      const id = useApp.getState().selectedId;
      const card = [...document.querySelectorAll<HTMLElement>('[data-doc-id]')].find((el) => el.dataset.docId === id);
      (card ?? previous)?.focus();
    };
  }, []);
  return (
    <div className="app-backdrop" onMouseDown={(e) => e.target === e.currentTarget && closeReader()}>
      <div className="app-modal" role="dialog" aria-modal="true" aria-label="Document reader" tabIndex={-1} ref={dialog}>
        <section className="app-reader" aria-label="Reader">
          <Reader />
        </section>
        <InspectorPanel presence={inspector} />
      </div>
    </div>
  );
}

function ToastHost() {
  const client = useClient();
  const toast = useApp((s) => s.toast);
  const showToast = useApp((s) => s.showToast);
  const dismissToast = useApp((s) => s.dismissToast);

  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(dismissToast, toast.undoId ? 6000 : 4200);
    return () => clearTimeout(timer);
  }, [toast, dismissToast]);

  const undo = async (undoId: string) => {
    try {
      const { skipped } = await client.undo(undoId);
      const n = skipped.length;
      showToast(n ? `Change undone. ${n} ${n === 1 ? 'field was' : 'fields were'} edited since and left as they are.` : 'Change undone');
    } catch (e) {
      showToast(isFolioError(e) ? `Could not undo: ${e.message}` : 'Could not undo');
    }
  };

  return (
    <div className="app-toast-host" role="status" aria-live="polite">
      {toast && (
        <div className="app-toast" key={toast.id}>
          <span>{toast.message}</span>
          {toast.undoId && (
            <button type="button" className="app-toast-undo" onClick={() => void undo(toast.undoId!)}>
              Undo
            </button>
          )}
        </div>
      )}
    </div>
  );
}

function useMedia(query: string): boolean {
  const [matches, setMatches] = useState(() => !!window.matchMedia?.(query).matches);
  useEffect(() => {
    const media = window.matchMedia?.(query);
    if (!media) return;
    const onChange = () => setMatches(media.matches);
    onChange();
    media.addEventListener('change', onChange);
    return () => media.removeEventListener('change', onChange);
  }, [query]);
  return matches;
}

/** Collapses the inspector when the window gets narrow and restores it when it widens again. */
function useAutoInspector() {
  const narrow = useMedia(NARROW_INSPECTOR);
  const autoClosed = useRef(false);
  useEffect(() => {
    const s = useApp.getState();
    if (narrow && s.inspectorOpen) {
      autoClosed.current = true;
      s.toggleInspector();
    } else if (!narrow && autoClosed.current) {
      autoClosed.current = false;
      if (!s.inspectorOpen) s.toggleInspector();
    }
  }, [narrow]);
}

/** Keeps <html data-theme> in step with the preference and, for `system`, the OS. */
function useThemeSync() {
  const theme = useApp((s) => s.theme);
  useEffect(() => {
    applyTheme(theme);
    if (theme !== 'system' || !window.matchMedia) return;
    const media = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = () => applyTheme('system');
    media.addEventListener('change', onChange);
    return () => media.removeEventListener('change', onChange);
  }, [theme]);
}

/** I toggles the inspector (not while typing). Escape closes the overlay, then clears search, then the selection. */
function useFrameShortcuts() {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const s = useApp.getState();
      if (e.key === 'Escape') {
        if (s.readerOpen && (s.layout !== 'split' || window.matchMedia?.(NARROW_SPLIT).matches)) s.closeReader();
        else if (s.query) s.setQuery('');
        else if (s.selection.length) s.setSelection([]);
        return;
      }
      const t = e.target as HTMLElement;
      const typing = t.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(t.tagName);
      if (!typing && !e.metaKey && !e.ctrlKey && !e.altKey && e.key.toLowerCase() === 'i') s.toggleInspector();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
}
