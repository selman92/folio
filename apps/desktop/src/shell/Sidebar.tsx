import { useQuery } from '@tanstack/react-query';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type MouseEvent, type ReactNode, type RefObject } from 'react';
import { NARROW_NAV, useApp, useMedia, type PinnedItem } from '../app/state';
import {
  emptyFilters,
  isFolioError,
  queryKeys,
  useClient,
  useFilterFacets,
  useHomeSummary,
  useSidebar,
  type CatalogKind,
  type Category,
  type Folder,
  type JobProgress,
  type Scope,
} from '../client';
import { pickAndPreview } from '../import/actions';
import { exportDocuments, saveCurrentView } from '../library/actions';
import { hasFilters, viewFilters } from '../library/filters';
import { NameInput, togglePinWithToast } from '../library/LibraryHead';
import { personLabel } from '../manage/EntityDialog';
import { openCatalogList } from '../manage/ManageHost';
import { Avatar, ContextMenu, FolderIcon, Icon, IconButton, Logo, NavIcon, type ContextMenuItem } from '../ui';
import './shell.css';

const scopeKey = (s: Scope) => ('id' in s ? `${s.kind}:${s.id}` : s.kind);
/** Above this many folders + categories the pin picker shows a search field. */
const PICKER_SEARCH_MIN = 8;
const LIBRARY_FACETS = { scope: { kind: 'library' } as Scope, filters: emptyFilters() };

type Lead = ReactNode;
type PinnedEntry = { kind: 'folder'; folder: Folder } | { kind: 'category'; category: Category };
interface NavOpts {
  /** Roving-tabindex key; defaults to the scope key. */
  key: string;
  label: string;
  lead: Lead;
  active: boolean;
  onClick: () => void;
  badge?: number;
  tone?: 'alert' | 'warn';
  /** Tooltip / accessible name override for the icon rail. */
  title?: string;
}

/**
 * Concept B sidebar: core destinations, live queues, pinned folders and categories, saved views
 * and people. Collapses to a 56px icon rail on desktop; the narrow-window drawer is always full.
 */
