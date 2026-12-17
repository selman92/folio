import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent } from 'react';
import { useApp, useMedia } from '../app/state';
import { emptyFilters, useCatalog, useClient, useSidebar, type DocumentRecord, type SearchHit, type SortOrder } from '../client';
import { InboxIntake } from '../inbox/InboxIntake';
import { requestImport } from '../import/actions';
import { useQuickImport } from '../import/quickImport';
import { AddMenu } from '../shell/Topbar';
import { Button, ContextMenu, Logo, isTyping, modalOpen, type ContextMenuItem } from '../ui';
import { bulkChange, exportDocuments, toggleStar, trashOrRestore, viewOrder } from './actions';
import { BatchBar } from './BatchBar';
import { FilterPanel } from './FilterPanel';
import { useDocumentPages, useSearchPages } from './data';
import { hasFilters } from './filters';
import { GalleryCard, HitCard, SplitRow, TableHead, TableRow, type ItemProps } from './items';
import { LibraryHead, scopeTitle } from './LibraryHead';
import { clickSelection, rangeBetween } from './selection';
import { VirtualItems } from './VirtualItems';
import './library.css';

/** Split rows (browse / hit), table rows and gallery search hits have fixed heights. */
const SPLIT_ROW = 94;
const SPLIT_HIT = 138;
const TABLE_ROW = 62;
const HIT_CARD = 102;
/** Below this width the Filters panel slides over Gallery and List instead of docking beside them. */
const NARROW_FILTERS = '(max-width: 900px)';
/** Gallery card: cover at the mockup's 1.22 aspect plus two lines of info. */
const cardHeight = (w: number) => w / 1.22 + 62;

