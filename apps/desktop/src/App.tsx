import { useEffect, useRef, useState, type CSSProperties } from 'react';
import './App.css';
import { NARROW_NAV, NARROW_SPLIT, applyTheme, useApp, useMedia } from './app/state';
import { isFolioError, useClient } from './client';
import { HomeView } from './home/HomeView';
import { ImportHost } from './import/ImportHost';
import { InboxOrganizer } from './inbox/InboxOrganizer';
import { Inspector } from './inspector/Inspector';
import { LibraryView } from './library/LibraryView';
import { setFiltersPanelOpen } from './library/LibraryHead';
import { ManageHost } from './manage/ManageHost';
import { Reader } from './reader/Reader';
import { SettingsHost } from './settings/SettingsHost';
import { Sidebar } from './shell/Sidebar';
import { Topbar } from './shell/Topbar';
import { installFocusRescue, isTyping, modalOpen, trapTab } from './ui';

/** Below this width the inspector collapses on its own (I still reopens it). */
const NARROW_INSPECTOR = '(max-width: 1080px)';
/** Split needs sidebar + list + a 420px reader + inspector (208 + 348 + 420 + 284, App.css; less with the 56px rail). */
const NARROW_INSPECTOR_SPLIT = '(max-width: 1279px)';
/** Matches --dur-panel: how long the inspector stays mounted while it animates closed. */
const PANEL_MS = 220;

type Presence = { mounted: boolean; closing: boolean };

/**
 * The app frame. Split: sidebar | list | reader | inspector. Gallery and List: sidebar | view,
 * with reader and inspector in an overlay (also used by Split when the window is too narrow).
 */
export function App() {
  const view = useApp((s) => s.view);
  const layout = useApp((s) => s.layout);
  const organizing = useApp((s) => s.organizing);
  const closeOrganizer = useApp((s) => s.closeOrganizer);
  const selectedId = useApp((s) => s.selectedId);
  const inspector = usePresence(useApp((s) => s.inspectorOpen));
  const readerOpen = useApp((s) => s.readerOpen);
  const narrowSplit = useMedia(NARROW_SPLIT);
  const narrowNav = useMedia(NARROW_NAV);
  const drawer = useDrawer(narrowNav);
  const sidebarCollapsed = useApp((s) => s.sidebarCollapsed) && !narrowNav;
  useThemeSync();
  useFrameShortcuts();
  useAutoInspector(view === 'library' && !organizing && layout === 'split');
  useEffect(() => installFocusRescue(), []);
  // Hide the split reader/inspector when nothing is selected (e.g. empty Inbox or empty folder)
  // or while AI Organize mode needs the full canvas width.
  const split = view === 'library' && !organizing && layout === 'split' && !narrowSplit && selectedId !== null;
  const overlay = readerOpen && !split;

  return (
    <div
      className="app-frame"
      data-layout={split ? 'split' : 'full'}
      data-inspector={inspector.mounted ? 'open' : 'closed'}
      data-nav={drawer ? 'open' : undefined}
      data-sidebar-collapsed={sidebarCollapsed ? 'true' : undefined}
    >
      <nav className="app-sidebar" id="app-sidebar" aria-label="Library navigation" inert={overlay}>
        <Sidebar />
      </nav>
      <header className="app-topbar" inert={overlay || drawer}>
        <Topbar />
      </header>
      <main className="app-library" inert={overlay || drawer}>
        {organizing ? (
          <InboxOrganizer
            scope={organizing.scope}
            scopeLabel={organizing.label}
            documentIds={organizing.documentIds}
            onClose={closeOrganizer}
          />
        ) : view === 'home' ? (
          <HomeView />
        ) : (
          <LibraryView />
        )}
      </main>
      {drawer && <div className="app-scrim" onMouseDown={() => useApp.getState().setNavOpen(false)} />}
      {split && (
        <section className="app-reader" aria-label="Reader">
          <Reader />
        </section>
      )}
      {split && <InspectorPanel presence={inspector} />}
      {overlay && <ReaderOverlay inspector={inspector} />}
      <ToastHost />
      {/* The progress row sits under the overlay's backdrop: keep it out of the Tab order there. */}
      <div className="app-contents" inert={overlay}>
        <ImportHost />
      </div>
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
      <div
        className="app-modal"
        role="dialog"
        aria-modal="true"
        aria-label="Document reader"
        tabIndex={-1}
        ref={dialog}
        // Tab stays in the reader, plus a toast's Undo, which floats above it.
        onKeyDown={(e) => trapTab(e, dialog.current, document.querySelector('.app-toast-host'))}
      >
        <section className="app-reader" aria-label="Reader">
          <Reader />
        </section>
        <InspectorPanel presence={inspector} />
      </div>
    </div>
  );
}

const TOAST_UNDO_MS = 6000;
const TOAST_INFO_MS = 4200;
const TOAST_RING_R = 6.5;
const TOAST_RING_C = 2 * Math.PI * TOAST_RING_R;