export function Sidebar() {
  const client = useClient();
  const { data } = useSidebar();
  const { data: home } = useHomeSummary();
  const { data: facets } = useFilterFacets(LIBRARY_FACETS);
  const view = useApp((s) => s.view);
  const setView = useApp((s) => s.setView);
  const scope = useApp((s) => s.scope);
  const current = scopeKey(scope);
  const setScope = useApp((s) => s.setScope);
  const filters = useApp((s) => s.filters);
  const openLibraryWithFilters = useApp((s) => s.openLibraryWithFilters);
  const setManage = useApp((s) => s.setManage);
  const openOrganizer = useApp((s) => s.openOrganizer);
  const showToast = useApp((s) => s.showToast);
  const pinnedItems = useApp((s) => s.pinnedItems);
  const unpinItem = useApp((s) => s.unpinItem);
  const sidebarCollapsed = useApp((s) => s.sidebarCollapsed);
  const toggleSidebarCollapsed = useApp((s) => s.toggleSidebarCollapsed);
  const drawerMode = useMedia(NARROW_NAV);
  const collapsed = sidebarCollapsed && !drawerMode;

  const [naming, setNaming] = useState<'view' | 'person' | null>(null);
  const [subfolderOf, setSubfolderOf] = useState<string | null>(null);
  const [renamingFolderId, setRenamingFolderId] = useState<string | null>(null);
  const [renamingCategoryId, setRenamingCategoryId] = useState<string | null>(null);
  const [menu, setMenu] = useState<{ folder: Folder; x: number; y: number } | null>(null);
  const [categoryMenu, setCategoryMenu] = useState<{ category: Category; x: number; y: number } | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const pinAddRef = useRef<HTMLButtonElement>(null);
  const navWrapRef = useRef<HTMLDivElement>(null);
  const [pill, setPill] = useState<{ top: number; height: number } | null>(null);
  const viewable = hasFilters(viewFilters(scope, filters));

  const folders = useMemo(() => data?.folders ?? [], [data?.folders]);
  const categories = useMemo(() => data?.categories ?? [], [data?.categories]);
  const people = data?.people ?? [];
  const savedViews = data?.savedViews ?? [];

  // Live queues: never shown with made-up numbers.
  const unfiledCount = home?.unfiledCount ?? facets?.unfiledCount;
  const uncategorizedCount = facets?.uncategorizedCount ?? 0;
  const flaggedDocs = home?.attention?.totalFlaggedDocs ?? 0;
  const failedJobs = data?.status.failedJobs ?? 0;
  const attentionCount = flaggedDocs > 0 ? flaggedDocs : failedJobs;

  const inLibraryRoot = view === 'library' && scope.kind === 'library';
  const unfiledActive = inLibraryRoot && filters.unfiledOnly && !filters.uncategorizedOnly;
  const uncategorizedActive = inLibraryRoot && filters.uncategorizedOnly && !filters.unfiledOnly;
  const queueActive = unfiledActive || uncategorizedActive;

  // Resolve pins against the live catalog; deleted folders/categories simply drop out.
  const pinned = useMemo(
    () =>
      pinnedItems.flatMap((p): PinnedEntry[] => {
        if (p.kind === 'folder') {
          const folder = folders.find((f) => f.id === p.id);
          return folder ? [{ kind: 'folder' as const, folder }] : [];
        }
        const category = categories.find((c) => c.id === p.id);
        return category ? [{ kind: 'category' as const, category }] : [];
      }),
    [pinnedItems, folders, categories],
  );
  const isPinned = (item: PinnedItem) => pinnedItems.some((p) => p.kind === item.kind && p.id === item.id);

  useEffect(() => {
    if (collapsed) setPickerOpen(false);
  }, [collapsed]);

  // Keep the spring-gliding active pill synced to the current nav row (expanded and rail).
  const measurePill = useCallback(() => {
    const wrap = navWrapRef.current;
    if (!wrap) return;
    const active = wrap.querySelector<HTMLElement>('.shell-nav-item[aria-current="page"]');
    if (!active) {
      setPill(null);
      return;
    }
    const wr = wrap.getBoundingClientRect();
    const ar = active.getBoundingClientRect();
    if (ar.height <= 0) {
      setPill(null);
      return;
    }
    const top = Math.round(ar.top - wr.top);
    const height = Math.round(ar.height);
    setPill((prev) => (prev && prev.top === top && prev.height === height ? prev : { top, height }));
  }, []);

  useLayoutEffect(() => {
    measurePill();
    // Re-measure once the rail width transition settles.
    const t = setTimeout(measurePill, 240);
    return () => clearTimeout(t);
  }, [measurePill, view, current, collapsed, unfiledActive, uncategorizedActive, pinned.length, people.length, savedViews.length, naming, subfolderOf, renamingFolderId, renamingCategoryId, pickerOpen, attentionCount, uncategorizedCount]);

  useEffect(() => {
    const wrap = navWrapRef.current;
    if (!wrap || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measurePill);
    ro.observe(wrap);
    return () => ro.disconnect();
  }, [measurePill]);

  const showAttention = attentionCount > 0;
  const showUncategorized = uncategorizedCount > 0 || uncategorizedActive;

  // Roving tab stop: Tab enters at the current destination (Home at startup, else Library), arrows move.
  const activeKey = view === 'home' ? 'home' : unfiledActive ? 'queue:unfiled' : uncategorizedActive ? 'queue:uncategorized' : current;
  const shown = new Set([
    'home', 'library', 'inbox', 'starred', 'recent', 'trash', 'queue:unfiled',
    ...(showUncategorized ? ['queue:uncategorized'] : []),
    ...pinned.map((p) => (p.kind === 'folder' ? `folder:${p.folder.id}` : `category:${p.category.id}`)),
    ...people.map((p) => `person:${p.id}`),
    ...savedViews.map((v) => `savedView:${v.id}`),
  ]);
  const stop = shown.has(activeKey) ? activeKey : 'library';

  const openFolderMenuAt = (folder: Folder, x: number, y: number) => {
    setCategoryMenu(null);
    setMenu({ folder, x, y });
  };
  const openFolderMenuForEl = (folder: Folder, el: HTMLElement) => {
    const r = el.getBoundingClientRect();
    openFolderMenuAt(folder, r.right - 8, r.bottom + 2);
  };
  const openCategoryMenuAt = (category: Category, x: number, y: number) => {
    setMenu(null);
    setCategoryMenu({ category, x, y });
  };
  const openCategoryMenuForEl = (category: Category, el: HTMLElement) => {
    const r = el.getBoundingClientRect();
    openCategoryMenuAt(category, r.right - 8, r.bottom + 2);
  };

  const exportScope = async (targetScope: Scope, label: string, noun: string) => {
    try {
      const ids: string[] = [];
      let cursor: string | null = null;
      do {
        const page = await client.listDocuments({
          scope: targetScope,
          filters: emptyFilters(),
          sort: 'title',
          cursor: cursor ?? undefined,
          limit: 200,
        });
        ids.push(...page.items.map((d) => d.id));
        cursor = page.nextCursor;
      } while (cursor);
      if (ids.length === 0) {
        showToast(`“${label}” has no documents to export`);
        return;
      }
      await exportDocuments(client, ids);
    } catch (e) {
      showToast(isFolioError(e) ? `Could not export ${noun}: ${e.message}` : `Could not export ${noun}`);
    }
  };

  const renameFolder = async (folder: Folder, name: string) => {
    const trimmed = name.trim();
    if (!trimmed || trimmed === folder.name) return;
    try {
      await client.saveFolder({ id: folder.id, name: trimmed, parentId: folder.parentId ?? undefined });
      showToast(`Renamed folder to “${trimmed}”`);
    } catch (e) {
      showToast(isFolioError(e) ? `Could not rename folder: ${e.message}` : 'Could not rename folder');
    }
  };

  const renameCategory = async (category: Category, name: string) => {
    const trimmed = name.trim();
    if (!trimmed || trimmed === category.name) return;
    try {
      await client.saveCategory({ id: category.id, name: trimmed, color: category.color ?? undefined });
      showToast(`Renamed category to “${trimmed}”`);
    } catch (e) {
      showToast(isFolioError(e) ? `Could not rename category: ${e.message}` : 'Could not rename category');
    }
  };

  const unpinEntry = (item: PinnedItem, label: string) => {
    unpinItem(item);
    showToast(`Unpinned “${label}” from sidebar`);
  };

  const folderMenuItems = (folder: Folder): ContextMenuItem[] => {
    const items: ContextMenuItem[] = [
      {
        id: 'unpin',
        label: 'Unpin from sidebar',
        icon: 'pin',
        onSelect: () => unpinEntry({ kind: 'folder', id: folder.id }, folder.name),
      },
      { kind: 'separator', id: 'sep-0' },
      {
        id: 'new-subfolder',
        label: 'New subfolder',
        icon: 'folderPlus',
        onSelect: () => {
          if (collapsed) toggleSidebarCollapsed();
          setNaming(null);
          setSubfolderOf(folder.id);
        },
      },
      {
        id: 'add-files',
        label: 'Add files here…',
        icon: 'plus',
        onSelect: () => void pickAndPreview('files', folder.id),
      },
      {
        id: 'reorganize-ai',
        label: 'Organize with AI',
        icon: 'spark',
        disabled: folder.documentCount === 0,
        onSelect: () => openOrganizer({ kind: 'folder', id: folder.id }, folder.name),
      },
      {
        id: 'rename',
        label: 'Rename',
        icon: 'edit',
        onSelect: () => {
          if (collapsed) toggleSidebarCollapsed();
          setRenamingFolderId(folder.id);
        },
      },
      {
        id: 'export',
        label: 'Export folder…',
        icon: 'download',
        disabled: folder.documentCount === 0,
        hint: folder.documentCount > 0 ? String(folder.documentCount) : undefined,
        onSelect: () => void exportScope({ kind: 'folder', id: folder.id }, folder.name, 'folder'),
      },
      { kind: 'separator', id: 'sep-1' },
      {
        id: 'manage',
        label: 'Edit…',
        icon: 'folder',
        onSelect: () => setManage({ kind: 'folder', id: folder.id }),
      },
    ];
    if (folders.length > 1) {
      items.push({
        id: 'merge',
        label: 'Merge into…',
        icon: 'right',
        onSelect: () => setManage({ kind: 'folder', id: folder.id, step: 'merge' }),
      });
    }
    items.push(
      { kind: 'separator', id: 'sep-2' },
      {
        id: 'delete',
        label: 'Delete folder…',
        icon: 'trash',
        danger: true,
        onSelect: () => setManage({ kind: 'folder', id: folder.id, step: 'delete' }),
      },
    );
    return items;
  };

  const categoryMenuItems = (category: Category): ContextMenuItem[] => {
    const items: ContextMenuItem[] = [
      {
        id: 'unpin',
        label: 'Unpin from sidebar',
        icon: 'pin',
        onSelect: () => unpinEntry({ kind: 'category', id: category.id }, category.name),
      },
      { kind: 'separator', id: 'sep-0' },
      {
        id: 'reorganize-ai',
        label: 'Organize with AI',
        icon: 'spark',
        disabled: category.documentCount === 0,
        onSelect: () => openOrganizer({ kind: 'category', id: category.id }, category.name),
      },
      {
        id: 'rename',
        label: 'Rename',
        icon: 'edit',
        onSelect: () => {
          if (collapsed) toggleSidebarCollapsed();
          setRenamingCategoryId(category.id);
        },
      },
      {
        id: 'export',
        label: 'Export category…',
        icon: 'download',
        disabled: category.documentCount === 0,
        hint: category.documentCount > 0 ? String(category.documentCount) : undefined,
        onSelect: () => void exportScope({ kind: 'category', id: category.id }, category.name, 'category'),
      },
      { kind: 'separator', id: 'sep-1' },
      {
        id: 'manage',
        label: 'Edit…',
        icon: 'tag',
        onSelect: () => setManage({ kind: 'category', id: category.id }),
      },
    ];
    if (categories.length > 1) {
      items.push({
        id: 'merge',
        label: 'Merge into…',
        icon: 'right',
        onSelect: () => setManage({ kind: 'category', id: category.id, step: 'merge' }),
      });
    }
    items.push(
      { kind: 'separator', id: 'sep-2' },
      {
        id: 'delete',
        label: 'Delete category…',
        icon: 'trash',
        danger: true,
        onSelect: () => setManage({ kind: 'category', id: category.id, step: 'delete' }),
      },
    );
    return items;
  };

  /** One nav button. On the icon rail it is a centred icon with a native tooltip and aria-label. */
  const navButton = ({ key, label, lead, active, onClick, badge, tone, title }: NavOpts) => {
    const name = title ?? (badge ? `${label} ${badge}` : label);
    return (
      <button
        key={key}
        type="button"
        className="shell-nav-item"
        tabIndex={key === stop ? 0 : -1}
        aria-current={active ? 'page' : undefined}
        aria-label={collapsed ? name : undefined}
        title={collapsed ? name : undefined}
        onClick={onClick}
      >
        {lead}
        {collapsed ? (
          badge && tone ? <span className={`shell-rail-dot is-${tone}`} aria-hidden="true" /> : null
        ) : (
          <>
            <span className="trunc grow">{label}</span>
            <CountBadge value={badge} tone={tone} />
          </>
        )}
      </button>
    );
  };

  const nav = (target: Scope, label: string, lead: Lead, badge?: number, tone?: 'alert' | 'warn') =>
    navButton({
      key: scopeKey(target),
      label,
      lead,
      badge,
      tone,
      active: view === 'library' && current === scopeKey(target) && !(target.kind === 'library' && queueActive),
      onClick: () => setScope(target),
    });

  /**
   * A person or saved view row, with "Edit…" (rename, merge, delete) beside it:
   * Right arrow from the row reaches it, Left comes back; the context-menu key opens it directly.
   */
  const managed = (kind: CatalogKind, target: Scope & { id: string }, label: string, lead: Lead, badge?: number) => (
    <div
      key={scopeKey(target)}
      className="shell-nav-row"
      onKeyDown={(e) => {
        if (e.key === 'ContextMenu' || (e.key === 'F10' && e.shiftKey)) {
          e.preventDefault();
          setManage({ kind, id: target.id });
        }
      }}
    >
      {nav(target, label, lead, badge)}
      {!collapsed && (
        <IconButton icon="more" label={`Edit ${label}…`} size={14} tabIndex={-1} className="shell-nav-manage" onClick={() => setManage({ kind, id: target.id })} />
      )}
    </div>
  );

  const pinnedFolderRow = (f: Folder): ReactNode => {
    if (renamingFolderId === f.id && !collapsed) {
      return (
        <div key={`rename:${f.id}`}>
          <NameInput
            className="shell-name-input"
            label={`Rename ${f.name}`}
            defaultValue={f.name}
            onDone={(name) => {
              setRenamingFolderId(null);
              if (name) void renameFolder(f, name);
            }}
          />
        </div>
      );
    }
    const target: Scope & { id: string } = { kind: 'folder', id: f.id };
    const isActive = view === 'library' && current === scopeKey(target);
    return (
      <div key={scopeKey(target)}>
        <div
          className="shell-nav-row"
          onContextMenu={(e: MouseEvent<HTMLDivElement>) => {
            e.preventDefault();
            // The right-clicked row takes focus, so the menu hands it back there when it closes.
            e.currentTarget.querySelector<HTMLElement>('.shell-nav-item')?.focus();
            openFolderMenuAt(f, e.clientX, e.clientY);
          }}
          onKeyDown={(e) => {
            if (e.key === 'ContextMenu' || (e.key === 'F10' && e.shiftKey)) {
              e.preventDefault();
              openFolderMenuForEl(f, e.currentTarget);
            }
          }}
        >
          {nav(target, f.name, <FolderIcon size={16} active={isActive} />, f.documentCount)}
          {!collapsed && (
            <IconButton
              icon="more"
              label={`Folder actions for ${f.name}`}
              size={14}
              tabIndex={-1}
              className="shell-nav-manage"
              onClick={(e) => openFolderMenuForEl(f, e.currentTarget)}
            />
          )}
        </div>
        {subfolderOf === f.id && !collapsed && (
          <div className="shell-subfolder-input">
            <NewFolder parent={f} onDone={() => setSubfolderOf(null)} />
          </div>
        )}
      </div>
    );
  };

  const pinnedCategoryRow = (c: Category): ReactNode => {
    if (renamingCategoryId === c.id && !collapsed) {
      return (
        <div key={`rename:${c.id}`}>
          <NameInput
            className="shell-name-input"
            label={`Rename ${c.name}`}
            defaultValue={c.name}
            onDone={(name) => {
              setRenamingCategoryId(null);
              if (name) void renameCategory(c, name);
            }}
          />
        </div>
      );
    }
    const target: Scope & { id: string } = { kind: 'category', id: c.id };
    return (
      <div
        key={scopeKey(target)}
        className="shell-nav-row"
        onContextMenu={(e: MouseEvent<HTMLDivElement>) => {
          e.preventDefault();
          e.currentTarget.querySelector<HTMLElement>('.shell-nav-item')?.focus();
          openCategoryMenuAt(c, e.clientX, e.clientY);
        }}
        onKeyDown={(e) => {
          if (e.key === 'ContextMenu' || (e.key === 'F10' && e.shiftKey)) {
            e.preventDefault();
            openCategoryMenuForEl(c, e.currentTarget);
          }
        }}
      >
        {nav(target, c.name, <CategoryDot color={c.color} />, c.documentCount)}
        {!collapsed && (
          <IconButton
            icon="more"
            label={`Category actions for ${c.name}`}
            size={14}
            tabIndex={-1}
            className="shell-nav-manage"
            onClick={(e) => openCategoryMenuForEl(c, e.currentTarget)}
          />
        )}
      </div>
    );
  };

  const divider = (key: string) => <div key={key} className="shell-divider" aria-hidden="true" />;
  const closePicker = useCallback((refocus: boolean) => {
    setPickerOpen(false);
    if (refocus) requestAnimationFrame(() => pinAddRef.current?.focus());
  }, []);

  return (
    <div className="shell-sidebar" data-collapsed={collapsed ? 'true' : undefined} onKeyDown={arrowNav}>
      {collapsed ? (
        <div className="shell-brand is-rail">
          <button type="button" className="shell-rail-expand" aria-label="Expand sidebar" title="Expand sidebar" onClick={toggleSidebarCollapsed}>
            <span className="shell-rail-expand-logo">
              <Logo size={18} />
            </span>
            <span className="shell-rail-expand-icon">
              <Icon name="sidebar" size={16} />
            </span>
          </button>
        </div>
      ) : (
        <div className="shell-brand">
          <Logo size={18} />
          <span className="shell-brand-word">Folio</span>
          {!drawerMode && (
            <IconButton icon="sidebar" label="Collapse sidebar" size={15} className="shell-collapse-btn" onClick={toggleSidebarCollapsed} />
          )}
        </div>
      )}

      <div ref={navWrapRef} className="shell-nav-wrap" data-pill-ready={pill ? 'true' : undefined}>
        <div
          className="shell-active-pill"
          aria-hidden="true"
          style={pill ? { transform: `translateY(${pill.top}px)`, height: pill.height, opacity: 1 } : { opacity: 0 }}
        />
        {navButton({ key: 'home', label: 'Home', lead: <NavIcon name="home" active={view === 'home'} />, active: view === 'home', onClick: () => setView('home') })}
        {nav({ kind: 'library' }, 'Library', <NavIcon name="library" active={view === 'library' && current === 'library' && !queueActive} />, data?.status.documentCount)}
        {nav({ kind: 'inbox' }, 'Inbox', <NavIcon name="inbox" active={(view === 'library' && current === 'inbox') || (data?.inboxCount ?? 0) > 0} />, data?.inboxCount, 'alert')}
        {nav({ kind: 'starred' }, 'Starred', <NavIcon name="starred" active={view === 'library' && current === 'starred'} />)}
        {nav({ kind: 'recent' }, 'Recent', <NavIcon name="recent" active={view === 'library' && current === 'recent'} />)}

        {divider('d-queues')}
        {!collapsed && <Section title="Queues" />}
        {showAttention &&
          navButton({
            key: 'queue:attention',
            label: 'Needs attention',
            lead: <Icon name="alert" size={16} />,
            badge: attentionCount,
            tone: 'warn',
            active: false,
            title: `Needs attention ${attentionCount}`,
            onClick: () => setView('home'),
          })}
        {navButton({
          key: 'queue:unfiled',
          label: 'Unfiled',
          lead: <Icon name="unfiled" size={16} />,
          badge: unfiledCount,
          active: unfiledActive,
          onClick: () => openLibraryWithFilters({ ...emptyFilters(), unfiledOnly: true }),
        })}
        {showUncategorized &&
          navButton({
            key: 'queue:uncategorized',
            label: 'Uncategorized',
            lead: <Icon name="tag" size={16} />,
            badge: uncategorizedCount,
            active: uncategorizedActive,
            onClick: () => openLibraryWithFilters({ ...emptyFilters(), uncategorizedOnly: true }),
          })}

        {(!collapsed || pinned.length > 0) && divider('d-pinned')}
        {!collapsed && (
          <div className="shell-section">
            <span>Pinned</span>
            <button
              ref={pinAddRef}
              type="button"
              className={`btn-icon shell-section-add${pickerOpen ? ' is-open' : ''}`}
              aria-label="Pin folder or category"
              title="Pin folder or category"
              aria-expanded={pickerOpen}
              onClick={() => setPickerOpen((o) => !o)}
            >
              <Icon name="plus" size={13} />
            </button>
          </div>
        )}
        {pickerOpen && !collapsed && (
          <PinPicker
            folders={folders}
            categories={categories}
            isPinned={isPinned}
            onToggle={togglePinWithToast}
            onClose={closePicker}
            ignoreRef={pinAddRef}
          />
        )}
        {pinned.map((p) => (p.kind === 'folder' ? pinnedFolderRow(p.folder) : pinnedCategoryRow(p.category)))}
        {pinned.length === 0 && !collapsed && !pickerOpen && (
          <button type="button" className="shell-pin-empty" onClick={() => setPickerOpen(true)}>
            <Icon name="pin" size={14} />
            <span className="trunc">Pin folder or category…</span>
          </button>
        )}

        {(!collapsed || savedViews.length > 0) && divider('d-views')}
        {!collapsed && <Section title="Saved views" addLabel="Save view" addDisabled={!viewable} onAdd={() => setNaming('view')} />}
        {naming === 'view' && !collapsed && <NewView onDone={() => setNaming(null)} />}
        {savedViews.map((v) => managed('savedView', { kind: 'savedView', id: v.id }, v.name, <Icon name="view" size={15} />))}

        {(!collapsed || people.length > 0) && divider('d-people')}
        {!collapsed && <Section title="People" addLabel="New person" onAdd={() => setNaming('person')} />}
        {naming === 'person' && !collapsed && <NewPerson onDone={() => setNaming(null)} />}
        {/* Same-name people carry their note (or aliases, or count) so the rows differ. */}
        {people.map((p) =>
          managed('person', { kind: 'person', id: p.id }, personLabel(p, people), <span className="shell-avatar" aria-hidden="true"><Avatar name={p.name} seed={p.id} size={18} /></span>, p.documentCount),
        )}
      </div>

      <div className="shell-spacer" />
      <div className="shell-footer">
        <button
          type="button"
          className="shell-nav-item shell-taxonomy-btn"
          tabIndex={-1}
          aria-label={collapsed ? 'Organize taxonomy…' : undefined}
          title={collapsed ? 'Organize taxonomy…' : 'All folders, categories, people and tags'}
          onClick={openCatalogList}
        >
          <Icon name="taxonomy" size={14} />
          {!collapsed && <span className="trunc">Organize taxonomy…</span>}
        </button>
        <div className="shell-footer-row">
          <LibraryStatus compact={collapsed} />
          <button
            type="button"
            className="shell-nav-item shell-trash-btn"
            tabIndex={'trash' === stop ? 0 : -1}
            aria-current={view === 'library' && current === 'trash' ? 'page' : undefined}
            aria-label={collapsed ? (data?.trashCount ? `Trash ${data.trashCount}` : 'Trash') : undefined}
            title={collapsed ? 'Trash' : undefined}
            onClick={() => setScope({ kind: 'trash' })}
          >
            <NavIcon name="trash" active={view === 'library' && current === 'trash'} size={14} />
            {!collapsed && (
              <>
                <span>Trash</span>
                <CountBadge value={data?.trashCount} />
              </>
            )}
          </button>
        </div>
      </div>
      {menu && (
        <ContextMenu
          label={`${menu.folder.name} folder actions`}
          x={menu.x}
          y={menu.y}
          items={folderMenuItems(menu.folder)}
          onClose={() => setMenu(null)}
        />
      )}
      {categoryMenu && (
        <ContextMenu
          label={`${categoryMenu.category.name} category actions`}
          x={categoryMenu.x}
          y={categoryMenu.y}
          items={categoryMenuItems(categoryMenu.category)}
          onClose={() => setCategoryMenu(null)}
        />
      )}
    </div>
  );
}