/** The library region: header, the current view (or search results), batch bar and empty states. */
export function LibraryView() {
  const client = useClient();
  const catalog = useCatalog();
  const { data: sidebar } = useSidebar();
  const scope = useApp((s) => s.scope);
  const filters = useApp((s) => s.filters);
  const sort = useApp((s) => s.sort);
  const setSort = useApp((s) => s.setSort);
  const query = useApp((s) => s.query);
  const layout = useApp((s) => s.layout);
  const selectedId = useApp((s) => s.selectedId);
  const selection = useApp((s) => s.selection);
  const setSelection = useApp((s) => s.setSelection);
  const openOrganizer = useApp((s) => s.openOrganizer);
  const open = useApp((s) => s.open);
  const filtersOpen = useApp((s) => s.filtersOpen);
  const narrow = useMedia(NARROW_FILTERS);
  const [searchSort, setSearchSort] = useState<SortOrder>('relevance');
  const [menu, setMenu] = useState<{ index: number; x: number; y: number } | null>(null);
  const [selectingAll, setSelectingAll] = useState(false);
  const anchor = useRef<string | null>(null);
  const selectAllSeq = useRef(0);

  const text = query.trim();
  const searching = text.length > 0;
  const list = useDocumentPages({ scope, filters, sort }, !searching);
  const search = useSearchPages(text, { scope, filters, sort: searchSort });

  const hits: SearchHit[] | undefined = searching ? search.data?.pages.flatMap((p) => p.hits) : undefined;
  const docs: DocumentRecord[] = hits ? hits.map((h) => h.document) : searching ? [] : (list.data?.pages.flatMap((p) => p.items) ?? []);
  const ids = docs.map((d) => d.id);
  const first = searching ? search.data?.pages[0] : list.data?.pages[0];
  const total = first?.total;
  const page = searching ? search : list;
  const inTrash = scope.kind === 'trash';
  useEffect(() => {
    viewOrder.ids = ids;
    return () => void (viewOrder.ids = []);
  });

  // A new view of the library starts with an empty selection.
  useEffect(() => {
    selectAllSeq.current += 1;
    setSelectingAll(false);
    setSelection([]);
  }, [scope, filters, text, setSelection]);

  const selectedSet = useMemo(() => new Set(selection), [selection]);
  const idsRef = useRef(ids);
  idsRef.current = ids;

  const allSelected =
    total !== undefined && total > 0
      ? selection.length >= total
      : ids.length > 0 && ids.every((id) => selectedSet.has(id));
  const someSelected = selection.length > 0;

  const selectAllMatching = useCallback(async () => {
    const loadedIds = idsRef.current;
    if (loadedIds.length === 0) return;
    if (!page.hasNextPage) {
      setSelection(loadedIds);
      return;
    }
    const seq = ++selectAllSeq.current;
    setSelection(loadedIds);
    setSelectingAll(true);
    try {
      const seenIds = new Set<string>();
      const seenCursors = new Set<string>();
      const collected: string[] = [];
      let cursor: string | null = null;
      do {
        if (cursor) {
          if (seenCursors.has(cursor)) break;
          seenCursors.add(cursor);
        }
        const before = collected.length;
        if (searching) {
          const res = await client.search({
            scope,
            filters,
            sort: searchSort,
            text,
            cursor: cursor ?? undefined,
            limit: 200,
            requestId: crypto.randomUUID(),
          });
          if (seq !== selectAllSeq.current) return;
          for (const h of res.hits) {
            if (!seenIds.has(h.document.id)) {
              seenIds.add(h.document.id);
              collected.push(h.document.id);
            }
          }
          cursor = res.nextCursor;
        } else {
          const res = await client.listDocuments({
            scope,
            filters,
            sort,
            cursor: cursor ?? undefined,
            limit: 200,
          });
          if (seq !== selectAllSeq.current) return;
          for (const d of res.items) {
            if (!seenIds.has(d.id)) {
              seenIds.add(d.id);
              collected.push(d.id);
            }
          }
          cursor = res.nextCursor;
        }
        if (collected.length === before) break;
      } while (cursor);
      if (seq === selectAllSeq.current) setSelection(collected);
    } finally {
      if (seq === selectAllSeq.current) setSelectingAll(false);
    }
  }, [client, filters, page.hasNextPage, scope, searchSort, searching, setSelection, sort, text]);

  const toggleSelectAll = useCallback(() => {
    selectAllSeq.current += 1;
    setSelectingAll(false);
    if (allSelected) setSelection([]);
    else void selectAllMatching();
  }, [allSelected, selectAllMatching, setSelection]);

  // Ctrl/Cmd+A selects all matching documents anywhere in the library view.
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey || e.key.toLowerCase() !== 'a') return;
      if (modalOpen() || isTyping(e.target) || ids.length === 0) return;
      e.preventDefault();
      void selectAllMatching();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [ids.length, selectAllMatching]);

  const inboxProcessing = useQuickImport((s) => s.items.some((it) => it.folderId === null));

  // Split always shows a document from the view: the first one (the best hit while searching)
  // whenever the open one is not in it. Not while a refetch runs: a cached view may predate a
  // document just created and opened (scan, receipt), which the refetch brings in. Nor for one
  // opened from elsewhere that may sit on a page not loaded yet; one seen here and gone has left.
  // In an empty view, clear selectedId so a document from another scope never lingers in the reader.
  // While quick-importing into Inbox with no document open yet, hold auto-select so the live tray stays wide.
  const seen = useRef<string | null>(null);
  if (selectedId && ids.includes(selectedId)) seen.current = selectedId;
  const unloaded = !!selectedId && selectedId !== seen.current && !!page.hasNextPage;
  const settled = searching ? search.settled : list.isSuccess && !list.isPlaceholderData;
  const holdInboxAutoSelect = scope.kind === 'inbox' && selectedId === null && inboxProcessing;
  const fallback =
    settled && !page.isFetching && !unloaded && !holdInboxAutoSelect && !ids.includes(selectedId ?? '')
      ? (hits?.[0] ?? { document: docs[0], page: 1 })
      : undefined;
  // Selects without opening: at narrow widths that would pop the overlay unasked.
  useEffect(() => {
    if (layout !== 'split' || !settled || page.isFetching || unloaded) return;
    if (fallback?.document) useApp.setState({ selectedId: fallback.document.id, page: fallback.page ?? 1 });
    else if (ids.length === 0 && selectedId !== null) useApp.setState({ selectedId: null, page: 1 });
  }, [layout, settled, page.isFetching, unloaded, fallback?.document?.id, fallback?.page, ids.length, selectedId]);

  const openDoc = (index: number) => open(ids[index], hits?.[index]?.page ?? 1);

  const onOpen = (index: number) => (e: MouseEvent) => {
    const id = ids[index];
    const next = clickSelection(ids, selection, anchor.current, id, { range: e.shiftKey, toggle: e.ctrlKey || e.metaKey });
    anchor.current = next?.anchor ?? id;
    if (next) setSelection(next.selection);
    else openDoc(index);
  };

  const onSelect = (index: number) => (range: boolean) => {
    const next = clickSelection(ids, selection, anchor.current, ids[index], { range, toggle: !range })!;
    anchor.current = next.anchor;
    setSelection(next.selection);
  };

  const onItemKeyDown = (e: KeyboardEvent, index: number) => {
    const mod = e.ctrlKey || e.metaKey;
    if (e.key === 'Delete' || (e.key === 'Backspace' && e.metaKey)) {
      if (inTrash) return;
      e.preventDefault();
      void trashOrRestore(client, selection.length ? selection : [ids[index]], false);
    } else if (mod && e.key.toLowerCase() === 'a') {
      e.preventDefault();
      void selectAllMatching();
    } else if (mod && e.key === ' ') {
      e.preventDefault();
      onSelect(index)(false);
    } else if (e.key === 'ContextMenu' || (e.key === 'F10' && e.shiftKey)) {
      e.preventDefault();
      const r = (e.target as HTMLElement).getBoundingClientRect();
      setMenu({ index, x: r.left + 24, y: r.bottom - 8 });
    }
  };

  /** Right-click menu: acts on the selection when the document is in it, else on the document. */
  const menuItems = (index: number): ContextMenuItem[] => {
    const doc = docs[index];
    const targets = selection.includes(doc.id) ? selection : [doc.id];
    const openItem = { id: 'open', label: 'Open', onSelect: () => openDoc(index) };
    if (inTrash) {
      return [
        openItem,
        { id: 'restore', label: 'Restore', icon: 'check', onSelect: () => void trashOrRestore(client, targets, true) },
        {
          id: 'select-all',
          label: allSelected ? 'Deselect all' : total ? `Select all (${total})` : 'Select all',
          icon: 'check',
          onSelect: toggleSelectAll,
        },
      ];
    }
    const starred = docs.filter((d) => targets.includes(d.id)).every((d) => d.starred);
    // Move and Add tag reuse the batch bar's pickers: select the document, then open the picker.
    const pick = (batch: string) => () => {
      if (!selection.includes(doc.id)) setSelection([doc.id]);
      requestAnimationFrame(() => document.querySelector<HTMLElement>(`.lib-batch [data-batch="${batch}"]`)?.click());
    };
    return [
      openItem,
      {
        id: 'star',
        label: starred ? 'Unstar' : 'Star',
        icon: 'star',
        onSelect: () =>
          void (targets.length === 1
            ? toggleStar(client, doc)
            : bulkChange(client, targets, [{ op: 'setStarred', starred: !starred }], (n) => (starred ? `Removed star from ${n}` : `Starred ${n}`))),
      },
      { id: 'move', label: 'Move…', icon: 'folder', onSelect: pick('move') },
      { id: 'tag', label: 'Add tag…', icon: 'tag', onSelect: pick('tag') },
      {
        id: 'organize',
        label: 'Organize with AI',
        icon: 'spark',
        onSelect: () => openOrganizer(scope, undefined, targets),
      },
      { id: 'export', label: 'Export…', icon: 'download', onSelect: () => void exportDocuments(client, targets) },
      {
        id: 'select-all',
        label: allSelected ? 'Deselect all' : total ? `Select all (${total})` : 'Select all',
        icon: 'check',
        onSelect: toggleSelectAll,
      },
      { kind: 'separator', id: 'sep' },
      { id: 'trash', label: 'Move to Trash', icon: 'trash', danger: true, onSelect: () => void trashOrRestore(client, targets, false) },
    ];
  };

  const onFocusMove = (to: number, from: number, e: KeyboardEvent) => {
    if (e.shiftKey) {
      anchor.current ??= ids[from];
      setSelection(rangeBetween(ids, anchor.current, ids[to]));
    } else {
      anchor.current = ids[to];
    }
  };

  const item = (index: number, tabIndex: 0 | -1): ItemProps => {
    const doc = docs[index];
    return {
      doc,
      hit: hits?.[index],
      catalog,
      tabIndex,
      current: doc.id === selectedId,
      selected: selectedSet.has(doc.id),
      onOpen: onOpen(index),
      onSelect: onSelect(index),
      onStar: () => void toggleStar(client, doc),
    };
  };

  const announce = !settled
    ? ''
    : searching
      ? `${total ?? 0} ${total === 1 ? 'result' : 'results'} for ${text}`
      : `${total ?? 0} ${total === 1 ? 'document' : 'documents'} in ${scopeTitle(scope, catalog)}`;

  const shared = {
    count: docs.length,
    label: searching ? 'Search results' : 'Documents',
    initialIndex: Math.max(0, ids.indexOf(selectedId ?? '')),
    hasMore: !!page.hasNextPage && !page.isFetchingNextPage,
    loadMore: () => void page.fetchNextPage(),
    onItemKeyDown,
    onFocusMove,
    onItemContextMenu: (e: MouseEvent, index: number) => setMenu({ index, x: e.clientX, y: e.clientY }),
  };

  const showInboxEmptyHero = !searching && !hasFilters(filters) && scope.kind === 'inbox' && settled && total === 0;

  let body;
  if (!searching && !hasFilters(filters) && scope.kind === 'library' && sidebar?.status.documentCount === 0) {
    body = <FirstRun />;
  } else if (showInboxEmptyHero) {
    body = null;
  } else if (settled && total === 0) {
    body = searching ? (
      <NoResults text={text} outside={first && 'matchesOutsideScope' in first ? first.matchesOutsideScope : 0} pending={first && 'pendingPages' in first ? first.pendingPages : 0} />
    ) : (
      <EmptyScope />
    );
  } else if (layout === 'gallery') {
    body = searching ? (
      <VirtualItems key="hits" {...shared} className="lib-scroll-wide" rowHeight={HIT_CARD} rowGap={8} renderItem={(i, t) => <HitCard {...item(i, t)} />} />
    ) : (
      <VirtualItems key="grid" {...shared} className="lib-scroll-wide" minItemWidth={215} columnGap={18} rowGap={22} rowHeight={cardHeight} renderItem={(i, t) => <GalleryCard {...item(i, t)} />} />
    );
  } else if (layout === 'list') {
    body = (
      <VirtualItems
        {...shared}
        className="lib-scroll-wide lib-table"
        header={
          <TableHead
            allSelected={allSelected}
            someSelected={someSelected}
            disabled={ids.length === 0 || selectingAll}
            onToggleAll={toggleSelectAll}
          />
        }
        rowHeight={TABLE_ROW}
        renderItem={(i, t) => <TableRow {...item(i, t)} />}
      />
    );
  } else {
    body = (
      <VirtualItems key={searching ? 'hits' : 'rows'} {...shared} className="lib-scroll-split" rowHeight={searching ? SPLIT_HIT : SPLIT_ROW} rowGap={2} renderItem={(i, t) => <SplitRow {...item(i, t)} />} />
    );
  }

  const searchMeta = searching && first && 'pendingPages' in first ? first : undefined;
  return (
    <div className={`lib lib-${layout}`} data-selecting={selection.length > 0 || undefined}>
      <div className="lib-col">
        <LibraryHead
          catalog={catalog}
          count={total}
          searching={searching}
          sort={searching ? searchSort : sort}
          onSort={searching ? setSearchSort : setSort}
        />
        {searchMeta && total !== 0 && <SearchNotes outside={searchMeta.matchesOutsideScope} pending={searchMeta.pendingPages} />}
        {!searching && !hasFilters(filters) && <InboxIntake emptyInbox={showInboxEmptyHero} />}
        {body}
        <p className="sr-only" role="status" aria-live="polite">{announce}</p>
        {selection.length > 0 && (
          <BatchBar
            docs={docs.filter((d) => selectedSet.has(d.id))}
            selectedIds={selection}
            totalCount={total}
            selectingAll={selectingAll}
            onSelectAll={() => void selectAllMatching()}
            inTrash={inTrash}
          />
        )}
      </div>
      {menu && docs[menu.index] && (
        <ContextMenu label={`${docs[menu.index].title} actions`} x={menu.x} y={menu.y} items={menuItems(menu.index)} onClose={() => setMenu(null)} />
      )}
      {filtersOpen && <FilterPanel catalog={catalog} drawer={layout === 'split' || narrow} />}
    </div>
  );
}

