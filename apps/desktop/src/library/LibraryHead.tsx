import { useRef, useState, type CSSProperties } from 'react';
import { useApp, type PinnedItem } from '../app/state';
import { emptyFilters, isFolioError, useClient, useSettings, useSidebar, type DocumentClient, type Folder, type Scope, type SortOrder } from '../client';
import { pickAndPreview } from '../import/actions';
import { Button, Chip, ContextMenu, Dialog, Icon, IconButton, OptionMenu, type ContextMenuItem } from '../ui';
import { applyAllInboxSuggestions, exportDocuments, files, saveCurrentView } from './actions';
import { filterChips, hasFilters } from './filters';
import type { Catalog } from './items';

const NAMED: Record<string, string> = { library: 'Library', inbox: 'Inbox', starred: 'Starred', recent: 'Recent', trash: 'Trash' };

export function scopeTitle(s: Scope, catalog: Catalog): string {
  if (s.kind === 'folder') return catalog.folders.get(s.id)?.name ?? 'Folder';
  if (s.kind === 'category') return catalog.categories.get(s.id)?.name ?? 'Category';
  if (s.kind === 'person') return catalog.people.get(s.id)?.name ?? 'Person';
  if (s.kind === 'savedView') return catalog.savedViews.get(s.id)?.name ?? 'Saved view';
  return NAMED[s.kind];
}

/** Set by explicit opens (the Filters button, the F shortcut); the panel's next mount moves focus into its search. */
let focusFiltersOnOpen = false;

/**
 * Opens or closes the Filters panel on the user's request. An explicit open focuses the panel's search;
 * the panel being open by default (or on returning to the Library) leaves focus where it is.
 */
export function setFiltersPanelOpen(open: boolean): void {
  focusFiltersOnOpen = open;
  useApp.getState().setFiltersOpen(open);
}

/** Whether the Filters panel should take focus as it mounts; asking clears the request. */
export function takeFiltersFocusRequest(): boolean {
  const asked = focusFiltersOnOpen;
  focusFiltersOnOpen = false;
  return asked;
}

/** Pins or unpins a folder or category in the sidebar and says which, in one toast. */
export function togglePinWithToast(item: PinnedItem, name: string): void {
  const s = useApp.getState();
  const was = s.pinnedItems.some((p) => p.kind === item.kind && p.id === item.id);
  s.togglePinItem(item);
  s.showToast(was ? `Unpinned “${name}” from sidebar` : `Pinned “${name}” to sidebar`);
}

