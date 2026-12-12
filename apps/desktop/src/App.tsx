import { useEffect, useRef } from 'react';
import './App.css';
import { applyTheme, useApp } from './app/state';
import { isFolioError, useClient } from './client';
import { Inspector } from './inspector/Inspector';
import { LibraryView } from './library/LibraryView';
import { Reader } from './reader/Reader';
import { Sidebar } from './shell/Sidebar';
import { Topbar } from './shell/Topbar';

/**
 * The app frame: a grid of regions, each filled by the component its track owns.
 * Split shows reader and inspector beside the list; gallery and list open them as an overlay.
 */
export function App() {
  const layout = useApp((s) => s.layout);
  const inspectorOpen = useApp((s) => s.inspectorOpen);
  const readerOpen = useApp((s) => s.readerOpen);
  useThemeSync();
  useFrameShortcuts();
  const split = layout === 'split';

  return (
    <div className="frame" data-layout={layout} data-inspector={inspectorOpen ? 'open' : 'closed'}>
      <nav className="frame-sidebar" aria-label="Library navigation">
        <Sidebar />
      </nav>
      <header className="frame-topbar">
        <Topbar />
      </header>
      <main className="frame-library">
        <LibraryView />
      </main>
      {split && (
        <section className="frame-reader" aria-label="Reader">
          <Reader />
        </section>
      )}
      {split && inspectorOpen && (
        <aside className="frame-inspector" aria-label="Inspector">
          <Inspector />
        </aside>
      )}
      {!split && readerOpen && <ReaderOverlay inspectorOpen={inspectorOpen} />}
      <ToastHost />
    </div>
  );
}

function ReaderOverlay({ inspectorOpen }: { inspectorOpen: boolean }) {
  const closeReader = useApp((s) => s.closeReader);
  const dialog = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    dialog.current?.focus();
    return () => previous?.focus();
  }, []);
  return (
    <div className="frame-backdrop" onMouseDown={(e) => e.target === e.currentTarget && closeReader()}>
      <div className="frame-modal" role="dialog" aria-modal="true" aria-label="Document reader" tabIndex={-1} ref={dialog}>
        <section className="frame-reader" aria-label="Reader">
          <Reader />
        </section>
        {inspectorOpen && (
          <aside className="frame-inspector" aria-label="Inspector">
            <Inspector />
          </aside>
        )}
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
    const timer = setTimeout(dismissToast, 4200);
    return () => clearTimeout(timer);
  }, [toast, dismissToast]);

  const undo = async (undoId: string) => {
    try {
      await client.undo(undoId);
      showToast('Change undone');
    } catch (e) {
      showToast(isFolioError(e) ? `Could not undo: ${e.message}` : 'Could not undo');
    }
  };

  return (
    <div className="toast-host" role="status" aria-live="polite">
      {toast && (
        <div className="toast" key={toast.id}>
          <span>{toast.message}</span>
          {toast.undoId && (
            <button type="button" className="toast-undo" onClick={() => void undo(toast.undoId!)}>
              Undo
            </button>
          )}
        </div>
      )}
    </div>
  );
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

/** Frame-level keys: I toggles the inspector, Escape closes the reader overlay. */
function useFrameShortcuts() {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const s = useApp.getState();
      if (e.key === 'Escape' && s.readerOpen) {
        s.closeReader();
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
