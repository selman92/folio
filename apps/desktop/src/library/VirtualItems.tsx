import { useVirtualizer } from '@tanstack/react-virtual';
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode, type RefObject } from 'react';

/** Content width of an element, kept current with a ResizeObserver. */
function useWidth(ref: RefObject<HTMLElement | null>): number {
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    setWidth(el.clientWidth);
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => setWidth(el.clientWidth));
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref]);
  return width;
}

interface Props {
  count: number;
  /** Grid mode: as many columns as fit at this minimum item width. Omit for a one-column list. */
  minItemWidth?: number;
  /** Fixed row height in px (or from the item width in a grid), so scrolling never reflows (plan §08). */
  rowHeight: number | ((itemWidth: number) => number);
  /** Space between rows in px. */
  rowGap?: number;
  /** Space between columns in px. */
  columnGap?: number;
  label: string;
  className?: string;
  /** Rendered above the rows inside the scroller, e.g. a sticky table head. */
  header?: ReactNode;
  /** Index that holds the tab stop before the user moves focus (e.g. the open document). */
  initialIndex?: number;
  hasMore?: boolean;
  loadMore?: () => void;
  /** Render one item. Put `data-focus` and `tabIndex` on its main control (roving tab stop). */
  renderItem: (index: number, tabIndex: 0 | -1) => ReactNode;
  /** Runs before arrow navigation; call preventDefault to handle the key yourself. */
  onItemKeyDown?: (e: KeyboardEvent, index: number) => void;
  /** After arrow keys moved focus (Shift+arrow extends a selection here). */
  onFocusMove?: (to: number, from: number, e: KeyboardEvent) => void;
  /** Right-click on an item. */
  onItemContextMenu?: (e: MouseEvent, index: number) => void;
}

/**
 * Virtualised list or grid with a roving tab stop: Tab enters at one item, arrow keys move
 * (left/right only in a grid), Home/End jump. Only visible rows plus a small overscan render.
 */
export function VirtualItems({
  count, minItemWidth, rowHeight: rowHeightProp, rowGap = 0, columnGap = 0, label, className = '', header, initialIndex = 0,
  hasMore = false, loadMore, renderItem, onItemKeyDown, onFocusMove, onItemContextMenu,
}: Props) {
  const scroller = useRef<HTMLDivElement>(null);
  const inner = useRef<HTMLDivElement>(null);
  const [margin, setMargin] = useState(0);
  const [active, setActive] = useState<number | null>(null);
  const pending = useRef<number | null>(null);
  const width = useWidth(inner);
  const columns = minItemWidth ? Math.max(1, Math.floor((width + columnGap) / (minItemWidth + columnGap))) : 1;
  const itemWidth = (width - columnGap * (columns - 1)) / columns;
  const rowHeight = Math.round(typeof rowHeightProp === 'function' ? rowHeightProp(itemWidth) : rowHeightProp);
  const rows = Math.ceil(count / columns);

  useLayoutEffect(() => setMargin(inner.current?.offsetTop ?? 0), [header]);

  const virtualizer = useVirtualizer({
    count: rows,
    getScrollElement: () => scroller.current,
    estimateSize: () => rowHeight,
    gap: rowGap,
    overscan: 4,
    scrollMargin: margin,
  });
  const items = virtualizer.getVirtualItems();
  const lastRow = items[items.length - 1]?.index ?? -1;
  const stop = Math.min(active ?? initialIndex, count - 1);

  // Row height depends on width in the grid; re-measure when it changes.
  useEffect(() => virtualizer.measure(), [virtualizer, rowHeight, columns]);

  useEffect(() => {
    if (hasMore && lastRow >= rows - 1) loadMore?.();
  }, [hasMore, lastRow, rows, loadMore]);

  // The focused item went away (its row was the last and the document left the view): focus
  // stays at the same place in the list instead of dropping to the page.
  const focused = useRef<HTMLElement | null>(null);
  useEffect(() => {
    const el = focused.current;
    if (!el || el.isConnected) return;
    focused.current = null;
    if (count > 0 && (!document.activeElement || document.activeElement === document.body)) {
      pending.current = Math.min(active ?? initialIndex, count - 1);
    }
  });

  // Focus the item arrow keys moved to, once its row has rendered.
  useEffect(() => {
    if (pending.current === null) return;
    const el = scroller.current?.querySelector<HTMLElement>(`[data-index="${pending.current}"] [data-focus]`);
    if (el) {
      el.focus({ preventScroll: true });
      pending.current = null;
    }
  });

  const onKeyDown = (e: KeyboardEvent) => {
    const el = (e.target as HTMLElement).closest<HTMLElement>('[data-index]');
    if (!el) return;
    const from = Number(el.dataset.index);
    onItemKeyDown?.(e, from);
    if (e.defaultPrevented || e.altKey) return;
    const step: Record<string, number> = {
      ArrowDown: columns,
      ArrowUp: -columns,
      ...(columns > 1 ? { ArrowRight: 1, ArrowLeft: -1 } : {}),
      Home: -count,
      End: count,
    };
    if (!(e.key in step)) return;
    e.preventDefault();
    const to = Math.max(0, Math.min(count - 1, from + step[e.key]));
    pending.current = to;
    setActive(to);
    virtualizer.scrollToIndex(Math.floor(to / columns));
    onFocusMove?.(to, from, e);
  };

  return (
    <div
      ref={scroller}
      className={`lib-scroll ${className}`}
      onKeyDown={onKeyDown}
      onContextMenu={(e) => {
        const el = (e.target as HTMLElement).closest<HTMLElement>('[data-index]');
        if (!el || !onItemContextMenu) return;
        e.preventDefault();
        // The right-clicked item takes focus, so the menu hands it back there when it closes.
        el.querySelector<HTMLElement>('[data-focus]')?.focus({ preventScroll: true });
        onItemContextMenu(e, Number(el.dataset.index));
      }}
      onFocus={(e) => {
        const i = (e.target as HTMLElement).closest<HTMLElement>('[data-index]')?.dataset.index;
        if (i !== undefined) setActive(Number(i));
        focused.current = e.target as HTMLElement;
      }}
    >
      {header}
      <div
        ref={inner}
        role="list"
        aria-label={label}
        style={{ position: 'relative', height: virtualizer.getTotalSize() }}
      >
        {items.map((row) => (
          <div
            key={row.key}
            role="presentation"
            className="lib-vrow"
            style={{
              height: rowHeight,
              transform: `translateY(${row.start - margin}px)`,
              gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`,
              columnGap,
            }}
          >
            {Array.from({ length: Math.min(columns, count - row.index * columns) }, (_, c) => {
              const i = row.index * columns + c;
              return (
                <div key={i} role="listitem" data-index={i} className="lib-vitem">
                  {renderItem(i, i === stop ? 0 : -1)}
                </div>
              );
            })}
          </div>
        ))}
      </div>
    </div>
  );
}
