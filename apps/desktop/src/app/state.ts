import { useEffect, useState } from 'react';
import { create } from 'zustand';
import { emptyFilters } from '../client/DocumentClient';
import type { CatalogKind, Filters, Scope, SortOrder } from '../client/generated';

/** Top-level workspace view: editorial Home dashboard or the Library browser. */
export type AppView = 'home' | 'library';
/** A folder or category pinned to the sidebar's Pinned section. */
export type PinnedItem = { kind: 'folder' | 'category'; id: string };
/** View arrangement; independent of theme. */
export type Layout = 'split' | 'gallery' | 'list';
/** `system` follows prefers-color-scheme; the others are manual overrides. */
export type ThemePref = 'system' | 'vellum' | 'slate';

export function defaultSortForScope(scope: Scope): SortOrder {
  return scope.kind === 'recent' || scope.kind === 'inbox' ? 'recentlyAdded' : 'newest';
}

const scopeKey = (s: Scope) => ('id' in s ? `${s.kind}:${s.id}` : s.kind);

/**
 * At this width the split view hides its reader and opens documents as an overlay instead: below it,
 * sidebar + list (208 + 295, App.css) would leave the reader under 420px even with the inspector closed.
 */
export const NARROW_SPLIT = '(max-width: 942px)';
/** At this width the sidebar becomes a drawer behind the topbar's menu button (App.css, shell.css). */
export const NARROW_NAV = '(max-width: 820px)';