function SearchEverywhere({ outside }: { outside: number }) {
  const setScope = useApp((s) => s.setScope);
  return (
    <button type="button" className="lib-link" onClick={() => setScope({ kind: 'library' })}>
      Search everywhere ({outside} more)
    </button>
  );
}

/** Quiet notes above results: hidden matches outside the scope, pages still being indexed. */
function SearchNotes({ outside, pending }: { outside: number; pending: number }) {
  const scope = useApp((s) => s.scope);
  const filtered = hasFilters(useApp((s) => s.filters));
  if (!pending && !(outside > 0 && (scope.kind !== 'library' || filtered))) return null;
  return (
    <div className="lib-notes">
      {pending > 0 && <span>Still indexing {pending} {pending === 1 ? 'page' : 'pages'}; results may grow.</span>}
      {outside > 0 && <SearchEverywhere outside={outside} />}
    </div>
  );
}

function NoResults({ text, outside, pending }: { text: string; outside: number; pending: number }) {
  return (
    <div className="lib-empty">
      <p className="lib-empty-title">No matches for “{text}”</p>
      <p className="lib-empty-text">
        {pending > 0
          ? `Still indexing ${pending} ${pending === 1 ? 'page' : 'pages'}`
          : 'Try fewer words, part of a word, or a reference number.'}
      </p>
      {outside > 0 && <SearchEverywhere outside={outside} />}
    </div>
  );
}