/** Exports every document in a folder or category scope (all pages), or says there is nothing to export. */
async function exportScope(client: DocumentClient, scope: Scope, label: string, noun: string): Promise<void> {
  const { showToast } = useApp.getState();
  try {
    const ids: string[] = [];
    let cursor: string | null = null;
    do {
      const page = await client.listDocuments({ scope, filters: emptyFilters(), sort: 'title', cursor: cursor ?? undefined, limit: 200 });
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
}

/** Folders worth one click from the Library head: the biggest non-empty ones. */
const QUICK_JUMP = 5;

const SORTS: { id: SortOrder; label: string }[] = [
  { id: 'relevance', label: 'Best match' },
  { id: 'newest', label: 'Newest' },
  { id: 'oldest', label: 'Oldest' },
  { id: 'recentlyAdded', label: 'Recently added' },
  { id: 'title', label: 'Title' },
];

interface Props {
  catalog: Catalog;
  count: number | undefined;
  searching: boolean;
  sort: SortOrder;
  onSort: (s: SortOrder) => void;
}

/** Scope title and count, Filters panel toggle and Sort menu, removable constraint chips. */
export function LibraryHead({ catalog, count, searching, sort, onSort }: Props) {
  const scope = useApp((s) => s.scope);
  const setScope = useApp((s) => s.setScope);
  const filters = useApp((s) => s.filters);
  const setFilters = useApp((s) => s.setFilters);
  const filtersOpen = useApp((s) => s.filtersOpen);
  const layout = useApp((s) => s.layout);
  const openOrganizer = useApp((s) => s.openOrganizer);
  const setManage = useApp((s) => s.setManage);
  const showToast = useApp((s) => s.showToast);
  const pinnedItems = useApp((s) => s.pinnedItems);
  const client = useClient();
  const { data: sidebar } = useSidebar();
  const aiOn = (useSettings().data?.ai.provider ?? 'off') !== 'off';
  const [confirmApplyAi, setConfirmApplyAi] = useState(false);
  const [applyingAllAi, setApplyingAllAi] = useState(false);
  const [actionsMenu, setActionsMenu] = useState<{ x: number; y: number } | null>(null);
  const [namingSub, setNamingSub] = useState(false);
  // The menu closes on the trigger's own mousedown; this keeps that click from reopening it.
  const reopenGuard = useRef(false);
  const chips = filterChips(filters, catalog);
  const view = scope.kind === 'savedView' ? catalog.savedViews.get(scope.id) : undefined;
  const activeCategory = scope.kind === 'category' ? catalog.categories.get(scope.id) : undefined;
  const split = layout === 'split';
  const folders = sidebar?.folders ?? [];

  const folderAncestors: Folder[] = [];
  if (scope.kind === 'folder') {
    let cur = folders.find((f) => f.id === scope.id)?.parentId ?? null;
    const seen = new Set<string>([scope.id]);
    while (cur && !seen.has(cur)) {
      seen.add(cur);
      const found = folders.find((f) => f.id === cur);
      if (!found) break;
      folderAncestors.unshift(found);
      cur = found.parentId;
    }
  }
  const subfolders = scope.kind === 'folder' && !searching ? folders.filter((f) => f.parentId === scope.id) : [];

  // The folder or category on screen, when it still exists: Pin and the scope actions act on it.
  const scopeFolder = scope.kind === 'folder' ? folders.find((f) => f.id === scope.id) : undefined;
  const scopeCategory = scope.kind === 'category' ? sidebar?.categories.find((c) => c.id === scope.id) : undefined;
  const pinTarget: (PinnedItem & { name: string; documentCount: number }) | null = scopeFolder
    ? { kind: 'folder', id: scopeFolder.id, name: scopeFolder.name, documentCount: scopeFolder.documentCount }
    : scopeCategory
      ? { kind: 'category', id: scopeCategory.id, name: scopeCategory.name, documentCount: scopeCategory.documentCount }
      : null;
  const pinned = !!pinTarget && pinnedItems.some((p) => p.kind === pinTarget.kind && p.id === pinTarget.id);

  // Library home: one click into the biggest folders, even with the sidebar collapsed.
  const nonEmptyFolders =
    scope.kind === 'library' && !searching && !hasFilters(filters)
      ? folders
          .filter((f) => f.documentCount > 0)
          .sort((a, b) => b.documentCount - a.documentCount || a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }))
      : [];
  const quickJump = nonEmptyFolders.slice(0, QUICK_JUMP);

  const scopeActions = (): ContextMenuItem[] => {
    if (!pinTarget) return [];
    const { kind, id, name, documentCount } = pinTarget;
    const noun = kind === 'folder' ? 'folder' : 'category';
    const items: ContextMenuItem[] = [];
    if (kind === 'folder') {
      items.push(
        { id: 'new-subfolder', label: 'New subfolder', icon: 'folderPlus', onSelect: () => setNamingSub(true) },
        { id: 'add-files', label: 'Add files here…', icon: 'plus', onSelect: () => void pickAndPreview('files', id) },
        { kind: 'separator', id: 'sep-0' },
      );
    }
    items.push(
      { id: 'rename', label: 'Rename…', icon: 'edit', onSelect: () => setManage({ kind, id }) },
      {
        id: 'export',
        label: `Export ${noun}…`,
        icon: 'download',
        disabled: documentCount === 0,
        hint: documentCount > 0 ? String(documentCount) : undefined,
        onSelect: () => void exportScope(client, { kind, id }, name, noun),
      },
    );
    const siblings = kind === 'folder' ? folders.length : (sidebar?.categories.length ?? 0);
    if (siblings > 1) {
      items.push({ id: 'merge', label: 'Merge into…', icon: 'right', onSelect: () => setManage({ kind, id, step: 'merge' }) });
    }
    items.push(
      { kind: 'separator', id: 'sep-1' },
      { id: 'delete', label: `Delete ${noun}…`, icon: 'trash', danger: true, onSelect: () => setManage({ kind, id, step: 'delete' }) },
    );
    return items;
  };

  const createSubfolder = async (parent: Folder, name: string) => {
    try {
      await client.saveFolder({ name, parentId: parent.id });
      showToast(`Created folder “${name}” in “${parent.name}”`);
    } catch (e) {
      showToast(isFolioError(e) ? `Could not create folder: ${e.message}` : 'Could not create folder');
    }
  };

  const canOrganizeInbox = scope.kind === 'inbox' && (count ?? 0) > 0;
  const readySuggestions = scope.kind === 'inbox' ? (sidebar?.inboxReadySuggestions ?? 0) : 0;
  // Not while the provider is Off, nor while a search or filters hide the documents it would change.
  const canApplyAllAi = scope.kind === 'inbox' && readySuggestions > 0 && aiOn && !searching && !hasFilters(filters);
  const canReorganizeScope = (scope.kind === 'folder' || scope.kind === 'category') && (count ?? 0) > 0;
  const startOrganize = () => {
    if (scope.kind === 'folder' || scope.kind === 'category') {
      openOrganizer(scope, scopeTitle(scope, catalog));
    } else {
      openOrganizer({ kind: 'inbox' });
    }
  };
  const runApplyAllAi = async () => {
    setConfirmApplyAi(false);
    setApplyingAllAi(true);
    try {
      await applyAllInboxSuggestions(client);
    } finally {
      setApplyingAllAi(false);
    }
  };
  const sortOptions = SORTS.filter((s) => searching || s.id !== 'relevance');
  const tools = (
    <div className="lib-tools">
      {!split && canApplyAllAi && (
        <Button
          icon="check"
          variant="accent"
          className="lib-tool lib-apply-ai-tool"
          disabled={applyingAllAi}
          onClick={() => setConfirmApplyAi(true)}
        >
          {applyingAllAi ? 'Applying…' : `Apply suggestions (${readySuggestions})`}
        </Button>
      )}
      {!split && canOrganizeInbox && (
        <Button icon="spark" className="lib-tool lib-ai-tool" onClick={startOrganize}>
          Organize with AI
        </Button>
      )}
      {!split && canReorganizeScope && (
        <Button icon="spark" className="lib-tool lib-ai-tool" onClick={startOrganize}>
          Organize with AI
        </Button>
      )}
      {split && canReorganizeScope && (
        <IconButton
          icon="spark"
          size={14}
          label="Organize with AI"
          className="lib-ai-icon"
          onClick={startOrganize}
        />
      )}
      {pinTarget && (split ? (
        <IconButton
          icon="pin"
          size={14}
          label={pinned ? `Unpin ${pinTarget.name} from sidebar` : `Pin ${pinTarget.name} to sidebar`}
          active={pinned}
          className="lib-pin-icon"
          onClick={() => togglePinWithToast(pinTarget, pinTarget.name)}
        />
      ) : (
        <Button
          icon="pin"
          className={`lib-tool lib-pin-tool${pinned ? ' is-pinned' : ''}`}
          aria-pressed={pinned}
          aria-label={pinned ? `Unpin ${pinTarget.name} from sidebar` : `Pin ${pinTarget.name} to sidebar`}
          title={pinned ? 'Pinned to sidebar. Click to unpin' : 'Pin to sidebar'}
          onClick={() => togglePinWithToast(pinTarget, pinTarget.name)}
        >
          {pinned ? 'Pinned' : 'Pin'}
        </Button>
      ))}
      {scope.kind === 'recent' && !searching && (
        <div className="lib-recent-seg" role="group" aria-label="Recent sort order">
          <button
            type="button"
            className="lib-recent-btn"
            aria-pressed={sort === 'recentlyAdded'}
            onClick={() => onSort('recentlyAdded')}
          >
            Added
          </button>
          <button
            type="button"
            className="lib-recent-btn"
            aria-pressed={sort === 'newest'}
            onClick={() => onSort('newest')}
          >
            Date
          </button>
        </div>
      )}
      <Button
        id="lib-filters-toggle"
        icon="sliders"
        className={`lib-tool${chips.length ? ' is-active' : ''}`}
        title="Filters (F)"
        aria-label={chips.length ? `Filters, ${chips.length} active` : 'Filters'}
        aria-expanded={filtersOpen}
        aria-controls="lib-filters"
        onClick={() => setFiltersPanelOpen(!filtersOpen)}
      >
        Filters{chips.length > 0 && <span className="lib-tool-count mono">{chips.length}</span>}
      </Button>
      <OptionMenu label="Sort by" options={sortOptions} value={[sort]} onChange={([s]) => onSort(s as SortOrder)}>
        <Button className="lib-tool lib-sort-tool" aria-label={`Sort: ${SORTS.find((s) => s.id === sort)?.label}`}>
          {SORTS.find((s) => s.id === sort)?.label}
          <Icon name="down" size={12} />
        </Button>
      </OptionMenu>
      {pinTarget && (
        <IconButton
          icon="more"
          size={15}
          label={`${pinTarget.kind === 'folder' ? 'Folder' : 'Category'} actions`}
          className="lib-scope-more"
          aria-haspopup="menu"
          aria-expanded={!!actionsMenu}
          onPointerDown={() => {
            reopenGuard.current = !!actionsMenu;
          }}
          onClick={(e) => {
            if (reopenGuard.current) {
              reopenGuard.current = false;
              return;
            }
            if (actionsMenu) return setActionsMenu(null);
            const r = e.currentTarget.getBoundingClientRect();
            setActionsMenu({ x: r.right - 200, y: r.bottom + 4 });
          }}
        />
      )}
    </div>
  );

  return (
    <div className="lib-head">
      {folderAncestors.length > 0 && (
        <nav className="lib-crumb" aria-label="Folder path">
          {folderAncestors.map((a) => (
            <span key={a.id} className="lib-crumb-part">
              <button type="button" className="lib-crumb-btn" onClick={() => setScope({ kind: 'folder', id: a.id })}>
                {a.name}
              </button>
              <span className="lib-crumb-sep" aria-hidden="true">/</span>
            </span>
          ))}
        </nav>
      )}
      <div className="lib-head-row">
        <h1 className="lib-title">
          {activeCategory && (
            <span
              className="lib-title-dot"
              style={{ '--cat-color': activeCategory.color ?? 'var(--ink-3)' } as CSSProperties}
              aria-hidden="true"
            />
          )}
          <span className="trunc">{scopeTitle(scope, catalog)}</span>
          {count !== undefined && <span className="lib-count mono">{count}</span>}
          {view?.broken && <span className="lib-flag" title="A person, tag or folder this view uses was removed">Broken filter</span>}
        </h1>
        {tools}
      </div>
      {split && (canOrganizeInbox || canApplyAllAi) && (
        <div className="lib-ai-bars">
          {canApplyAllAi && (
            <button
              type="button"
              className="lib-ai-bar lib-apply-ai-bar"
              disabled={applyingAllAi}
              onClick={() => setConfirmApplyAi(true)}
            >
              <Icon name="check" size={14} />
              <span className="trunc">{applyingAllAi ? 'Applying…' : `Apply suggestions (${readySuggestions})`}</span>
            </button>
          )}
          {canOrganizeInbox && (
            <button type="button" className="lib-ai-bar" onClick={startOrganize}>
              <Icon name="spark" size={14} />
              <span className="trunc grow">Organize with AI</span>
              <Icon name="right" size={13} />
            </button>
          )}
        </div>
      )}
      {confirmApplyAi && (
        <Dialog
          title={`Apply suggestions to ${files(readySuggestions)}?`}
          onClose={() => setConfirmApplyAi(false)}
          footer={
            <>
              <Button onClick={() => setConfirmApplyAi(false)}>Cancel</Button>
              <Button variant="accent" icon="check" onClick={() => void runApplyAllAi()}>
                Apply to {files(readySuggestions)}
              </Button>
            </>
          }
        >
          <p>Sets title, category, folder, tags and date on {files(readySuggestions)}. People aren't linked. You can undo this.</p>
        </Dialog>
      )}
      {actionsMenu && pinTarget && (
        <ContextMenu
          label={`${pinTarget.name} ${pinTarget.kind} actions`}
          x={actionsMenu.x}
          y={actionsMenu.y}
          items={scopeActions()}
          onClose={() => setActionsMenu(null)}
        />
      )}
      {namingSub && scopeFolder && (
        <div className="lib-subnew">
          <Icon name="folderPlus" size={14} />
          <NameInput
            label="Subfolder name"
            placeholder={`New folder in ${scopeFolder.name}`}
            onDone={(name) => {
              setNamingSub(false);
              if (name) void createSubfolder(scopeFolder, name);
            }}
          />
        </div>
      )}
      {quickJump.length > 0 && (
        <nav className="lib-jump" aria-label="Quick jump">
          <span className="lib-jump-label">Jump to</span>
          {quickJump.map((f) => (
            <button
              key={f.id}
              type="button"
              className="lib-jump-chip"
              aria-label={`${f.name}, ${files(f.documentCount)}`}
              onClick={() => setScope({ kind: 'folder', id: f.id })}
            >
              <Icon name="folder" size={13} />
              <span className="trunc">{f.name}</span>
              <span className="lib-jump-count mono">{f.documentCount}</span>
            </button>
          ))}
          {nonEmptyFolders.length > quickJump.length && (
            <button type="button" className="lib-link lib-jump-more" onClick={() => setFiltersPanelOpen(true)}>
              All folders…
            </button>
          )}
        </nav>
      )}
      {subfolders.length > 0 && (
        <div className="lib-subfolders" role="list" aria-label="Subfolders">
          {subfolders.map((sub) => (
            <button
              key={sub.id}
              type="button"
              role="listitem"
              className="lib-sub-card"
              onClick={() => setScope({ kind: 'folder', id: sub.id })}
            >
              <span className="lib-sub-stack" aria-hidden="true">
                <span className="lib-sub-back" />
                <span className="lib-sub-sheet s1" />
                <span className="lib-sub-sheet s2" />
                <span className="lib-sub-front" />
              </span>
              <span className="lib-sub-text">
                <span className="lib-sub-name trunc">{sub.name}</span>
                <span className="lib-sub-count mono">
                  {files(sub.documentCount)}
                </span>
              </span>
            </button>
          ))}
        </div>
      )}
      {chips.length > 0 && (
        <div className="lib-constraints">
          {chips.map((c) => (
            <Chip key={c.key} variant="filter" icon={c.icon} color={c.color} removeLabel={`Remove filter ${c.label}`} onRemove={() => setFilters(c.without)}>
              {c.label}
            </Chip>
          ))}
          <button type="button" className="lib-link" onClick={() => setFilters(emptyFilters())}>
            Clear filters
          </button>
          <SaveView />
        </div>
      )}
    </div>
  );
}

