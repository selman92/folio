export function CategoryPill({ name, color }: { name: string; color?: string | null }) {
  return (
    <span className="cat-pill">
      <span className="cat-dot" style={{ background: color ?? 'var(--ink-3)' }} />
      {name}
    </span>
  );
}
