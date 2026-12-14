import type { Filters, Scope } from '../client';
import { formatDocDate, type IconName } from '../ui';

interface Named { name: string }
/** The ID lookups `useCatalog()` returns. */
export interface CatalogLookup {
  folders: Map<string, Named>;
  categories: Map<string, Named & { color: string | null }>;
  tags: Map<string, Named>;
  people: Map<string, Named>;
}

export interface FilterChip {
  key: string;
  label: string;
  icon?: IconName;
  color?: string;
  /** The filters with this constraint removed. */
  without: Filters;
}

const iso = (d: Date) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

/** Date-range presets offered in the Filters menu, relative to `today`. */
export function datePresets(today = new Date()): { id: string; label: string; from: string; to: string }[] {
  const y = today.getFullYear();
  const m = today.getMonth();
  return [
    { id: 'date:month', label: 'This month', from: iso(new Date(y, m, 1)), to: iso(new Date(y, m + 1, 0)) },
    { id: 'date:3months', label: 'Last 3 months', from: iso(new Date(y, m - 2, 1)), to: iso(today) },
    { id: 'date:year', label: `${y}`, from: `${y}-01-01`, to: `${y}-12-31` },
    { id: 'date:lastyear', label: `${y - 1}`, from: `${y - 1}-01-01`, to: `${y - 1}-12-31` },
  ];
}

function dateLabel(from: string | null, to: string | null, today: Date): string {
  const preset = datePresets(today).find((p) => p.from === from && p.to === to);
  if (preset) return preset.label;
  const long = (v: string) => formatDocDate({ value: v, precision: 'day', source: 'user' }, 'long');
  if (from && to) return `${long(from)} – ${long(to)}`;
  return from ? `From ${long(from)}` : `Until ${long(to!)}`;
}

type IdListKey =
  | 'folderIds'
  | 'categoryIds'
  | 'tagIds'
  | 'personIds'
  | 'excludeFolderIds'
  | 'excludeCategoryIds'
  | 'excludeTagIds'
  | 'excludePersonIds';

/** One removable chip per constraint, in facet order. Missing IDs stay visible so they can be removed. */
export function filterChips(f: Filters, catalog: CatalogLookup, today = new Date()): FilterChip[] {
  const drop = (key: IdListKey, id: string): Filters => ({
    ...f,
    [key]: f[key].filter((x) => x !== id),
  });
  const chips: FilterChip[] = [
    ...f.folderIds.map((id) => ({ key: `f:${id}`, label: catalog.folders.get(id)?.name ?? 'Missing folder', icon: 'folder' as const, without: drop('folderIds', id) })),
    ...f.excludeFolderIds.map((id) => ({ key: `ef:${id}`, label: `Not ${catalog.folders.get(id)?.name ?? 'Missing folder'}`, icon: 'folder' as const, without: drop('excludeFolderIds', id) })),
    ...f.categoryIds.map((id) => {
      const c = catalog.categories.get(id);
      return { key: `c:${id}`, label: c?.name ?? 'Missing category', color: c?.color ?? undefined, without: drop('categoryIds', id) };
    }),
    ...f.excludeCategoryIds.map((id) => {
      const c = catalog.categories.get(id);
      return { key: `ec:${id}`, label: `Not ${c?.name ?? 'Missing category'}`, color: c?.color ?? undefined, without: drop('excludeCategoryIds', id) };
    }),
    ...f.tagIds.map((id) => ({ key: `t:${id}`, label: catalog.tags.get(id)?.name ?? 'Missing tag', icon: 'tag' as const, without: drop('tagIds', id) })),
    ...f.excludeTagIds.map((id) => ({ key: `et:${id}`, label: `Not ${catalog.tags.get(id)?.name ?? 'Missing tag'}`, icon: 'tag' as const, without: drop('excludeTagIds', id) })),
    ...f.personIds.map((id) => ({ key: `p:${id}`, label: catalog.people.get(id)?.name ?? 'Missing person', without: drop('personIds', id) })),
    ...f.excludePersonIds.map((id) => ({ key: `ep:${id}`, label: `Not ${catalog.people.get(id)?.name ?? 'Missing person'}`, without: drop('excludePersonIds', id) })),
  ];
  if (f.unfiledOnly) chips.push({ key: 's:unfiled', label: 'Unfiled', icon: 'folder', without: { ...f, unfiledOnly: false } });
  if (f.uncategorizedOnly) chips.push({ key: 's:uncat', label: 'Uncategorized', without: { ...f, uncategorizedOnly: false } });
  if (f.undatedOnly) chips.push({ key: 's:undated', label: 'Undated', icon: 'clock', without: { ...f, undatedOnly: false } });
  if (f.hasNotes) chips.push({ key: 's:notes', label: 'Has notes', icon: 'note', without: { ...f, hasNotes: false } });
  if (f.starredOnly) chips.push({ key: 's:starred', label: 'Starred', icon: 'star', without: { ...f, starredOnly: false } });
  if (f.dateFrom || f.dateTo) {
    chips.push({ key: 'date', label: dateLabel(f.dateFrom, f.dateTo, today), icon: 'clock', without: { ...f, dateFrom: null, dateTo: null } });
  }
  return chips;
}

export function hasFilters(f: Filters): boolean {
  return !!(
    f.folderIds.length ||
    f.categoryIds.length ||
    f.tagIds.length ||
    f.personIds.length ||
    f.excludeFolderIds.length ||
    f.excludeCategoryIds.length ||
    f.excludeTagIds.length ||
    f.excludePersonIds.length ||
    f.unfiledOnly ||
    f.uncategorizedOnly ||
    f.undatedOnly ||
    f.hasNotes ||
    f.starredOnly ||
    f.dateFrom ||
    f.dateTo
  );
}

/** Filters for "Save as view": the current constraints plus a folder, category or person scope. */
export function viewFilters(scope: Scope, f: Filters): Filters {
  const add = (list: string[], id: string) => (list.includes(id) ? list : [...list, id]);
  if (scope.kind === 'folder') return { ...f, folderIds: add(f.folderIds, scope.id) };
  if (scope.kind === 'category') return { ...f, categoryIds: add(f.categoryIds, scope.id) };
  if (scope.kind === 'person') return { ...f, personIds: add(f.personIds, scope.id) };
  return f;
}
