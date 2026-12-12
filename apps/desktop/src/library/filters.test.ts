import { describe, expect, it } from 'vitest';
import type { Filters } from '../client';
import { filterChips, hasFilters, viewFilters, type CatalogLookup } from './filters';

const none: Filters = { folderIds: [], categoryIds: [], tagIds: [], personIds: [], dateFrom: null, dateTo: null, matchAllTags: false, matchAllPeople: false };
const catalog: CatalogLookup = {
  folders: new Map([['f1', { name: 'Home' }]]),
  categories: new Map([['c1', { name: 'Contract', color: '#c0392b' }]]),
  tags: new Map([['t1', { name: 'Rent' }]]),
  people: new Map([['p1', { name: 'Ada Kaya' }]]),
};
const today = new Date(2026, 11, 12);

describe('filter chips', () => {
  it('makes one removable chip per constraint, and removing one keeps the rest', () => {
    const f: Filters = { ...none, categoryIds: ['c1'], tagIds: ['t1', 'gone'], personIds: ['p1'], dateFrom: '2026-01-01', dateTo: '2026-12-31' };
    const chips = filterChips(f, catalog, today);
    expect(chips.map((c) => c.label)).toEqual(['Contract', 'Rent', 'Missing tag', 'Ada Kaya', '2026']);
    expect(chips[0].color).toBe('#c0392b');

    const withoutRent = chips[1].without;
    expect(withoutRent.tagIds).toEqual(['gone']);
    expect(withoutRent.categoryIds).toEqual(['c1']);
    expect(chips[4].without).toMatchObject({ dateFrom: null, dateTo: null, personIds: ['p1'] });
  });

  it('labels custom date ranges and reports whether anything is filtered', () => {
    const [chip] = filterChips({ ...none, dateFrom: '2026-03-02' }, catalog, today);
    expect(chip.label).toMatch(/^From /);
    expect(hasFilters(none)).toBe(false);
    expect(hasFilters(viewFilters({ kind: 'person', id: 'p1' }, none))).toBe(true);
    expect(viewFilters({ kind: 'folder', id: 'f1' }, { ...none, folderIds: ['f1'] }).folderIds).toEqual(['f1']);
  });
});
