import { useQuery } from '@tanstack/react-query';
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react';
import { useApp } from '../app/state';
import { emptyFilters, isFolioError, queryKeys, useClient, useSidebar, type CatalogKind, type Category, type Folder, type JobProgress, type Scope } from '../client';
import { pickAndPreview } from '../import/actions';
import { exportDocuments, saveCurrentView } from '../library/actions';
import { hasFilters, viewFilters } from '../library/filters';
import { NameInput } from '../library/LibraryHead';
import { personLabel } from '../manage/EntityDialog';
import { Avatar, ContextMenu, FolderIcon, Icon, IconButton, Logo, NavIcon, type ContextMenuItem } from '../ui';
import './shell.css';

const scopeKey = (s: Scope) => ('id' in s ? `${s.kind}:${s.id}` : s.kind);

/** Library scopes, nested folders, people, saved views and the library status. */
export function Sidebar() {
  const client = useClient();
  const { data } = useSidebar();
  const view = useApp((s) => s.view);
  const setView = useApp((s) => s.setView);
  const scope = useApp((s) => s.scope);
  const current = scopeKey(scope);
  const setScope = useApp((s) => s.setScope);
  const filters = useApp((s) => s.filters);
  const setManage = useApp((s) => s.setManage);
  const openOrganizer = useApp((s) => s.openOrganizer);
  const showToast = useApp((s) => s.showToast);
  const expandedFolders = useApp((s) => s.expandedFolders);
  const toggleFolderExpanded = useApp((s) => s.toggleFolderExpanded);
  const expandFolders = useApp((s) => s.expandFolders);
  const browseBy = useApp((s) => s.browseBy);
  const setBrowseBy = useApp((s) => s.setBrowseBy);
  const [naming, setNaming] = useState<'folder' | 'category' | 'view' | 'person' | null>(null);
  const [subfolderOf, setSubfolderOf] = useState<string | null>(null);
  const [renamingFolderId, setRenamingFolderId] = useState<string | null>(null);
  const [renamingCategoryId, setRenamingCategoryId] = useState<string | null>(null);
  const [menu, setMenu] = useState<{ folder: Folder | null; x: number; y: number } | null>(null);
  const [categoryMenu, setCategoryMenu] = useState<{ category: Category | null; x: number; y: number } | null>(null);
  const navWrapRef = useRef<HTMLDivElement>(null);
  const [pill, setPill] = useState<{ top: number; height: number } | null>(null);
  const viewable = hasFilters(viewFilters(scope, filters));

  const folders = data?.folders ?? [];
  const categories = data?.categories ?? [];
  const people = data?.people ?? [];
  const hasHierarchy = folders.some((f) => f.parentId !== null);

  // Auto-expand collapsed ancestors once when navigating directly to a nested folder,
  // without re-opening folders the user later collapses manually (even as sidebar refetches).
  const lastAutoExpandedRef = useRef<string | null>(null);
  const activeFolderId = scope.kind === 'folder' ? scope.id : null;
  useEffect(() => {
    if (!activeFolderId) {
      lastAutoExpandedRef.current = null;
      return;
    }
    if (folders.length === 0 || lastAutoExpandedRef.current === activeFolderId) return;
    lastAutoExpandedRef.current = activeFolderId;
    const ancestors: string[] = [];
    let cur = folders.find((f) => f.id === activeFolderId)?.parentId ?? null;
    while (cur && !ancestors.includes(cur)) {
      ancestors.push(cur);
      cur = folders.find((f) => f.id === cur)?.parentId ?? null;
    }
    if (ancestors.length > 0) expandFolders(ancestors);
  }, [activeFolderId, folders, expandFolders]);

  // Keep the spring-gliding active pill synced to the current nav row.
  const measurePill = useCallback(() => {
    const wrap = navWrapRef.current;
    if (!wrap) return;
    const active = wrap.querySelector<HTMLElement>('.shell-nav-item[aria-current="page"]');
    if (!active || active.closest('.is-collapsed')) {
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
    // Re-measure after folder accordion animation settles so the pill tracks cleanly.
    const t = setTimeout(measurePill, 240);
    return () => clearTimeout(t);
  }, [measurePill, view, current, browseBy, expandedFolders, folders.length, categories.length, people.length, data?.savedViews.length, naming, subfolderOf, renamingFolderId, renamingCategoryId]);

  useEffect(() => {
    const wrap = navWrapRef.current;
    if (!wrap || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measurePill);
    ro.observe(wrap);
    return () => ro.disconnect();
  }, [measurePill]);

  // Roving tab stop: Tab enters at the current view/scope (Home at startup, or Library until a scope is on screen), arrows move.
  const shown = new Set([
    'home', 'library', 'inbox', 'starred', 'recent', 'trash',
    ...(browseBy === 'folders' ? folders.map((f) => `folder:${f.id}`) : categories.map((c) => `category:${c.id}`)),
    ...people.map((p) => `person:${p.id}`),
    ...(data?.savedViews ?? []).map((v) => `savedView:${v.id}`),
  ]);
  const stop = view === 'home' ? 'home' : (shown.has(current) ? current : 'library');

  const openFolderMenuAt = (folder: Folder | null, x: number, y: number) => {
    setCategoryMenu(null);
    setMenu({ folder, x, y });
  };

  const openFolderMenuForEl = (folder: Folder, el: HTMLElement) => {
    const r = el.getBoundingClientRect();
    openFolderMenuAt(folder, r.right - 8, r.bottom + 2);
  };

  const openCategoryMenuAt = (category: Category | null, x: number, y: number) => {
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

  const folderMenuItems = (folder: Folder | null): ContextMenuItem[] => {
    if (!folder) {
      return [
        {
          id: 'new-folder',
          label: 'New folder',
          icon: 'folderPlus',
          onSelect: () => {
            setSubfolderOf(null);
            setNaming('folder');
          },
        },
      ];
    }
    const items: ContextMenuItem[] = [
      {
        id: 'new-subfolder',
        label: 'New subfolder',
        icon: 'folderPlus',
        onSelect: () => {
          expandFolders([folder.id]);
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
        label: 'Reorganize with AI',
        icon: 'spark',
        disabled: folder.documentCount === 0,
        onSelect: () => openOrganizer({ kind: 'folder', id: folder.id }, folder.name),
      },
      {
        id: 'rename',
        label: 'Rename',
        icon: 'edit',
        onSelect: () => setRenamingFolderId(folder.id),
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
        label: 'Move or manage…',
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

  const categoryMenuItems = (category: Category | null): ContextMenuItem[] => {
    if (!category) {
      return [
        {
          id: 'new-category',
          label: 'New category',
          icon: 'plus',
          onSelect: () => setNaming('category'),
        },
      ];
    }
    const items: ContextMenuItem[] = [
      {
        id: 'reorganize-ai',
        label: 'Reorganize with AI',
        icon: 'spark',
        disabled: category.documentCount === 0,
        onSelect: () => openOrganizer({ kind: 'category', id: category.id }, category.name),
      },
      {
        id: 'rename',
        label: 'Rename',
        icon: 'edit',
        onSelect: () => setRenamingCategoryId(category.id),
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
        label: 'Edit or recolour…',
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

  const nav = (target: Scope, label: string, lead: ReactNode, badge?: number, alert = false, paddingLeft?: number) => (
    <button
      key={scopeKey(target)}
      type="button"
      className="shell-nav-item"
      style={paddingLeft !== undefined ? { paddingLeft } : undefined}
      tabIndex={scopeKey(target) === stop ? 0 : -1}
      aria-current={view === 'library' && current === scopeKey(target) ? 'page' : undefined}
      onClick={() => setScope(target)}
    >
      {lead}
      <span className="trunc grow">{label}</span>
      <CountBadge value={badge} alert={alert} />
    </button>
  );

  /**
   * A folder, person or saved view row, with "Manage…" (rename, merge, delete) beside it:
   * Right arrow from the row reaches it, Left comes back; the context-menu key opens it directly.
   */
  const managed = (kind: CatalogKind, target: Scope & { id: string }, label: string, lead: ReactNode, badge?: number) => (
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
      {nav(target, label, lead, badge, false)}
      <IconButton icon="more" label={`Manage ${label}…`} size={14} tabIndex={-1} className="shell-nav-manage" onClick={() => setManage({ kind, id: target.id })} />
    </div>
  );

  const branchHasActive = (folderId: string): boolean => {
    if (view !== 'library') return false;
    if (current === `folder:${folderId}`) return true;
    return folders.some((c) => c.parentId === folderId && branchHasActive(c.id));
  };

  const folderRow = (f: Folder, depth: number, hasChildren: boolean, collapsed: boolean): ReactNode => {
    const padLeft = (hasHierarchy ? 28 : 13) + depth * 14;
    if (renamingFolderId === f.id) {
      return (
        <div key={`rename:${f.id}`} style={{ paddingLeft: Math.max(0, padLeft - 10) }}>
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
      <div
        key={scopeKey(target)}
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
        {hasChildren && (
          <button
            type="button"
            className="shell-folder-chev"
            style={{ left: 4 + depth * 14 }}
            tabIndex={-1}
            aria-expanded={!collapsed}
            aria-label={`${collapsed ? 'Expand' : 'Collapse'} ${f.name}`}
            onMouseDown={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation();
              toggleFolderExpanded(f.id);
            }}
          >
            <Icon name="right" size={11} />
          </button>
        )}
        {nav(target, f.name, <FolderIcon size={16} active={isActive} />, f.documentCount, false, padLeft)}
        <IconButton
          icon="more"
          label={`Folder actions for ${f.name}`}
          size={14}
          tabIndex={-1}
          className="shell-nav-manage"
          onClick={(e) => openFolderMenuForEl(f, e.currentTarget)}
        />
      </div>
    );
  };

  const categoryRow = (c: Category): ReactNode => {
    if (renamingCategoryId === c.id) {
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
        {nav(
          target,
          c.name,
          <span className="shell-cat-dot" style={{ '--cat-color': c.color ?? 'var(--ink-3)' } as CSSProperties} aria-hidden="true" />,
          c.documentCount,
          false,
        )}
        <IconButton
          icon="more"
          label={`Category actions for ${c.name}`}
          size={14}
          tabIndex={-1}
          className="shell-nav-manage"
          onClick={(e) => openCategoryMenuForEl(c, e.currentTarget)}
        />
      </div>
    );
  };

  const tree = (parentId: string | null, depth: number): ReactNode[] =>
    folders
      .filter((f) => f.parentId === parentId)
      .map((f) => {
        const children = folders.filter((c) => c.parentId === f.id);
        const hasChildren = children.length > 0;
        const collapsed = hasChildren && !expandedFolders.includes(f.id);
        const addingSub = subfolderOf === f.id;
        const guideX = 14 + depth * 14;
        return (
          <div key={`branch:${f.id}`} className={`shell-tree-branch${hasChildren && branchHasActive(f.id) ? ' has-active' : ''}`}>
            {folderRow(f, depth, hasChildren, collapsed)}
            {(hasChildren || addingSub) && (
              <div className={`shell-tree-children${collapsed && !addingSub ? ' is-collapsed' : ''}`}>
                <div className="shell-tree-inner" style={{ '--tree-guide-x': `${guideX}px` } as CSSProperties}>
                  {addingSub && (
                    <div style={{ paddingLeft: (hasHierarchy ? 15 : 0) + (depth + 1) * 14 }}>
                      <NewFolder parent={f} onDone={() => setSubfolderOf(null)} />
                    </div>
                  )}
                  {tree(f.id, depth + 1)}
                </div>
              </div>
            )}
          </div>
        );
      });

  return (
    <div className="shell-sidebar" onKeyDown={arrowNav}>
      <div className="shell-brand">
        <Logo size={18} />
        <span className="shell-brand-word">Folio</span>
      </div>
      <div ref={navWrapRef} className="shell-nav-wrap" data-pill-ready={pill ? 'true' : undefined}>
        <div
          className="shell-active-pill"
          aria-hidden="true"
          style={pill ? { transform: `translateY(${pill.top}px)`, height: pill.height, opacity: 1 } : { opacity: 0 }}
        />
        <button
          type="button"
          className="shell-nav-item"
          tabIndex={stop === 'home' ? 0 : -1}
          aria-current={view === 'home' ? 'page' : undefined}
          onClick={() => setView('home')}
        >
          <NavIcon name="home" active={view === 'home'} />
          <span className="trunc grow">Home</span>
        </button>
        {nav({ kind: 'library' }, 'Library', <NavIcon name="library" active={view === 'library' && current === 'library'} />, data?.status.documentCount)}
        {nav({ kind: 'inbox' }, 'Inbox', <NavIcon name="inbox" active={(view === 'library' && current === 'inbox') || (data?.inboxCount ?? 0) > 0} />, data?.inboxCount, true)}
        {nav({ kind: 'starred' }, 'Starred', <NavIcon name="starred" active={view === 'library' && current === 'starred'} />)}
        {nav({ kind: 'recent' }, 'Recent', <NavIcon name="recent" active={view === 'library' && current === 'recent'} />)}

        <div className="shell-divider" aria-hidden="true" />
        <div
          className="shell-org-head"
          onContextMenu={(e) => {
            e.preventDefault();
            if (browseBy === 'folders') openFolderMenuAt(null, e.clientX, e.clientY);
            else openCategoryMenuAt(null, e.clientX, e.clientY);
          }}
        >
          <div className="shell-org-seg" data-active={browseBy} role="tablist" aria-label="Browse by">
            <span className="shell-org-thumb" aria-hidden="true" />
            <button
              type="button"
              role="tab"
              className="shell-org-tab"
              aria-selected={browseBy === 'folders'}
              onClick={() => {
                setNaming(null);
                setSubfolderOf(null);
                setBrowseBy('folders');
              }}
            >
              Folders
            </button>
            <button
              type="button"
              role="tab"
              className="shell-org-tab"
              aria-selected={browseBy === 'categories'}
              onClick={() => {
                setNaming(null);
                setSubfolderOf(null);
                setBrowseBy('categories');
              }}
            >
              Categories
            </button>
          </div>
          <IconButton
            icon="plus"
            label={
              browseBy === 'folders'
                ? view === 'library' && scope.kind === 'folder'
                  ? 'New folder inside this one'
                  : 'New folder'
                : 'New category'
            }
            size={13}
            className="shell-section-add shell-org-add"
            onClick={() => {
              setSubfolderOf(null);
              setNaming(browseBy === 'folders' ? 'folder' : 'category');
            }}
          />
        </div>
        {browseBy === 'folders' ? (
          <>
            {naming === 'folder' && <NewFolder parent={view === 'library' && scope.kind === 'folder' ? folders.find((f) => f.id === scope.id) : undefined} onDone={() => setNaming(null)} />}
            {tree(null, 0)}
          </>
        ) : (
          <>
            {naming === 'category' && <NewCategory onDone={() => setNaming(null)} />}
            {categories.map((c) => categoryRow(c))}
            {categories.length === 0 && naming !== 'category' && <p className="shell-empty-hint">No categories yet</p>}
          </>
        )}

        <div className="shell-divider" aria-hidden="true" />
        <Section title="People" addLabel="New person" onAdd={() => setNaming('person')} />
        {naming === 'person' && <NewPerson onDone={() => setNaming(null)} />}
        {/* Same-name people carry their note (or aliases, or count) so the rows differ. */}
        {people.map((p) =>
          managed('person', { kind: 'person', id: p.id }, personLabel(p, people), <span aria-hidden="true"><Avatar name={p.name} seed={p.id} size={18} /></span>, p.documentCount),
        )}

        <div className="shell-divider" aria-hidden="true" />
        <Section title="Saved views" addLabel="Save current filters as a view" addDisabled={!viewable} onAdd={() => setNaming('view')} />
        {naming === 'view' && <NewView onDone={() => setNaming(null)} />}
        {data?.savedViews.map((v) => managed('savedView', { kind: 'savedView', id: v.id }, v.name, <Icon name="view" size={15} />))}
      </div>

      <div className="shell-spacer" />
      <div className="shell-footer">
        <LibraryStatus />
        <button
          type="button"
          className="shell-nav-item shell-trash-btn"
          tabIndex={'trash' === stop ? 0 : -1}
          aria-current={view === 'library' && current === 'trash' ? 'page' : undefined}
          onClick={() => setScope({ kind: 'trash' })}
        >
          <NavIcon name="trash" active={view === 'library' && current === 'trash'} size={14} />
          <span>Trash</span>
          <CountBadge value={data?.trashCount} />
        </button>
      </div>
      {menu && (
        <ContextMenu
          label={menu.folder ? `${menu.folder.name} folder actions` : 'Folder actions'}
          x={menu.x}
          y={menu.y}
          items={folderMenuItems(menu.folder)}
          onClose={() => setMenu(null)}
        />
      )}
      {categoryMenu && (
        <ContextMenu
          label={categoryMenu.category ? `${categoryMenu.category.name} category actions` : 'Category actions'}
          x={categoryMenu.x}
          y={categoryMenu.y}
          items={categoryMenuItems(categoryMenu.category)}
          onClose={() => setCategoryMenu(null)}
        />
      )}
    </div>
  );
}

function CountBadge({ value, alert }: { value?: number; alert?: boolean }) {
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
    <span key={roll > 0 ? `r-${roll}` : 'r-0'} className={`shell-badge mono${alert ? ' is-alert' : ''}${roll > 0 ? ' is-bumped' : ''}`}>
      <span className={`shell-badge-num${roll > 0 ? ' is-rolling' : ''}`}>{value}</span>
    </span>
  );
}

function Section({ title, addLabel, addDisabled, onAdd, onContextMenu }: {
  title: string;
  addLabel?: string;
  addDisabled?: boolean;
  onAdd?: () => void;
  onContextMenu?: (e: MouseEvent<HTMLDivElement>) => void;
}) {
  return (
    <div className="shell-section" onContextMenu={onContextMenu}>
      <span>{title}</span>
      {onAdd && <IconButton icon="plus" label={addLabel!} size={13} className="shell-section-add" disabled={addDisabled} onClick={onAdd} />}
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

function NewCategory({ onDone }: { onDone: () => void }) {
  const client = useClient();
  const setScope = useApp((s) => s.setScope);
  const showToast = useApp((s) => s.showToast);
  const save = async (name: string) => {
    try {
      const c = await client.saveCategory({ name });
      setScope({ kind: 'category', id: c.id });
    } catch (e) {
      showToast(isFolioError(e) ? `Could not create category: ${e.message}` : 'Could not create category');
    }
  };
  return (
    <NameInput
      className="shell-name-input"
      label="Category name"
      placeholder="New category"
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

/** "Local library · Indexed", or the work still pending or failed. */
function LibraryStatus() {
  const { data } = useSidebar();
  // Pushed by core events (see ClientProvider); never fetched.
  const { data: job } = useQuery<JobProgress | null>({ queryKey: queryKeys.jobProgress, queryFn: () => null, enabled: false });
  const s = data?.status;
  let tone = 'ok';
  let text = 'Indexed';
  if (s?.lowDiskSpace) [tone, text] = ['warn', 'Low disk space'];
  else if (s?.failedJobs) [tone, text] = ['warn', `${s.failedJobs} need attention`];
  else if (s?.pendingJobs) {
    tone = 'busy';
    text = job && job.done < job.total ? `Indexing ${job.done}/${job.total}` : `Indexing · ${s.pendingJobs}`;
  }
  // Not a live region: it would read every progress tick. The import progress row announces phases.
  return (
    <div className="shell-status">
      <span className={`shell-status-dot is-${tone}`} aria-hidden="true" />
      <span className="trunc">{text}</span>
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
  const items = [...e.currentTarget.querySelectorAll<HTMLElement>('.shell-nav-item')].filter((el) => !el.closest('.is-collapsed'));
  const from = t.matches('.shell-nav-manage') && row ? row.querySelector<HTMLElement>('.shell-nav-item')! : t;
  const i = items.indexOf(from);
  if (i < 0) return;
  e.preventDefault();
  const to = { ArrowDown: i + 1, ArrowUp: i - 1, Home: 0, End: items.length - 1 }[e.key]!;
  items[(to + items.length) % items.length].focus();
}
