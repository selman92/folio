/** Renders text with <mark> over contract match offsets (zero-based, half-open UTF-16). */
export function Highlight({ text, offsets }: { text: string; offsets: readonly (readonly [number, number])[] }) {
  if (!offsets.length) return <>{text}</>;
  const parts = [];
  let at = 0;
  for (const [start, end] of [...offsets].sort((a, b) => a[0] - b[0])) {
    if (start < at || end <= start) continue; // overlapping or empty
    if (start > at) parts.push(text.slice(at, start));
    parts.push(<mark key={start}>{text.slice(start, end)}</mark>);
    at = end;
  }
  parts.push(text.slice(at));
  return <>{parts}</>;
}
