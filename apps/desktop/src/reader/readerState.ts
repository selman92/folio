import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import type { Evidence } from '../client';

/**
 * Zoom mode:
 * - `number`: multiple of the default reading size (fit-page for standard pages; comfortable 460px width for tall receipts)
 * - `'width'`: fill the reading well's full width
 * - `'page'`: fit the entire page height into the reading well (overview mode for tall receipts)
 */
export type Zoom = number | 'width' | 'page';
export const ZOOM_STEPS = [0.5, 0.75, 1, 1.25, 1.5, 2, 3];
export type ReaderMode = 'image' | 'receipt' | 'text';

export interface ReaderView {
  page: number;
  zoom: Zoom;
  mode?: ReaderMode;
}

interface ReaderState {
  /** Last page, zoom and view mode per document revision. */
  views: Record<string, ReaderView>;
  /** Evidence the review panel is showing, drawn on the page by the reader. */
  evidence: { documentId: string; items: Evidence[] } | null;
  remember(revisionId: string, view: Partial<ReaderView>): void;
  setEvidence(evidence: ReaderState['evidence']): void;
}

const KEEP = 200; // ponytail: plain LRU by insertion order; move to the catalog if per-device history matters

export const useReader = create<ReaderState>()(
  persist(
    (set) => ({
      views: {},
      evidence: null,
      remember: (revisionId, view) =>
        set((s) => {
          const { [revisionId]: prev, ...rest } = s.views;
          const entries = Object.entries(rest).slice(-(KEEP - 1));
          return { views: { ...Object.fromEntries(entries), [revisionId]: { ...(prev ?? { page: 1, zoom: 1 }), ...view } } };
        }),
      setEvidence: (evidence) => set({ evidence }),
    }),
    { name: 'folio.reader', partialize: (s) => ({ views: s.views }) },
  ),
);

/** The next zoom step in `dir` from `current` (a multiple of the default reading size). */
export function nextZoom(current: number, dir: 1 | -1): number {
  return dir > 0
    ? (ZOOM_STEPS.find((z) => z > current + 0.01) ?? ZOOM_STEPS[ZOOM_STEPS.length - 1])
    : ([...ZOOM_STEPS].reverse().find((z) => z < current - 0.01) ?? ZOOM_STEPS[0]);
}