function CategoryDot({ color, size }: { color: string | null; size?: number }) {
  return (
    <span
      className="shell-cat-dot"
      style={{ '--cat-color': color ?? 'var(--ink-3)', ...(size ? { width: size, height: size } : null) } as CSSProperties}
      aria-hidden="true"
    />
  );
}

function CountBadge({ value, tone }: { value?: number; tone?: 'alert' | 'warn' }) {
  const prev = useRef(value);
  const [roll, setRoll] = useState(0);
  useEffect(() => {
    if (prev.current !== undefined && value !== undefined && prev.current !== value) {
      setRoll((r) => r + 1);
    }
    prev.current = value;
  }, [value]);
  if (!value) return null;
  return (
    <span key={roll > 0 ? `r-${roll}` : 'r-0'} className={`shell-badge mono${tone ? ` is-${tone}` : ''}${roll > 0 ? ' is-bumped' : ''}`}>
      <span className={`shell-badge-num${roll > 0 ? ' is-rolling' : ''}`}>{value}</span>
    </span>
  );
}

function Section({ title, addLabel, addDisabled, onAdd }: {
  title: string;
  addLabel?: string;
  addDisabled?: boolean;
  onAdd?: () => void;
}) {
  return (
    <div className="shell-section">
      <span>{title}</span>
      {onAdd && <IconButton icon="plus" label={addLabel!} size={13} className="shell-section-add" disabled={addDisabled} onClick={onAdd} />}
    </div>
  );
}

