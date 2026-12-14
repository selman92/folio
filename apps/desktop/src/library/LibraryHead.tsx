import { useRef, useState } from 'react';
import { useApp } from '../app/state';
import { useClient, useSidebar, type Filters, type Folder, type Scope, type SortOrder } from '../client';
import { InboxOrganizer } from '../inbox/InboxOrganizer';
import { personLabel } from '../manage/EntityDialog';
import { openCatalogList } from '../manage/ManageHost';
import { Button, Chip, Icon, IconButton, OptionMenu, type MenuOption } from '../ui';
import { saveCurrentView } from './actions';
import { datePresets, filterChips } from './filters';
import type { Catalog } from './items';

const NAMED: Record<string, string> = { library: 'Library', inbox: 'Inbox', starred: 'Starred', recent: 'Recent', trash: 'Trash' };

export function scopeTitle(s: Scope, catalog: Catalog): string {
  if (s.kind === 'folder') return catalog.folders.get(s.id)?.name ?? 'Folder';
  if (s.kind === 'person') return catalog.people.get(s.id)?.name ?? 'Person';
  if (s.kind === 'savedView') return catalog.savedViews.get(s.id)?.name ?? 'Saved view';
  return NAMED[s.kind];
}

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

/** Scope title and count, category chips, Filters and Sort menus, removable constraint chips. */
export function LibraryHead({ catalog, count, searching, sort, onSort }: Props) {
  const scope = useApp((s) => s.scope);
  const setScope = useApp((s) => s.setScope);
  const filters = useApp((s) => s.filters);
  const setFilters = useApp((s) => s.setFilters);
  const layout = useApp((s) => s.layout);
  const { data: sidebar } = useSidebar();
  const [organizing, setOrganizing] = useState(false);
  const chips = filterChips(filters, catalog);
  const view = scope.kind === 'savedView' ? catalog.savedViews.get(scope.id) : undefined;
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

  const categories = (sidebar?.categories ?? []).filter((c) => c.documentCount > 0 || filters.categoryIds.includes(c.id));
  const onlyCategory = (id: string | null) => setFilters({ ...filters, categoryIds: id && filters.categoryIds.join() !== id ? [id] : [] });
  const categoryRow = !(searching && split) && categories.length > 0 && (
    <div className="lib-cats" role="group" aria-label="Category">
      <Chip active={!filters.categoryIds.length} onClick={() => onlyCategory(null)}>All</Chip>
      {categories.map((c) => (
        <Chip key={c.id} active={filters.categoryIds.includes(c.id)} onClick={() => onlyCategory(c.id)}>
          {c.name}
        </Chip>
      ))}
    </div>
  );

  const canOrganizeInbox = scope.kind === 'inbox' && (count ?? 0) > 0;
  const canReorganizeFolder = scope.kind === 'folder' && (count ?? 0) > 0;
  const sortOptions = SORTS.filter((s) => searching || s.id !== 'relevance');
  const tools = (
    <div className="lib-tools">
      {!split && canOrganizeInbox && (
        <Button icon="spark" className="lib-tool lib-ai-tool" onClick={() => setOrganizing(true)}>
          Organize with AI
        </Button>
      )}
      {!split && canReorganizeFolder && (
        <Button icon="spark" className="lib-tool lib-ai-tool" onClick={() => setOrganizing(true)}>
          Reorganize with AI
        </Button>
      )}
      {split && canReorganizeFolder && (
        <IconButton
          icon="spark"
          size={14}
          label="Reorganize folder with AI"
          className="lib-ai-icon"
          onClick={() => setOrganizing(true)}
        />
      )}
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
            Doc date
          </button>
        </div>
      )}
      <FilterMenu filters={filters} onChange={setFilters} />
      <OptionMenu label="Sort by" options={sortOptions} value={[sort]} onChange={([s]) => onSort(s as SortOrder)}>
        <Button className="lib-tool" aria-label={`Sort: ${SORTS.find((s) => s.id === sort)?.label}`}>
          {SORTS.find((s) => s.id === sort)?.label}
        </Button>
      </OptionMenu>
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
          <span className="trunc">{scopeTitle(scope, catalog)}</span>
          {count !== undefined && <span className="lib-count mono">{count}</span>}
          {view?.broken && <span className="lib-flag" title="A person, tag or folder this view uses was removed">Broken filter</span>}
        </h1>
        {!split && categoryRow}
        {tools}
      </div>
      {split && canOrganizeInbox && (
        <button type="button" className="lib-ai-bar" onClick={() => setOrganizing(true)}>
          <Icon name="spark" size={14} />
          <span className="trunc grow">Organize Inbox with AI</span>
          <Icon name="right" size={13} />
        </button>
      )}
      {split && categoryRow}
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
                  {sub.documentCount} {sub.documentCount === 1 ? 'file' : 'files'}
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
          <SaveView />
        </div>
      )}
      {organizing && (
        <InboxOrganizer
          scope={scope.kind === 'folder' ? scope : undefined}
          scopeLabel={scope.kind === 'folder' ? scopeTitle(scope, catalog) : undefined}
          onClose={() => setOrganizing(false)}
        />
      )}
    </div>
  );
}

