interface AvatarProps {
  name: string;
  /** Stable key for the colour tone, usually the person ID. */
  seed: string;
  size?: number;
  /** Tooltip, e.g. "Ada Kaya (Tenant)". */
  title?: string;
}

export function initials(name: string): string {
  const parts = name.trim().split(/\s+/);
  return ((parts[0]?.[0] ?? '') + (parts.length > 1 ? parts[parts.length - 1][0] : '')).toUpperCase();
}

function tone(seed: string): number {
  let sum = 0;
  for (const ch of seed) sum += ch.charCodeAt(0);
  return sum % 3;
}

export function Avatar({ name, seed, size = 20, title }: AvatarProps) {
  return (
    <span
      className={`avatar av-${tone(seed)}`}
      style={{ width: size, height: size, fontSize: Math.round(size * 0.45) }}
      title={title ?? name}
      aria-label={title ?? name}
      role="img"
    >
      {initials(name)}
    </span>
  );
}

/** Overlapping avatars for the people on a document. */
export function AvatarStack({ people }: { people: { id: string; name: string; role?: string | null }[] }) {
  if (!people.length) return null;
  return (
    <span className="avatar-stack">
      {people.map((p, i) => (
        <Avatar key={`${p.id}:${i}`} name={p.name} seed={p.id} title={p.role ? `${p.name} (${p.role})` : p.name} />
      ))}
    </span>
  );
}