/** "Parent / Child" for a nested folder, so same-named folders differ in the picker. */
function folderPath(folder: Folder, folders: Folder[]): string | null {
  const names: string[] = [];
  const seen = new Set<string>([folder.id]);
  let cur = folder.parentId;
  while (cur && !seen.has(cur)) {
    seen.add(cur);
    const parent = folders.find((f) => f.id === cur);
    if (!parent) break;
    names.unshift(parent.name);
    cur = parent.parentId;
  }
  return names.length ? names.join(' / ') : null;
}

/** Compact inline picker that pins / unpins folders and categories (toggle buttons, most-used first). */
function PinPicker({ folders, categories, isPinned, onToggle, onClose, ignoreRef }: {
  folders: Folder[];
  categories: Category[];
  isPinned: (item: PinnedItem) => boolean;
  onToggle: (item: PinnedItem, label: string) => void;
  onClose: (refocus: boolean) => void;
  ignoreRef: RefObject<HTMLButtonElement | null>;
}) {
  const [query, setQuery] = useState('');
  const rootRef = useRef<HTMLDivElement>(null);
  const searchable = folders.length + categories.length > PICKER_SEARCH_MIN;
  const q = query.trim().toLowerCase();
  const byCount = <T extends { documentCount: number; name: string }>(a: T, b: T) => b.documentCount - a.documentCount || a.name.localeCompare(b.name);
  const folderOptions = folders.filter((f) => !q || f.name.toLowerCase().includes(q)).sort(byCount);
  const categoryOptions = categories.filter((c) => !q || c.name.toLowerCase().includes(q)).sort(byCount);

  useEffect(() => {
    const root = rootRef.current;
    (root?.querySelector<HTMLElement>('input') ?? root?.querySelector<HTMLElement>('.shell-pin-option'))?.focus();
  }, []);

  useEffect(() => {
    const onDown = (e: globalThis.MouseEvent) => {
      const t = e.target as Node;
      if (rootRef.current?.contains(t) || ignoreRef.current?.contains(t)) return;
      onClose(false);
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [onClose, ignoreRef]);

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      onClose(true);
      return;
    }
    if (!['ArrowDown', 'ArrowUp'].includes(e.key)) return;
    // Arrows move within the picker, not the sidebar.
    e.stopPropagation();
    const items = [...e.currentTarget.querySelectorAll<HTMLElement>('input, .shell-pin-option')];
    const i = items.indexOf(e.target as HTMLElement);
    if (i < 0 || items.length === 0) return;
    e.preventDefault();
    const to = e.key === 'ArrowDown' ? i + 1 : i - 1;
    items[(to + items.length) % items.length].focus();
  };

  const option = (item: PinnedItem, label: string, lead: ReactNode, count: number, hint?: string | null) => {
    const on = isPinned(item);
    return (
      <button
        key={`${item.kind}:${item.id}`}
        type="button"
        className="shell-pin-option"
        aria-pressed={on}
        title={hint ? `${hint} / ${label}` : label}
        onClick={() => onToggle(item, label)}
      >
        {lead}
        <span className="trunc grow">
          {label}
          {hint && <span className="shell-pin-hint"> · {hint}</span>}
        </span>
        <span className="shell-pin-count mono">{count || ''}</span>
        <span className="shell-pin-check" aria-hidden="true">{on && <Icon name="pin" size={12} />}</span>
      </button>
    );
  };

  const empty = folderOptions.length === 0 && categoryOptions.length === 0;
  return (
    <div ref={rootRef} className="shell-pin-picker" role="group" aria-label="Pin to sidebar" onKeyDown={onKeyDown}>
      <div className="shell-pin-head">
        <span>Pin to sidebar</span>
        <IconButton icon="close" label="Close pin picker" size={12} className="shell-pin-close" onClick={() => onClose(true)} />
      </div>
      {searchable && (
        <input
          className="shell-pin-search"
          type="search"
          aria-label="Filter folders and categories"
          placeholder="Filter…"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
      )}
      <div className="shell-pin-list">
        {folderOptions.length > 0 && <div className="shell-pin-group">Folders</div>}
        {folderOptions.map((f) => option({ kind: 'folder', id: f.id }, f.name, <FolderIcon size={14} />, f.documentCount, folderPath(f, folders)))}
        {categoryOptions.length > 0 && <div className="shell-pin-group">Categories</div>}
        {categoryOptions.map((c) => option({ kind: 'category', id: c.id }, c.name, <CategoryDot color={c.color} size={7.5} />, c.documentCount))}
        {empty && <p className="shell-empty-hint">{q ? 'No matches' : 'No folders or categories yet'}</p>}
      </div>
    </div>
  );
}