/** "Save as view": names the current constraints as a saved view. */
export function SaveView() {
  const client = useClient();
  const [naming, setNaming] = useState(false);
  if (!naming) {
    return (
      <button type="button" className="lib-link" onClick={() => setNaming(true)}>
        Save as view
      </button>
    );
  }
  return (
    <NameInput
      label="View name"
      onDone={(name) => {
        setNaming(false);
        if (name) void saveCurrentView(client, name);
      }}
    />
  );
}

/** Inline name field: Enter saves, Escape or blur with nothing typed cancels. */
export function NameInput({ label, placeholder, defaultValue, onDone, className = 'lib-name-input' }: {
  label: string;
  placeholder?: string;
  defaultValue?: string;
  className?: string;
  onDone: (name: string | null) => void;
}) {
  const done = useRef(false);
  const finish = (name: string | null) => {
    if (done.current) return; // Enter then the blur that follows unmounting
    done.current = true;
    onDone(name);
  };
  return (
    <input
      className={className}
      aria-label={label}
      placeholder={placeholder ?? label}
      defaultValue={defaultValue}
      autoFocus
      onFocus={(e) => {
        if (defaultValue) e.currentTarget.select();
      }}
      onKeyDown={(e) => {
        e.stopPropagation(); // Escape here cancels the field, not the search
        if (e.key === 'Enter' && e.currentTarget.value.trim()) finish(e.currentTarget.value.trim());
        if (e.key === 'Escape') finish(null);
      }}
      onBlur={(e) => finish(e.currentTarget.value.trim() || null)}
    />
  );
}
