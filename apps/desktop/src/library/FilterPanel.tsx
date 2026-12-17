import { useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { useApp } from '../app/state';
import { emptyFilters, useFilterFacets, useSidebar, type Filters, type Scope } from '../client';
import { folderPath } from '../inspector/names';
import { personLabel } from '../manage/EntityDialog';
import { openCatalogList } from '../manage/ManageHost';
import { Avatar, Checkbox, Icon, IconButton } from '../ui';
import { datePresets, filterChips, hasFilters } from './filters';
import type { Catalog } from './items';
import { SaveView, takeFiltersFocusRequest, togglePinWithToast } from './LibraryHead';

type FacetKey = 'folderIds' | 'categoryIds' | 'personIds' | 'tagIds';
type ExcludeFacetKey = 'excludeFolderIds' | 'excludeCategoryIds' | 'excludePersonIds' | 'excludeTagIds';
type StatusKey = 'unfiledOnly' | 'uncategorizedOnly' | 'undatedOnly' | 'hasNotes' | 'starredOnly';

interface FacetOption {
  id: string;
  label: string;
  /** Short name for toasts (a folder's own name, not its path). */
  name?: string;
  count: number;
  lead: ReactNode;
}

interface Facet {
  key: FacetKey;
  excludeKey: ExcludeFacetKey;
  title: string;
  /** Plural for "Show all 8 folders". */
  noun: string;
  matchAll?: 'matchAllTags' | 'matchAllPeople';
  /** Rows can be pinned to the sidebar (folders and categories). */
  pinKind?: 'folder' | 'category';
  options: FacetOption[];
}

interface StatusOption {
  key: StatusKey;
  label: string;
  count: number;
  lead: ReactNode;
}

/** Rows a facet shows (plus any included/excluded ones) before "Show all", while not searching. */
const CAP = 5;

function scopeKey(scope: Scope): string {
  return 'id' in scope ? `${scope.kind}:${scope.id}` : scope.kind;
}

function byCountThenName(a: { count: number; label: string }, b: { count: number; label: string }): number {
  return b.count - a.count || a.label.localeCompare(b.label, undefined, { sensitivity: 'base' });
}

/**
 * The Library's Filters side panel: one search over every facet, live SQLite cross-facet counts,
 * multi-select include/exclude rows, metadata/status toggles, date presets and custom range.
 * Docked beside the list in Gallery and List; a slide-over drawer in Split and narrow windows.
 */
export function FilterPanel({ catalog, drawer }: { catalog: Catalog; drawer: boolean }) {
  const scope = useApp((s) => s.scope);
  const filters = useApp((s) => s.filters);
  const setFilters = useApp((s) => s.setFilters);
  const setFiltersOpen = useApp((s) => s.setFiltersOpen);
  const { data } = useSidebar();
  const facetsReq = useMemo(() => ({ scope, filters }), [scope, filters]);
  const { data: facetsData } = useFilterFacets(facetsReq);
  const [q, setQ] = useState('');
  const panel = useRef<HTMLElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const needle = q.trim().toLowerCase();
  const active = filterChips(filters, catalog).length;
  const currentScopeKey = scopeKey(scope);

  // Clear stale filter-panel search whenever the user switches to a different scope.
  useEffect(() => {
    setQ('');
  }, [currentScopeKey]);

  // Focus the search only when asked for (the Filters button, F) or as a modal drawer; a panel that is
  // simply open by default, or reappears on returning to the Library, never takes focus from the page.
  useEffect(() => {
    if (takeFiltersFocusRequest() || drawer) search.current?.focus();
  }, []); // on mount only

  const close = () => {
    if (panel.current?.contains(document.activeElement)) document.getElementById('lib-filters-toggle')?.focus();
    setFiltersOpen(false);
  };

  const facetMaps = useMemo(() => {
    if (!facetsData) return null;
    const toMap = (list: { id: string; count: number }[]) => new Map(list.map((x) => [x.id, x.count]));
    return {
      folders: toMap(facetsData.folders),
      categories: toMap(facetsData.categories),
      people: toMap(facetsData.people),
      tags: toMap(facetsData.tags),
    };
  }, [facetsData]);

  const fallbackLibrary = scope.kind === 'library' && !hasFilters(filters);
  const countOf = (kind: 'folders' | 'categories' | 'people' | 'tags', id: string, fallback: number): number =>
    facetMaps ? (facetMaps[kind].get(id) ?? 0) : fallbackLibrary ? fallback : 0;

  const available = (key: FacetKey, excludeKey: ExcludeFacetKey, options: FacetOption[]): FacetOption[] => {
    const picked = filters[key];
    const excluded = filters[excludeKey];
    return options
      .filter((o) => o.count > 0 || picked.includes(o.id) || excluded.includes(o.id))
      .sort(byCountThenName);
  };

  const folders = data?.folders ?? [];
  const people = data?.people ?? [];

  const facets: Facet[] = [
    ...(scope.kind === 'folder' ? [] : [{
      key: 'folderIds' as const,
      excludeKey: 'excludeFolderIds' as const,
      title: 'Folders',
      noun: 'folders',
      pinKind: 'folder' as const,
      options: available(
        'folderIds',
        'excludeFolderIds',
        folders.map((f) => ({
          id: f.id,
          label: folderPath(catalog, f.id),
          name: f.name,
          count: countOf('folders', f.id, f.documentCount),
          lead: <Icon name="folder" size={13} />,
        })),
      ),
    }]),
    ...(scope.kind === 'category' ? [] : [{
      key: 'categoryIds' as const,
      excludeKey: 'excludeCategoryIds' as const,
      title: 'Categories',
      noun: 'categories',
      pinKind: 'category' as const,
      options: available(
        'categoryIds',
        'excludeCategoryIds',
        (data?.categories ?? []).map((c) => ({
          id: c.id,
          label: c.name,
          count: countOf('categories', c.id, c.documentCount),
          lead: <span className="lib-fp-dot" style={{ '--cat-color': c.color ?? 'var(--ink-3)' } as CSSProperties} />,
        })),
      ),
    }]),
    ...(scope.kind === 'person' ? [] : [{
      key: 'personIds' as const,
      excludeKey: 'excludePersonIds' as const,
      title: 'People',
      noun: 'people',
      matchAll: 'matchAllPeople' as const,
      options: available(
        'personIds',
        'excludePersonIds',
        people.map((p) => ({
          id: p.id,
          label: personLabel(p, people),
          count: countOf('people', p.id, p.documentCount),
          lead: <span aria-hidden="true"><Avatar name={p.name} seed={p.id} size={16} /></span>,
        })),
      ),
    }]),
    {
      key: 'tagIds',
      excludeKey: 'excludeTagIds',
      title: 'Tags',
      noun: 'tags',
      matchAll: 'matchAllTags',
      options: available(
        'tagIds',
        'excludeTagIds',
        (data?.tags ?? []).map((t) => ({
          id: t.id,
          label: t.name,
          count: countOf('tags', t.id, t.documentCount),
          lead: <Icon name="tag" size={13} />,
        })),
      ),
    },
  ];
  const visible = facets.filter((f) => f.options.some((o) => o.label.toLowerCase().includes(needle)));

  const allStatus: StatusOption[] = [
    ...(scope.kind === 'folder' ? [] : [{
      key: 'unfiledOnly' as const,
      label: 'Unfiled',
      count: facetsData?.unfiledCount ?? 0,
      lead: <Icon name="folder" size={13} />,
    }]),
    ...(scope.kind === 'category' ? [] : [{
      key: 'uncategorizedOnly' as const,
      label: 'Uncategorized',
      count: facetsData?.uncategorizedCount ?? 0,
      lead: <span className="lib-fp-dot lib-fp-dot-empty" aria-hidden="true" />,
    }]),
    {
      key: 'undatedOnly',
      label: 'Undated',
      count: facetsData?.undatedCount ?? 0,
      lead: <Icon name="clock" size={13} />,
    },
    {
      key: 'hasNotes',
      label: 'Has notes',
      count: facetsData?.hasNotesCount ?? 0,
      lead: <Icon name="note" size={13} />,
    },
    ...(scope.kind === 'starred' ? [] : [{
      key: 'starredOnly' as const,
      label: 'Starred',
      count: facetsData?.starredCount ?? 0,
      lead: <Icon name="star" size={13} />,
    }]),
  ];
  const statusOptions = allStatus.filter((o) => o.count > 0 || filters[o.key]);
  const shownStatus = needle ? statusOptions.filter((o) => o.label.toLowerCase().includes(needle)) : statusOptions;

  const presets = datePresets();
  const shownPresets = needle ? presets.filter((p) => p.label.toLowerCase().includes(needle)) : presets;

  return (
    <>
      {drawer && (
        <div
          className="lib-fp-scrim"
          aria-hidden="true"
          onMouseDown={(e) => {
            e.preventDefault(); // keep focus in the panel so close() can hand it back to the toggle
            close();
          }}
        />
      )}
      <aside
        ref={panel}
        id="lib-filters"
        className="lib-fp"
        data-mode={drawer ? 'drawer' : 'docked'}
        aria-label="Filters"
        onKeyDown={(e) => {
          if (e.key !== 'Escape' || e.defaultPrevented) return;
          e.preventDefault(); // the frame's Escape chain skips handled keys
          close();
        }}
      >
        <div className="lib-fp-head">
          <div className="lib-fp-title-row">
            <h2 className="lib-fp-title">
              Filters{active > 0 && <span className="lib-tool-count mono">{active}</span>}
            </h2>
            <IconButton icon="close" size={14} label="Hide filters" className="lib-fp-close" onClick={close} />
          </div>
          <div className="lib-fp-search-wrap">
            <span className="lib-fp-search-icon" aria-hidden="true">
              <Icon name="search" size={13} />
            </span>
            <input
              ref={search}
              type="search"
              className="lib-fp-search"
              placeholder="Search filters…"
              aria-label="Search filters"
              value={q}
              onChange={(e) => setQ(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape' && q) {
                  e.stopPropagation();
                  setQ('');
                }
              }}
            />
          </div>
        </div>
        <div className="lib-fp-body">
          {visible.map((f) => (
            <FacetSection key={f.key} facet={f} needle={needle} filters={filters} onChange={setFilters} />
          ))}
          {shownStatus.length > 0 && (
            <StatusSection options={shownStatus} needle={needle} filters={filters} onChange={setFilters} />
          )}
          {shownPresets.length > 0 && (
            <DateSection presets={shownPresets} needle={needle} filters={filters} onChange={setFilters} />
          )}
          {visible.length === 0 && shownStatus.length === 0 && shownPresets.length === 0 && (
            <p className="lib-fp-none">No matches</p>
          )}
        </div>
        <div className="lib-fp-foot">
          <button type="button" className="lib-link" disabled={!active} onClick={() => setFilters(emptyFilters())}>
            Clear filters
          </button>
          {active > 0 && <SaveView />}
          <button type="button" className="lib-link lib-fp-manage" onClick={openCatalogList}>
            Manage folders, categories &amp; tags…
          </button>
        </div>
      </aside>
    </>
  );
}