function NewFolder({ parent, onDone }: { parent?: Folder; onDone: () => void }) {
  const client = useClient();
  const setScope = useApp((s) => s.setScope);
  const showToast = useApp((s) => s.showToast);
  const save = async (name: string) => {
    try {
      const f = await client.saveFolder({ name, parentId: parent?.id });
      setScope({ kind: 'folder', id: f.id });
    } catch (e) {
      showToast(isFolioError(e) ? `Could not create folder: ${e.message}` : 'Could not create folder');
    }
  };
  return (
    <NameInput
      className="shell-name-input"
      label="Folder name"
      placeholder={parent ? `New folder in ${parent.name}` : 'New folder'}
      onDone={(name) => {
        onDone();
        if (name) void save(name);
      }}
    />
  );
}

function NewPerson({ onDone }: { onDone: () => void }) {
  const client = useClient();
  const showToast = useApp((s) => s.showToast);
  const save = async (name: string) => {
    try {
      await client.savePerson({ name, aliases: [] });
    } catch (e) {
      showToast(isFolioError(e) ? `Could not add person: ${e.message}` : 'Could not add person');
    }
  };
  return (
    <NameInput
      className="shell-name-input"
      label="Person name"
      placeholder="New person"
      onDone={(name) => {
        onDone();
        if (name) void save(name);
      }}
    />
  );
}

