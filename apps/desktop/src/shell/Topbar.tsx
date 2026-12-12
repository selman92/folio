import { useEffect, useRef } from 'react';
import { useApp, type Layout, type ThemePref } from '../app/state';
import { Button, Icon, IconButton, Kbd, MOD_KEY, type IconName } from '../ui';
import './shell.css';

const LAYOUTS: [Layout, IconName, string][] = [
  ['split', 'panel', 'Split view'],
  ['gallery', 'grid', 'Gallery view'],
  ['list', 'list', 'List view'],
];
const NEXT_THEME: Record<ThemePref, ThemePref> = { system: 'vellum', vellum: 'slate', slate: 'system' };
const THEME_LABEL: Record<ThemePref, string> = { system: 'System', vellum: 'Vellum', slate: 'Slate' };

/** Placeholder; track E replaces it. Search, layout switch, theme override. */
export function Topbar() {
  const query = useApp((s) => s.query);
  const setQuery = useApp((s) => s.setQuery);
  const layout = useApp((s) => s.layout);
  const setLayout = useApp((s) => s.setLayout);
  const theme = useApp((s) => s.theme);
  const setTheme = useApp((s) => s.setTheme);
  const showToast = useApp((s) => s.showToast);
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        input.current?.focus();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  return (
    <div className="topbar">
      <label className="search-box">
        <Icon name="search" size={15} />
        <input
          ref={input}
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search text, clauses, people, or IDs…"
          aria-label="Search documents"
        />
        {query ? (
          <IconButton icon="close" label="Clear search" size={13} onClick={() => setQuery('')} />
        ) : (
          <Kbd>{MOD_KEY}K</Kbd>
        )}
      </label>
      <div className="topbar-right">
        <div className="seg" role="group" aria-label="Layout">
          {LAYOUTS.map(([value, icon, label]) => (
            <IconButton key={value} icon={icon} label={label} size={14} active={layout === value} onClick={() => setLayout(value)} />
          ))}
        </div>
        <Button onClick={() => setTheme(NEXT_THEME[theme])} aria-label={`Theme: ${THEME_LABEL[theme]}. Switch theme`}>
          {THEME_LABEL[theme]}
        </Button>
        <Button icon="scan" onClick={() => showToast('Scanning arrives with paper intake')}>
          Scan
        </Button>
        <Button variant="primary" icon="plus" onClick={() => showToast('Drop files or folders anywhere to import')}>
          Add files
        </Button>
      </div>
    </div>
  );
}