function ToastHost() {
  const client = useClient();
  const toast = useApp((s) => s.toast);
  const showToast = useApp((s) => s.showToast);
  const dismissToast = useApp((s) => s.dismissToast);
  /** Pointer over it or focus in it: the toast waits (WCAG 2.2.1), so Undo stays reachable. */
  const [held, setHeld] = useState(false);
  /** Where focus was before it moved into the toast; Undo sends it back there. */
  const back = useRef<HTMLElement | null>(null);
  const host = useRef<HTMLDivElement>(null);
  const duration = toast ? (toast.undoId ? TOAST_UNDO_MS : TOAST_INFO_MS) : 0;
  const remainingRef = useRef(0);
  const lastIdRef = useRef<number | null>(null);

  if (toast && toast.id !== lastIdRef.current) {
    lastIdRef.current = toast.id;
    remainingRef.current = duration;
  } else if (!toast) {
    lastIdRef.current = null;
    remainingRef.current = 0;
  }

  // A replaced toast takes its focus with it; only a pointer still over the host keeps holding.
  useEffect(() => {
    if (!host.current?.contains(document.activeElement) && !host.current?.matches(':hover')) setHeld(false);
  }, [toast?.id]);

  // Pause & resume the remaining timeout so the countdown ring stays in sync on hover/focus.
  useEffect(() => {
    if (!toast || held) return;
    const wait = Math.max(250, remainingRef.current);
    const startedAt = Date.now();
    const timer = setTimeout(dismissToast, wait);
    return () => {
      clearTimeout(timer);
      if (lastIdRef.current === toast.id) {
        remainingRef.current = Math.max(0, wait - (Date.now() - startedAt));
      }
    };
  }, [toast, held, dismissToast]);

  const undo = async (undoId: string) => {
    const to = back.current;
    back.current = null;
    setHeld(false);
    if (to?.isConnected) to.focus();
    try {
      const { skipped } = await client.undo(undoId);
      const n = skipped.length;
      showToast(n ? `Undone. Kept ${n} later ${n === 1 ? 'edit' : 'edits'}` : 'Undone');
    } catch (e) {
      showToast(isFolioError(e) ? `Could not undo: ${e.message}` : 'Could not undo');
    }
  };

  return (
    <div
      ref={host}
      className="app-toast-host"
      role="status"
      aria-live="polite"
      onMouseEnter={() => setHeld(true)}
      onMouseLeave={() => setHeld(false)}
      onFocus={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) back.current = e.relatedTarget as HTMLElement | null;
        setHeld(true);
      }}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setHeld(false);
      }}
      onKeyDown={(e) => {
        const modal = document.querySelector('.app-modal');
        if (modal) trapTab(e.nativeEvent, modal, e.currentTarget);
      }}
    >
      {toast && (
        <div
          className="app-toast"
          key={toast.id}
          data-held={held ? 'true' : undefined}
          data-undo={toast.undoId ? 'true' : undefined}
          style={{ '--toast-ms': `${duration}ms`, '--toast-circ': `${TOAST_RING_C}` } as CSSProperties}
        >
          <svg className="app-toast-ring" width="16" height="16" viewBox="0 0 18 18" aria-hidden="true">
            <circle className="app-toast-ring-track" cx="9" cy="9" r={TOAST_RING_R} />
            <circle
              className="app-toast-ring-fill"
              cx="9"
              cy="9"
              r={TOAST_RING_R}
              strokeDasharray={TOAST_RING_C}
            />
          </svg>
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

/**
 * Collapses the inspector when the window gets narrow and restores it when it widens again. Split
 * collapses it sooner, so the reader keeps its 420px.
 */
function useAutoInspector(split: boolean) {
  const narrow = useMedia(split ? NARROW_INSPECTOR_SPLIT : NARROW_INSPECTOR);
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

/**
 * The sidebar as a drawer in narrow windows: opening it focuses the current item, closing it
 * returns focus to the menu button. Widening the window closes it.
 */
function useDrawer(narrow: boolean): boolean {
  const navOpen = useApp((s) => s.navOpen);
  const drawer = narrow && navOpen;
  const was = useRef(false);
  useEffect(() => {
    if (!narrow && navOpen) useApp.getState().setNavOpen(false);
  }, [narrow, navOpen]);
  useEffect(() => {
    const sidebar = document.getElementById('app-sidebar');
    if (drawer) sidebar?.querySelector<HTMLElement>('.shell-nav-item[tabindex="0"]')?.focus();
    else if (was.current) {
      const a = document.activeElement;
      if (!a || a === document.body || sidebar?.contains(a)) document.getElementById('app-nav-toggle')?.focus();
    }
    was.current = drawer;
  }, [drawer]);
  return drawer;
}

/**
 * I toggles the inspector and F toggles the Library filter panel (not while typing, not behind a
 * dialog). Escape closes the topmost layer the frame owns: the drawer, then the overlay, then the
 * filter panel, then search, then the selection. Dialogs, menus and inline fields handle their own
 * Escape and stop it.
 */
function useFrameShortcuts() {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const s = useApp.getState();
      if (modalOpen() || e.defaultPrevented) return;
      if (e.key === 'Escape') {
        const narrow = !!window.matchMedia?.(NARROW_SPLIT).matches;
        if (s.navOpen && window.matchMedia?.(NARROW_NAV).matches) s.setNavOpen(false);
        else if (s.readerOpen && (s.view === 'home' || s.organizing !== null || s.layout !== 'split' || narrow)) s.closeReader();
        else if (s.filtersOpen && s.view === 'library' && !s.organizing) s.setFiltersOpen(false);
        else if (s.organizing) s.closeOrganizer();
        else if (s.query) s.setQuery('');
        else if (s.selection.length) s.setSelection([]);
        return;
      }
      if (!isTyping(e.target) && !e.metaKey && !e.ctrlKey && !e.altKey) {
        const k = e.key.toLowerCase();
        if (k === 'i') s.toggleInspector();
        else if (k === 'f' && s.view === 'library' && !s.organizing) setFiltersPanelOpen(!s.filtersOpen);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
}