function NewView({ onDone }: { onDone: () => void }) {
  const client = useClient();
  return (
    <NameInput
      className="shell-name-input"
      label="View name"
      onDone={(name) => {
        onDone();
        if (name) void saveCurrentView(client, name);
      }}
    />
  );
}

/** "Local library · Indexed", or the work still pending or failed. On the rail, just the dot. */
function LibraryStatus({ compact = false }: { compact?: boolean }) {
  const { data } = useSidebar();
  // Pushed by core events (see ClientProvider); never fetched.
  const { data: job } = useQuery<JobProgress | null>({ queryKey: queryKeys.jobProgress, queryFn: () => null, enabled: false });
  const s = data?.status;
  let tone = 'ok';
  let text = 'Indexed';
  if (s?.lowDiskSpace) [tone, text] = ['warn', 'Out of space'];
  else if (s?.failedJobs) [tone, text] = ['warn', `${s.failedJobs} ${s.failedJobs === 1 ? 'needs' : 'need'} attention`];
  else if (s?.pendingJobs) {
    tone = 'busy';
    text = job && job.done < job.total ? `Indexing ${job.done}/${job.total}` : `Indexing · ${s.pendingJobs}`;
  }
  // Not a live region: it would read every progress tick. The import progress row announces phases.
  return (
    <div className="shell-status" title={compact ? text : undefined}>
      <span className={`shell-status-dot is-${tone}`} aria-hidden="true" />
      <span className={compact ? 'sr-only' : 'trunc'}>{text}</span>
    </div>
  );
}

/** Up/Down/Home/End move between sidebar items, like a menu; Right/Left step onto a row's Manage button and back. */
function arrowNav(e: KeyboardEvent<HTMLElement>) {
  const t = e.target as HTMLElement;
  const row = t.closest('.shell-nav-row');
  if (e.key === 'ArrowRight' && t.matches('.shell-nav-item') && row) {
    e.preventDefault();
    return row.querySelector<HTMLElement>('.shell-nav-manage')?.focus();
  }
  if (e.key === 'ArrowLeft' && t.matches('.shell-nav-manage') && row) {
    e.preventDefault();
    return row.querySelector<HTMLElement>('.shell-nav-item')?.focus();
  }
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return;
  const items = [...e.currentTarget.querySelectorAll<HTMLElement>('.shell-nav-item')];
  const from = t.matches('.shell-nav-manage') && row ? row.querySelector<HTMLElement>('.shell-nav-item')! : t;
  const i = items.indexOf(from);
  if (i < 0) return;
  e.preventDefault();
  const to = { ArrowDown: i + 1, ArrowUp: i - 1, Home: 0, End: items.length - 1 }[e.key]!;
  items[(to + items.length) % items.length].focus();
}