/** Shared collapsible section header with chevron, active count / total count, and quick Clear. */
function SectionHead({
  id,
  title,
  expanded,
  onToggle,
  totalCount,
  activeCount,
  onClear,
}: {
  id: string;
  title: string;
  expanded: boolean;
  onToggle: () => void;
  totalCount?: number;
  activeCount: number;
  onClear: () => void;
}) {
  return (
    <div className="lib-fp-sec-head">
      <button type="button" className="lib-fp-sec-toggle" aria-expanded={expanded} onClick={onToggle}>
        <span className={`lib-fp-chev${expanded ? ' is-open' : ''}`} aria-hidden="true">
          <Icon name="right" size={11} />
        </span>
        <span id={id}>{title}</span>
        {activeCount > 0 ? (
          <span className="lib-fp-sec-active mono" aria-hidden="true">{activeCount}</span>
        ) : totalCount !== undefined ? (
          <span className="lib-fp-sec-total mono" aria-hidden="true">{totalCount}</span>
        ) : null}
      </button>
      {activeCount > 0 && (
        <button
          type="button"
          className="lib-fp-sec-clear"
          aria-label={`Clear ${title.toLowerCase()} filters`}
          onClick={onClear}
        >
          Clear
        </button>
      )}
    </div>
  );
}

