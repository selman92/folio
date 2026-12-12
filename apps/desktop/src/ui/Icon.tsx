/** Icon paths from the mockup: 24px grid, 1.65px stroke. */
export const ICONS = {
  lib: 'M4 5v14M9 5v14M14 6v13M18 5l3 14',
  inbox: 'M3 12l3-8h12l3 8v7a1 1 0 01-1 1H4a1 1 0 01-1-1z M3 13h5l2 3h4l2-3h5',
  star: 'M12 3l2.8 5.8 6.4.9-4.6 4.5 1.1 6.4L12 17.6 6.3 20.6l1.1-6.4-4.6-4.5 6.4-.9z',
  clock: 'M12 21a9 9 0 100-18 9 9 0 000 18zM12 7v5l3 2',
  folder: 'M3 7a2 2 0 012-2h4.5l2 2H19a2 2 0 012 2v8a2 2 0 01-2 2H5a2 2 0 01-2-2z',
  view: 'M4 6h16M4 12h10M4 18h14M18 11l2 2-2 2',
  search: 'M11 19a8 8 0 100-16 8 8 0 000 16zM21 21l-4.35-4.35',
  plus: 'M12 5v14M5 12h14',
  scan: 'M7 3H5a2 2 0 00-2 2v2M17 3h2a2 2 0 012 2v2M3 17v2a2 2 0 002 2h2M21 17v2a2 2 0 01-2 2h-2M4 12h16',
  grid: 'M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h6v6h-6z',
  list: 'M8 6h13M8 12h13M8 18h13M3 6h.5M3 12h.5M3 18h.5',
  panel: 'M4 5a2 2 0 012-2h12a2 2 0 012 2v14a2 2 0 01-2 2H6a2 2 0 01-2-2zM15 3v18',
  left: 'M15 6l-6 6 6 6',
  right: 'M9 6l6 6-6 6',
  zoom: 'M11 19a8 8 0 100-16 8 8 0 000 16zM21 21l-4.35-4.35M8 11h6M11 8v6',
  close: 'M6 6l12 12M18 6L6 18',
  check: 'M5 12.5l4.2 4.2L19 7',
  spark: 'M12 3l1.6 5.4L19 10l-5.4 1.6L12 17l-1.6-5.4L5 10l5.4-1.6z',
  tag: 'M3 12V4a1 1 0 011-1h8l9 9-8 8-9-9zM7.5 7.5h.5',
  trash: 'M4 7h16M9 7V4h6v3M7 7l1 13h8l1-13',
  download: 'M12 4v11m0 0l-4-4m4 4l4-4M4 19h16',
  shield: 'M12 3l7 3v6c0 4.5-3 7.8-7 9-4-1.2-7-4.5-7-9V6l7-3z',
} as const;

export type IconName = keyof typeof ICONS;

interface IconProps {
  name: IconName;
  size?: number;
  /** Filled variant, e.g. an active star. */
  filled?: boolean;
}

/** Decorative: pair with visible text or an aria-label on the control. */
export function Icon({ name, size = 16, filled = false }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill={filled ? 'currentColor' : 'none'}
      stroke="currentColor"
      strokeWidth={1.65}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={ICONS[name]} />
    </svg>
  );
}

/** The Folio mark. */
export function Logo({ size = 22 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" fill="currentColor" aria-hidden="true">
      <path d="M4 5a2 2 0 012-2h22l-5.5 5.5H10v15L4 28.5zM13 12h11l-5.5 5.5H13zM13 20.5h5l-5 5z" />
    </svg>
  );
}