/** Whether a media query matches, kept current as the window resizes. */
export function useMedia(query: string): boolean {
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

/** Settings dialog sections (track K may reorder; add here so every opener can target one). */
export type SettingsSection = 'general' | 'import' | 'ai' | 'backup' | 'mail' | 'telegram';

/** The catalog entity the manage dialog (rename, merge, delete) is open for. */
export interface ManageTarget {
  kind: CatalogKind;
  id: string;
  /** Optional initial step when opened from a context menu action. */
  step?: 'edit' | 'merge' | 'delete';
}

/** Active full-canvas AI Organize mode target (Inbox, folder, category, or selected documents). */
export interface OrganizeTarget {
  scope: Scope;
  label?: string;
  /** Explicit list of selected document IDs to re-analyze and organize. */
  documentIds?: string[];
}

export interface Toast {
  id: number;
  message: string;
  /** Shows an Undo button that calls `client.undo(undoId)`. */
  undoId?: string;
}

export interface AppState {
  view: AppView;
  scope: Scope;
  query: string;
  /** Facet constraints shown as removable chips. */
  filters: Filters;
  sort: SortOrder;
  /** Per-scope sort overrides remembered for the current session. */
  sortByScope: Record<string, SortOrder>;
  layout: Layout;
  /** Document shown in the reader and inspector. */
  selectedId: string | null;
  /** Reader page for the selected document (one-based); search hits set the matching page. */
  page: number;
  /** The reader overlay is open: gallery and list, and split when the window is narrow. */
  readerOpen: boolean;
  /** Multi-selection for the batch bar, in selection order. */
  selection: string[];
  inspectorOpen: boolean;
  theme: ThemePref;
  toast: Toast | null;
  /** Open settings section; `null` when the dialog is closed. */
  settings: SettingsSection | null;
  manage: ManageTarget | null;
  /** Active full-canvas AI Organize mode; `null` when browsing normally. */
  organizing: OrganizeTarget | null;
  /** Narrow windows hide the sidebar; this shows it as a drawer over the library. */
  navOpen: boolean;
  /** Folders and categories pinned to the sidebar, in pin order (persisted). */
  pinnedItems: PinnedItem[];
  /** The desktop sidebar is collapsed to its icon rail (persisted; ignored in drawer mode). */
  sidebarCollapsed: boolean;
  /** The library's Filters side panel is open. */
  filtersOpen: boolean;

  setView(view: AppView): void;
  setScope(scope: Scope): void;
  openLibraryWithFilters(filters: Filters, scope?: Scope): void;
  setQuery(query: string): void;
  setFilters(filters: Filters): void;
  setSort(sort: SortOrder): void;
  setLayout(layout: Layout): void;
  /** Select a document, optionally at a page, opening the overlay where there is no reader pane. */
  open(id: string | null, page?: number): void;
  setPage(page: number): void;
  closeReader(): void;
  setSelection(ids: string[]): void;
  toggleSelected(id: string): void;
  toggleInspector(): void;
  setTheme(theme: ThemePref): void;
  showToast(message: string, undoId?: string): void;
  dismissToast(): void;
  openSettings(section?: SettingsSection): void;
  closeSettings(): void;
  setManage(target: ManageTarget | null): void;
  openOrganizer(scope?: Scope, label?: string, documentIds?: string[]): void;
  closeOrganizer(): void;
  setNavOpen(open: boolean): void;
  setFiltersOpen(open: boolean): void;
  pinItem(item: PinnedItem): void;
  unpinItem(item: PinnedItem): void;
  togglePinItem(item: PinnedItem): void;
  setSidebarCollapsed(collapsed: boolean): void;
  toggleSidebarCollapsed(): void;
}

const THEME_KEY = 'folio.theme';
const PINNED_KEY = 'folio.pinnedItems';
const COLLAPSED_KEY = 'folio.sidebarCollapsed';

const samePin = (a: PinnedItem, b: PinnedItem) => a.kind === b.kind && a.id === b.id;

function storedPinned(): PinnedItem[] {
  try {
    const raw = localStorage.getItem(PINNED_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out: PinnedItem[] = [];
    for (const x of parsed) {
      if (!x || typeof x !== 'object') continue;
      const { kind, id } = x as { kind?: unknown; id?: unknown };
      if ((kind === 'folder' || kind === 'category') && typeof id === 'string' && id) {
        const item: PinnedItem = { kind, id };
        if (!out.some((p) => samePin(p, item))) out.push(item);
      }
    }
    return out;
  } catch {
    return [];
  }
}

function savePinned(items: PinnedItem[]): void {
  try {
    if (items.length === 0) localStorage.removeItem(PINNED_KEY);
    else localStorage.setItem(PINNED_KEY, JSON.stringify(items));
  } catch {
    // storage unavailable
  }
}

function storedCollapsed(): boolean {
  try {
    return localStorage.getItem(COLLAPSED_KEY) === 'true';
  } catch {
    return false;
  }
}

function saveCollapsed(collapsed: boolean): void {
  try {
    if (collapsed) localStorage.setItem(COLLAPSED_KEY, 'true');
    else localStorage.removeItem(COLLAPSED_KEY);
  } catch {
    // storage unavailable
  }
}

/** Library opens with the Filters panel docked, except in windows too narrow to dock it (it would be a drawer). */
export const NARROW_FILTERS = '(max-width: 900px)';
function initialFiltersOpen(): boolean {
  return !window.matchMedia?.(NARROW_FILTERS).matches;
}

function storedTheme(): ThemePref {
  try {
    const v = localStorage.getItem(THEME_KEY);
    return v === 'vellum' || v === 'slate' ? v : 'system';
  } catch {
    return 'system';
  }
}

export function resolveTheme(pref: ThemePref): 'vellum' | 'slate' {
  if (pref !== 'system') return pref;
  return window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'slate' : 'vellum';
}

/** Sets <html data-theme>. Called before first render and whenever the preference or OS changes. */
export function applyTheme(pref: ThemePref): void {
  document.documentElement.dataset.theme = resolveTheme(pref);
}

let toastSeq = 0;

export const useApp = create<AppState>()((set) => ({
  view: 'home',
  scope: { kind: 'library' },
  query: '',
  filters: emptyFilters(),
  sort: 'newest',
  sortByScope: {},
  layout: 'list',
  selectedId: null,
  page: 1,
  readerOpen: false,
  selection: [],
  inspectorOpen: true,
  theme: storedTheme(),
  toast: null,
  settings: null,
  manage: null,
  organizing: null,
  navOpen: false,
  pinnedItems: storedPinned(),
  sidebarCollapsed: storedCollapsed(),
  filtersOpen: initialFiltersOpen(),

  setView: (view) => set({ view, organizing: null, navOpen: false, readerOpen: false }),
  setScope: (scope) =>
    set((s) => ({
      view: 'library',
      scope,
      organizing: null,
      filters: emptyFilters(),
      selection: [],
      selectedId: null,
      readerOpen: false,
      page: 1,
      navOpen: false,
      sort: s.sortByScope[scopeKey(scope)] ?? defaultSortForScope(scope),
    })),
  openLibraryWithFilters: (filters, scope = { kind: 'library' }) =>
    set((s) => ({
      view: 'library',
      scope,
      organizing: null,
      filters,
      sort: s.sortByScope[scopeKey(scope)] ?? defaultSortForScope(scope),
      selection: [],
      selectedId: null,
      readerOpen: false,
      page: 1,
      navOpen: false,
    })),
  setQuery: (query) =>
    set((s) =>
      s.view === 'home' && query.trim().length > 0
        ? {
            query,
            view: 'library',
            scope: { kind: 'library' },
            organizing: null,
            sort: s.sortByScope['library'] ?? defaultSortForScope({ kind: 'library' }),
            selectedId: null,
            readerOpen: false,
          }
        : query.trim().length > 0 && s.organizing
          ? { query, organizing: null }
          : { query },
    ),
  setFilters: (filters) => set({ filters }),
  setSort: (sort) => set((s) => ({ sort, sortByScope: { ...s.sortByScope, [scopeKey(s.scope)]: sort } })),
  setLayout: (layout) =>
    set((s) => ({
      layout,
      view: 'library',
      organizing: null,
      readerOpen: false,
      // Split has no room for the docked panel; it would open as a drawer over the reader.
      filtersOpen: layout === 'split' ? false : s.filtersOpen,
    })),
  open: (id, page = 1) =>
    set((s) => ({
      selectedId: id,
      page,
      readerOpen: id !== null && (s.view === 'home' || s.organizing !== null || s.layout !== 'split' || !!window.matchMedia?.(NARROW_SPLIT).matches),
    })),
  setPage: (page) => set({ page }),
  closeReader: () => set({ readerOpen: false }),
  setSelection: (selection) => set({ selection }),
  toggleSelected: (id) =>
    set((s) => ({ selection: s.selection.includes(id) ? s.selection.filter((x) => x !== id) : [...s.selection, id] })),
  toggleInspector: () => set((s) => ({ inspectorOpen: !s.inspectorOpen })),
  setTheme: (theme) => {
    try {
      if (theme === 'system') localStorage.removeItem(THEME_KEY);
      else localStorage.setItem(THEME_KEY, theme);
    } catch {
      // storage unavailable: the override lasts for this session only
    }
    set({ theme });
  },
  showToast: (message, undoId) => set({ toast: { id: ++toastSeq, message, undoId } }),
  dismissToast: () => set({ toast: null }),
  openSettings: (section = 'general') => set({ settings: section }),
  closeSettings: () => set({ settings: null }),
  setManage: (manage) => set({ manage }),
  openOrganizer: (scope = { kind: 'inbox' }, label, documentIds) =>
    set((s) => {
      const ids = documentIds?.length ? [...documentIds] : undefined;
      const targetScope = ids ? s.scope : scope;
      return {
        view: 'library',
        scope: targetScope,
        organizing: { scope: targetScope, label, documentIds: ids },
        selection: [],
        readerOpen: false,
        navOpen: false,
      };
    }),
  closeOrganizer: () => set({ organizing: null }),
  setNavOpen: (navOpen) => set({ navOpen }),
  setFiltersOpen: (filtersOpen) => set({ filtersOpen }),
  pinItem: (item) =>
    set((s) => {
      if (s.pinnedItems.some((p) => samePin(p, item))) return s;
      const next = [...s.pinnedItems, { kind: item.kind, id: item.id }];
      savePinned(next);
      return { pinnedItems: next };
    }),
  unpinItem: (item) =>
    set((s) => {
      if (!s.pinnedItems.some((p) => samePin(p, item))) return s;
      const next = s.pinnedItems.filter((p) => !samePin(p, item));
      savePinned(next);
      return { pinnedItems: next };
    }),
  togglePinItem: (item) =>
    set((s) => {
      const next = s.pinnedItems.some((p) => samePin(p, item))
        ? s.pinnedItems.filter((p) => !samePin(p, item))
        : [...s.pinnedItems, { kind: item.kind, id: item.id }];
      savePinned(next);
      return { pinnedItems: next };
    }),
  setSidebarCollapsed: (sidebarCollapsed) => {
    saveCollapsed(sidebarCollapsed);
    set({ sidebarCollapsed });
  },
  toggleSidebarCollapsed: () =>
    set((s) => {
      const sidebarCollapsed = !s.sidebarCollapsed;
      saveCollapsed(sidebarCollapsed);
      return { sidebarCollapsed };
    }),
}));