/** One facet: collapsible checkbox rows with per-row exclude toggle and Match all switch. */
function FacetSection({ facet, needle, filters, onChange }: { facet: Facet; needle: string; filters: Filters; onChange: (f: Filters) => void }) {
  const [open, setOpen] = useState(true);
  const [all, setAll] = useState(false);
  const pinnedItems = useApp((s) => s.pinnedItems);
  const picked = filters[facet.key];
  const excluded = filters[facet.excludeKey];
  const activeCount = picked.length + excluded.length;
  const expanded = Boolean(needle) || open;
  const matches = needle ? facet.options.filter((o) => o.label.toLowerCase().includes(needle)) : facet.options;
  const shown = needle || all ? matches : matches.filter((o, i) => i < CAP || picked.includes(o.id) || excluded.includes(o.id));
  const headId = `lib-fp-${facet.key}`;

  const toggleInclude = (id: string) => {
    const nextPicked = picked.includes(id) ? picked.filter((x) => x !== id) : [...picked, id];
    const nextExcluded = excluded.includes(id) ? excluded.filter((x) => x !== id) : excluded;
    onChange({ ...filters, [facet.key]: nextPicked, [facet.excludeKey]: nextExcluded });
  };

  const toggleExclude = (id: string) => {
    const nextExcluded = excluded.includes(id) ? excluded.filter((x) => x !== id) : [...excluded, id];
    const nextPicked = picked.includes(id) ? picked.filter((x) => x !== id) : picked;
    onChange({ ...filters, [facet.key]: nextPicked, [facet.excludeKey]: nextExcluded });
  };

  const clearSection = () => {
    const patch: Partial<Filters> = { [facet.key]: [], [facet.excludeKey]: [] };
    if (facet.matchAll) patch[facet.matchAll] = false;
    onChange({ ...filters, ...patch });
  };

  return (
    <div className="lib-fp-sec" role="group" aria-labelledby={headId}>
      <SectionHead
        id={headId}
        title={facet.title}
        expanded={expanded}
        onToggle={() => setOpen((v) => !v)}
        totalCount={facet.options.length}
        activeCount={activeCount}
        onClear={clearSection}
      />
      {expanded && (
        <>
          <div className="lib-fp-opts">
            {shown.map((o) => {
              const isIncluded = picked.includes(o.id);
              const isExcluded = excluded.includes(o.id);
              const pinKind = facet.pinKind;
              const isPinned = !!pinKind && pinnedItems.some((p) => p.kind === pinKind && p.id === o.id);
              const pinLabel = isPinned ? `Unpin ${o.label} from sidebar` : `Pin ${o.label} to sidebar`;
              return (
                <div key={o.id} className={`lib-fp-opt-row${isExcluded ? ' is-excluded' : ''}`}>
                  <Checkbox className="lib-fp-opt" checked={isIncluded} onChange={() => toggleInclude(o.id)}>
                    {o.lead}
                    <span className="trunc grow">{o.label}</span>
                    <span className="lib-fp-count mono">{o.count}</span>
                  </Checkbox>
                  {pinKind && (
                    <button
                      type="button"
                      className="lib-fp-pin"
                      aria-pressed={isPinned}
                      aria-label={pinLabel}
                      title={pinLabel}
                      onClick={(e) => {
                        e.preventDefault();
                        e.stopPropagation(); // pinning never toggles the filter
                        togglePinWithToast({ kind: pinKind, id: o.id }, o.name ?? o.label);
                      }}
                    >
                      <Icon name="pin" size={12} />
                    </button>
                  )}
                  <button
                    type="button"
                    className="lib-fp-exclude"
                    aria-pressed={isExcluded}
                    aria-label={isExcluded ? `Stop excluding ${o.label}` : `Exclude ${o.label}`}
                    title={isExcluded ? `Stop excluding ${o.label}` : `Exclude ${o.label}`}
                    onClick={() => toggleExclude(o.id)}
                  >
                    <Icon name="minus" size={11} />
                  </button>
                </div>
              );
            })}
          </div>
          {!needle && matches.length > CAP && (
            <button type="button" className="lib-link lib-fp-more" onClick={() => setAll(!all)}>
              {all ? 'Show less' : `Show all ${matches.length} ${facet.noun}`}
            </button>
          )}
          {facet.matchAll && picked.length >= 2 && (
            <Checkbox
              className="lib-fp-match"
              checked={filters[facet.matchAll]}
              onChange={(e) => onChange({ ...filters, [facet.matchAll!]: e.target.checked })}
            >
              Match all
            </Checkbox>
          )}
        </>
      )}
    </div>
  );
}

