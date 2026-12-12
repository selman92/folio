import { useEffect, useRef } from 'react';
import { useApp, type Layout, type ThemePref } from '../app/state';
import { Button, Icon, IconButton, Kbd, MOD_KEY, OptionMenu, type IconName } from '../ui';
import { requestImport } from '../import/actions';
import './shell.css';

const LAYOUTS: [Layout, IconName, string][] = [
  ['split', 'panel', 'Split view'],
  ['gallery', 'grid', 'Gallery view'],
  ['list', 'list', 'List view'],
];
const THEMES: { id: ThemePref; label: string }[] = [
  { id: 'system', label: 'System' },
  { id: 'vellum', label: 'Vellum' },
  { id: 'slate', label: 'Slate' },
];

/** Search (Ctrl/Cmd+K), Split/Gallery/List, theme override, Scan and Add files. */
export function Topbar() {
  const query = useApp((s) => s.query);
  const setQuery = useApp((s) => s.setQuery);
  const layout = useApp((s) => s.layout);
  const setLayout = useApp((s) => s.setLayout);
  const theme = useApp((s) => s.theme);
  const setTheme = useApp((s) => s.setTheme);
  const openSettings = useApp((s) => s.openSettings);
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        const s = useApp.getState();
        if (s.readerOpen) s.closeReader();
        // After the overlay has gone, so its focus return does not win.
        setTimeout(() => input.current?.select());
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  return (
    <div className="shell-topbar">
      <label className="shell-search">
        <Icon name="search" size={15} />
        <input
          ref={input}
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape' && query) {
              e.stopPropagation(); // clears here; the frame's Escape handling stays out of it
              setQuery('');
            }
          }}
          placeholder="Search text, clauses, people, or IDs…"
          aria-label="Search documents"
          aria-keyshortcuts={MOD_KEY === '⌘' ? 'Meta+K' : 'Control+K'}
        />
        {query ? (
          <IconButton
            icon="close"
            label="Clear search"
            size={13}
            onClick={() => {
              setQuery('');
              input.current?.focus();
            }}
          />
        ) : (
          <Kbd>{MOD_KEY}K</Kbd>
        )}
      </label>
      <div className="shell-topbar-right">
        <div className="shell-seg" role="group" aria-label="View">
          {LAYOUTS.map(([value, icon, label]) => (
            <IconButton key={value} icon={icon} label={label} size={14} active={layout === value} onClick={() => setLayout(value)} />
          ))}
        </div>
        <OptionMenu label="Theme" options={THEMES} value={[theme]} onChange={([t]) => setTheme(t as ThemePref)}>
          <Button className="shell-theme" aria-label={`Theme: ${THEMES.find((t) => t.id === theme)?.label}`}>
            <span className="shell-theme-dot" aria-hidden="true" />
            {THEMES.find((t) => t.id === theme)?.label}
          </Button>
        </OptionMenu>
        <IconButton icon="settings" label="Settings" size={15} onClick={() => openSettings()} />
        <Button icon="scan" onClick={() => requestImport('scan')}>
          Scan
        </Button>
        <Button variant="primary" icon="plus" onClick={() => requestImport('files')}>
          Add files
        </Button>
      </div>
    </div>
  );
}
