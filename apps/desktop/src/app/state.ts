import { create } from 'zustand';
import { emptyFilters } from '../client/DocumentClient';
import type { CatalogKind, Filters, Scope, SortOrder } from '../client/generated';

/** View arrangement; independent of theme. */
export type Layout = 'split' | 'gallery' | 'list';
/** `system` follows prefers-color-scheme; the others are manual overrides. */
export type ThemePref = 'system' | 'vellum' | 'slate';

/** At this width the split view hides its reader and opens documents as an overlay instead. */
export const NARROW_SPLIT = '(max-width: 820px)';

/** Settings dialog sections (track K may reorder; add here so every opener can target one). */
export type SettingsSection = 'general' | 'import' | 'ai' | 'backup' | 'mail' | 'telegram';

/** The catalog entity the manage dialog (rename, merge, delete) is open for. */
export interface ManageTarget {
  kind: CatalogKind;
  id: string;
  /** Optional initial step when opened from a context menu action. */
  step?: 'edit' | 'merge' | 'delete';
}

export interface Toast {
  id: number;
  message: string;
  /** Shows an Undo button that calls `client.undo(undoId)`. */
  undoId?: string;
}

export interface AppState {
  scope: Scope;
  query: string;
  /** Facet constraints shown as removable chips. */
  filters: Filters;
  sort: SortOrder;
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
  /** Narrow windows hide the sidebar; this shows it as a drawer over the library. */
  navOpen: boolean;
  /** IDs of parent folders currently collapsed in the sidebar tree. */
  collapsedFolders: string[];

  setScope(scope: Scope): void;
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
  setNavOpen(open: boolean): void;
  toggleFolderCollapsed(id: string): void;
  expandFolders(ids: string[]): void;
}

const THEME_KEY = 'folio.theme';
const COLLAPSED_KEY = 'folio.collapsedFolders';

function storedCollapsed(): string[] {
  try {
    const raw = localStorage.getItem(COLLAPSED_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

function saveCollapsed(ids: string[]): void {
  try {
    if (ids.length === 0) localStorage.removeItem(COLLAPSED_KEY);
    else localStorage.setItem(COLLAPSED_KEY, JSON.stringify(ids));
  } catch {
    // storage unavailable
  }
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
  scope: { kind: 'library' },
  query: '',
  filters: emptyFilters(),
  sort: 'newest',
  layout: 'split',
  selectedId: null,
  page: 1,
  readerOpen: false,
  selection: [],
  inspectorOpen: true,
  theme: storedTheme(),
  toast: null,
  settings: null,
  manage: null,
  navOpen: false,
  collapsedFolders: storedCollapsed(),

  setScope: (scope) => set({ scope, filters: emptyFilters(), selection: [], selectedId: null, readerOpen: false, page: 1, navOpen: false }),
  setQuery: (query) => set({ query }),
  setFilters: (filters) => set({ filters }),
  setSort: (sort) => set({ sort }),
  setLayout: (layout) => set({ layout, readerOpen: false }),
  open: (id, page = 1) =>
    set((s) => ({ selectedId: id, page, readerOpen: id !== null && (s.layout !== 'split' || !!window.matchMedia?.(NARROW_SPLIT).matches) })),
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
  setNavOpen: (navOpen) => set({ navOpen }),
  toggleFolderCollapsed: (id) =>
    set((s) => {
      const next = s.collapsedFolders.includes(id)
        ? s.collapsedFolders.filter((x) => x !== id)
        : [...s.collapsedFolders, id];
      saveCollapsed(next);
      return { collapsedFolders: next };
    }),
  expandFolders: (ids) =>
    set((s) => {
      if (ids.length === 0 || !ids.some((id) => s.collapsedFolders.includes(id))) return s;
      const next = s.collapsedFolders.filter((x) => !ids.includes(x));
      saveCollapsed(next);
      return { collapsedFolders: next };
    }),
}));