const EMPTY_SCOPE: Record<string, string> = {
  inbox: 'New imports wait here until you file them.',
  starred: 'Star a document to keep it one click away.',
  recent: 'Documents you add appear here for a few days.',
  other: 'Select documents and use Move or Add person to add them here.',
};

function EmptyScope() {
  const scope = useApp((s) => s.scope);
  const filters = useApp((s) => s.filters);
  const setFilters = useApp((s) => s.setFilters);
  const filtered = hasFilters(filters);
  const trash = !filtered && scope.kind === 'trash';
  const text = filtered ? 'No documents match these filters.' : trash ? null : (EMPTY_SCOPE[scope.kind] ?? EMPTY_SCOPE.other);
  return (
    <div className="lib-empty">
      <p className="lib-empty-title">{filtered ? 'No matching documents' : trash ? 'Trash is empty' : 'Nothing here yet'}</p>
      {text && <p className="lib-empty-text">{text}</p>}
      {filtered && (
        <Button onClick={() => setFilters(emptyFilters())}>
          Clear filters
        </Button>
      )}
    </div>
  );
}

/** First run: an empty library invites a folder drop (import lands in a later wave). */
function FirstRun() {
  return (
    <div className="lib-empty lib-first">
      <div className="lib-drop">
        <Logo size={30} />
        <p className="lib-empty-title">Start your library</p>
        <p className="lib-empty-text">
          Drop a folder or files anywhere in this window.
        </p>
        <div className="flex">
          <AddMenu />
          <Button icon="scan" onClick={() => requestImport('scan')}>Scan</Button>
        </div>
      </div>
    </div>
  );
}
