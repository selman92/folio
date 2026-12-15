import { useEffect, useRef } from 'react';
import { useApp, useMedia, type Layout } from '../app/state';
import { Button, Icon, IconButton, Kbd, MOD_KEY, OptionMenu, isTyping, modalOpen, type IconName, type MenuOption } from '../ui';
import { requestImport } from '../import/actions';
import './shell.css';

const LAYOUTS: [Layout, IconName, string][] = [
  ['split', 'panel', 'Split view'],
  ['gallery', 'grid', 'Gallery view'],
  ['list', 'list', 'List view'],
];
const ADD: MenuOption[] = [
  { id: 'files', label: 'Files…', icon: 'plus' },
  { id: 'folder', label: 'Folder…', icon: 'folderPlus' },
];
const SCAN: MenuOption[] = [
  { id: 'receipt', label: 'Scan receipt…', icon: 'spark', hint: 'Itemized' },
  { id: 'scan', label: 'Scan document…', icon: 'scan', hint: 'Multi-page' },
  { id: 'phone', label: 'From phone…', icon: 'phone', hint: 'Same Wi-Fi' },
];

/** Add files: a small menu, Files… or Folder…, each straight to its native picker. */
export function AddMenu() {
  return (
    <OptionMenu label="Add to library" menu options={ADD} value={[]} onChange={([kind]) => requestImport(kind as 'files' | 'folder')}>
      <Button variant="primary" icon="plus" aria-label="Add files">
        <span className="shell-label">Add files</span>
      </Button>
    </OptionMenu>
  );
}

/** Search (Ctrl/Cmd+K), Split/Gallery/List, theme override, Scan and Add files. */
export function Topbar() {
  const query = useApp((s) => s.query);
  const setQuery = useApp((s) => s.setQuery);
  const layout = useApp((s) => s.layout);
  const setLayout = useApp((s) => s.setLayout);
  const theme = useApp((s) => s.theme);
  const setTheme = useApp((s) => s.setTheme);
  const openSettings = useApp((s) => s.openSettings);
  const navOpen = useApp((s) => s.navOpen);
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey || e.key.toLowerCase() !== 'k') return;
      // Not behind a dialog, and not while typing in another field (Ctrl+K edits text there).
      if (modalOpen() || (isTyping(e.target) && e.target !== input.current)) return;
      e.preventDefault();
      const s = useApp.getState();
      if (s.readerOpen) s.closeReader();
      // After the overlay has gone, so its focus return does not win.
      setTimeout(() => {
        input.current?.focus();
        input.current?.select();
      });
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // The switch flips whatever is showing; System stays available in Settings › General.
  const osDark = useMedia('(prefers-color-scheme: dark)');
  const dark = theme === 'slate' || (theme === 'system' && osDark);
  return (
    <div className="shell-topbar">
      <IconButton
        id="app-nav-toggle"
        className="shell-nav-toggle"
        icon="menu"
        label="Library navigation"
        aria-expanded={navOpen}
        aria-controls="app-sidebar"
        onClick={() => useApp.getState().setNavOpen(!navOpen)}
      />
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
          placeholder="Search documents…"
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
          <Kbd>{MOD_KEY === '⌘' ? '⌘K' : `${MOD_KEY} K`}</Kbd>
        )}
      </label>
      <div className="shell-topbar-right">
        <div className="shell-seg" role="group" aria-label="View">
          {LAYOUTS.map(([value, icon, label]) => (
            <IconButton key={value} icon={icon} label={label} size={14} active={layout === value} onClick={() => setLayout(value)} />
          ))}
        </div>
        <IconButton
          icon={dark ? 'sun' : 'moon'}
          label={dark ? 'Switch to light theme' : 'Switch to dark theme'}
          size={15}
          onClick={() => setTheme(dark ? 'vellum' : 'slate')}
        />
        <IconButton icon="settings" label="Settings" size={15} onClick={() => openSettings()} />
        <OptionMenu label="Scan" menu options={SCAN} value={[]} onChange={([kind]) => requestImport(kind as 'scan' | 'receipt' | 'phone')}>
          <Button icon="scan" aria-label="Scan">
            <span className="shell-label">Scan</span>
          </Button>
        </OptionMenu>
        <AddMenu />
      </div>
    </div>
  );
}
