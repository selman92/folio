import { describe, expect, it } from 'vitest';
import { clickSelection, rangeBetween } from './selection';

const ids = ['a', 'b', 'c', 'd', 'e'];

describe('range selection', () => {
  it('selects the inclusive range in list order, whichever way it runs', () => {
    expect(rangeBetween(ids, 'b', 'd')).toEqual(['b', 'c', 'd']);
    expect(rangeBetween(ids, 'd', 'b')).toEqual(['b', 'c', 'd']);
    expect(rangeBetween(ids, null, 'c')).toEqual(['c']);
    expect(rangeBetween(ids, 'gone', 'c')).toEqual(['c']);
  });

  it('shift-click replaces the selection and keeps the anchor; ctrl-click toggles and moves it', () => {
    const toggled = clickSelection(ids, [], null, 'b', { range: false, toggle: true });
    expect(toggled).toEqual({ selection: ['b'], anchor: 'b' });
    const ranged = clickSelection(ids, ['b', 'e'], 'b', 'd', { range: true, toggle: false });
    expect(ranged).toEqual({ selection: ['b', 'c', 'd'], anchor: 'b' });
    const shrunk = clickSelection(ids, ranged!.selection, 'b', 'a', { range: true, toggle: false });
    expect(shrunk).toEqual({ selection: ['a', 'b'], anchor: 'b' });
    expect(clickSelection(ids, ['a', 'b'], 'b', 'a', { range: false, toggle: true })).toEqual({ selection: ['b'], anchor: 'a' });
  });

  it('a plain click selects nothing (it opens)', () => {
    expect(clickSelection(ids, ['a'], 'a', 'c', { range: false, toggle: false })).toBeNull();
  });
});