/** Missing-metadata and document-status flags (Unfiled, Uncategorized, Undated, Has notes, Starred). */
function StatusSection({
  options,
  needle,
  filters,
  onChange,
}: {
  options: StatusOption[];
  needle: string;
  filters: Filters;
  onChange: (f: Filters) => void;
}) {
  const [open, setOpen] = useState(true);
  const activeCount = options.filter((o) => filters[o.key]).length;
  const expanded = Boolean(needle) || open;
  const clearStatus = () =>
    onChange({
      ...filters,
      unfiledOnly: false,
      uncategorizedOnly: false,
      undatedOnly: false,
      hasNotes: false,
      starredOnly: false,
    });

  return (
    <div className="lib-fp-sec" role="group" aria-labelledby="lib-fp-status">
      <SectionHead
        id="lib-fp-status"
        title="Status"
        expanded={expanded}
        onToggle={() => setOpen((v) => !v)}
        totalCount={options.length}
        activeCount={activeCount}
        onClear={clearStatus}
      />
      {expanded && (
        <div className="lib-fp-opts">
          {options.map((o) => (
            <div key={o.key} className="lib-fp-opt-row">
              <Checkbox
                className="lib-fp-opt"
                checked={filters[o.key]}
                onChange={(e) => onChange({ ...filters, [o.key]: e.target.checked })}
              >
                {o.lead}
                <span className="trunc grow">{o.label}</span>
                <span className="lib-fp-count mono">{o.count}</span>
              </Checkbox>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/** Collapsible Date section with quick presets and stacked From / To range inputs. */
function DateSection({
  presets,
  needle,
  filters,
  onChange,
}: {
  presets: ReturnType<typeof datePresets>;
  needle: string;
  filters: Filters;
  onChange: (f: Filters) => void;
}) {
  const [open, setOpen] = useState(true);
  const activeCount = filters.dateFrom || filters.dateTo ? 1 : 0;
  const expanded = Boolean(needle) || open;
  const preset = presets.find((p) => p.from === filters.dateFrom && p.to === filters.dateTo);

  return (
    <div className="lib-fp-sec" role="group" aria-labelledby="lib-fp-date">
      <SectionHead
        id="lib-fp-date"
        title="Date"
        expanded={expanded}
        onToggle={() => setOpen((v) => !v)}
        activeCount={activeCount}
        onClear={() => onChange({ ...filters, dateFrom: null, dateTo: null })}
      />
      {expanded && (
        <>
          <div className="lib-fp-pills">
            {presets.map((p) => (
              <button
                key={p.id}
                type="button"
                className="lib-fp-pill"
                aria-pressed={preset?.id === p.id}
                onClick={() =>
                  onChange({
                    ...filters,
                    dateFrom: preset?.id === p.id ? null : p.from,
                    dateTo: preset?.id === p.id ? null : p.to,
                  })
                }
              >
                {p.label}
              </button>
            ))}
          </div>
          {!needle && (
            <div className="lib-fp-range">
              <label className="lib-range">
                <span className="lib-range-label">From</span>
                <input
                  type="date"
                  value={filters.dateFrom ?? ''}
                  max={filters.dateTo ?? undefined}
                  onChange={(e) => onChange({ ...filters, dateFrom: e.target.value || null })}
                />
              </label>
              <label className="lib-range">
                <span className="lib-range-label">To</span>
                <input
                  type="date"
                  value={filters.dateTo ?? ''}
                  min={filters.dateFrom ?? undefined}
                  onChange={(e) => onChange({ ...filters, dateTo: e.target.value || null })}
                />
              </label>
            </div>
          )}
        </>
      )}
    </div>
  );
}
