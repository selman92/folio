import type { DocDate } from '../client/generated';

/** Decimal units, as file managers show them: 385 KB, 1.1 MB. */
export function formatBytes(bytes: number): string {
  if (bytes < 1000) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / 1000;
  let i = 0;
  while (value >= 1000 && i < units.length - 1) {
    value /= 1000;
    i++;
  }
  return `${value >= 10 ? Math.round(value) : value.toFixed(1)} ${units[i]}`;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "Dec 9" (short, this year only) or "Dec 9, 2026", honouring the date's precision. */
export function formatDocDate(date: DocDate | null, style: 'short' | 'long' = 'short'): string {
  if (!date) return 'Undated';
  const [y, m, d] = date.value.split('-').map(Number);
  if (date.precision === 'year') return String(y);
  if (date.precision === 'month') return `${MONTHS[m - 1]} ${y}`;
  return style === 'short' && y === new Date().getFullYear() ? `${MONTHS[m - 1]} ${d}` : `${MONTHS[m - 1]} ${d}, ${y}`;
}

/** Local time of a note: "Dec 4 · 14:32" this year, "Dec 4, 2025 · 14:32" otherwise. */
export function formatNoteTimestamp(ms: number): string {
  const d = new Date(ms);
  const day = `${MONTHS[d.getMonth()]} ${d.getDate()}`;
  const year = d.getFullYear() === new Date().getFullYear() ? '' : `, ${d.getFullYear()}`;
  return `${day}${year} · ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}