/** One searchable multi-select over categories, tags, people and date presets, with a custom range below. */
function FilterMenu({ filters, onChange }: { filters: Filters; onChange: (f: Filters) => void }) {
  const { data } = useSidebar();
  const presets = datePresets();
  const options: MenuOption[] = [
    ...(data?.categories ?? []).map((c) => ({ id: `c:${c.id}`, label: c.name, color: c.color ?? undefined, hint: 'Category' })),
    ...(data?.tags ?? []).map((t) => ({ id: `t:${t.id}`, label: t.name, icon: 'tag' as const, hint: 'Tag' })),
    ...(data?.people ?? []).map((p, _, all) => ({ id: `p:${p.id}`, label: personLabel(p, all), hint: 'Person' })),
    ...presets.map((d) => ({ id: d.id, label: d.label, icon: 'clock' as const, hint: 'Date' })),
  ];
  const preset = presets.find((p) => p.from === filters.dateFrom && p.to === filters.dateTo);
  const value = [
    ...filters.categoryIds.map((id) => `c:${id}`),
    ...filters.tagIds.map((id) => `t:${id}`),
    ...filters.personIds.map((id) => `p:${id}`),
    ...(preset ? [preset.id] : []),
  ];
  const active = value.length + ((filters.dateFrom || filters.dateTo) && !preset ? 1 : 0) + filters.folderIds.length;

  const change = (ids: string[]) => {
    const of = (prefix: string) => ids.filter((x) => x.startsWith(prefix)).map((x) => x.slice(prefix.length));
    // Date presets are exclusive: the one just picked wins; unpicking all clears the range.
    const dates = ids.filter((x) => x.startsWith('date:'));
    const picked = presets.find((p) => p.id === (dates.find((d) => !value.includes(d)) ?? dates[0]));
    const keepCustom = !dates.length && !preset;
    onChange({
      ...filters,
      categoryIds: of('c:'),
      tagIds: of('t:'),
      personIds: of('p:'),
      dateFrom: picked?.from ?? (keepCustom ? filters.dateFrom : null),
      dateTo: picked?.to ?? (keepCustom ? filters.dateTo : null),
    });
  };

  return (
    <OptionMenu
      label="Filters"
      options={options}
      value={value}
      onChange={change}
      multiple
      searchable
      placeholder="Category, tag, person, date…"
      footer={(close) => (
        <>
          <label className="lib-range">
            From
            <input type="date" value={filters.dateFrom ?? ''} max={filters.dateTo ?? undefined} onChange={(e) => onChange({ ...filters, dateFrom: e.target.value || null })} />
          </label>
          <label className="lib-range">
            To
            <input type="date" value={filters.dateTo ?? ''} min={filters.dateFrom ?? undefined} onChange={(e) => onChange({ ...filters, dateTo: e.target.value || null })} />
          </label>
          <button type="button" className="mng-filters-link" onClick={() => { close(); openCatalogList(); }}>
            Manage tags and categories…
          </button>
        </>
      )}
    >
      <Button className={`lib-tool${active ? ' is-active' : ''}`} aria-label={active ? `Filters, ${active} active` : 'Filters'}>
        Filters{active > 0 && <span className="lib-tool-count mono">{active}</span>}
      </Button>
    </OptionMenu>
  );
}

/** "Save as view": names the current constraints as a saved view. */
function SaveView() {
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
