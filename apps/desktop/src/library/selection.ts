/** Click semantics shared by rows, cards and table rows (plan §02 "Organize"). */

export interface ClickMods {
  /** Shift: select the range from the anchor. */
  range: boolean;
  /** Ctrl/Cmd (or the hover checkbox): toggle one item. */
  toggle: boolean;
}

/** Inclusive slice of `ids` between two IDs, in list order. Unknown anchor: just the target. */
export function rangeBetween(ids: readonly string[], anchor: string | null, target: string): string[] {
  const a = anchor === null ? -1 : ids.indexOf(anchor);
  const b = ids.indexOf(target);
  if (b < 0) return [];
  if (a < 0) return [target];
  return ids.slice(Math.min(a, b), Math.max(a, b) + 1);
}

/**
 * Next selection and anchor for a modified click, or null for a plain click (which opens).
 * Shift replaces the selection with the anchor..target range and keeps the anchor;
 * toggle adds or removes one item and moves the anchor there.
 */
export function clickSelection(
  ids: readonly string[],
  selection: readonly string[],
  anchor: string | null,
  target: string,
  mods: ClickMods,
): { selection: string[]; anchor: string } | null {
  if (mods.range) return { selection: rangeBetween(ids, anchor, target), anchor: anchor ?? target };
  if (mods.toggle) {
    const next = selection.includes(target) ? selection.filter((x) => x !== target) : [...selection, target];
    return { selection: next, anchor: target };
  }
  return null;
}
