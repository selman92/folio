import { useEffect, type KeyboardEvent } from 'react';
import { useApp, type SettingsSection } from '../app/state';
import { Button, Dialog, Icon, type IconName } from '../ui';
import { AiSection } from './AiSection';
import { BackupSection } from './BackupSection';
import { GeneralSection, ImportSection } from './sections';
import { MailSection } from './MailSection';
import { TelegramSection } from './TelegramSection';
import './settings.css';

const SECTIONS: { id: SettingsSection; label: string; icon: IconName }[] = [
  { id: 'general', label: 'General', icon: 'settings' },
  { id: 'import', label: 'Import', icon: 'folderPlus' },
  { id: 'ai', label: 'AI suggestions', icon: 'spark' },
  { id: 'backup', label: 'Backup and export', icon: 'shield' },
  { id: 'mail', label: 'Email', icon: 'inbox' },
  { id: 'telegram', label: 'Telegram', icon: 'send' },
];

const tabId = (id: SettingsSection) => `set-tab-${id}`;

/**
 * Settings dialog, open while `state.settings` names a section. Changes apply at once;
 * backup, restore, export and turning on a CLI agent have their own confirm step.
 */
export function SettingsHost() {
  const section = useApp((s) => s.settings);
  const openSettings = useApp((s) => s.openSettings);
  const closeSettings = useApp((s) => s.closeSettings);
  const open = section !== null;

  // Runs after Dialog focused its first control: start on the open section's tab instead.
  useEffect(() => {
    if (open) document.getElementById(tabId(useApp.getState().settings!))?.focus();
  }, [open]);

  if (!section) return null;

  const onNavKey = (e: KeyboardEvent) => {
    const i = SECTIONS.findIndex((s) => s.id === section);
    // Left/Right as well: in a narrow window the tabs sit in a row.
    const to = { ArrowDown: i + 1, ArrowRight: i + 1, ArrowUp: i - 1, ArrowLeft: i - 1, Home: 0, End: SECTIONS.length - 1 }[e.key];
    if (to === undefined) return;
    e.preventDefault();
    const next = SECTIONS[(to + SECTIONS.length) % SECTIONS.length].id;
    openSettings(next);
    document.getElementById(tabId(next))?.focus();
  };

  return (
    <Dialog title="Settings" className="set-dialog" onClose={closeSettings} wide footer={<Button onClick={closeSettings}>Done</Button>}>
      <div className="set-layout">
        <div className="set-nav" role="tablist" aria-orientation="vertical" aria-label="Settings sections" onKeyDown={onNavKey}>
          {SECTIONS.map((s) => (
            <button
              key={s.id}
              type="button"
              role="tab"
              id={tabId(s.id)}
              className="set-tab"
              aria-selected={s.id === section}
              aria-controls="set-panel"
              tabIndex={s.id === section ? 0 : -1}
              onClick={() => openSettings(s.id)}
            >
              <Icon name={s.icon} size={15} />
              {s.label}
            </button>
          ))}
        </div>
        {/* Keyed by section: switching away drops any half-filled form, passphrases included. */}
        <div key={section} id="set-panel" className="set-panel" role="tabpanel" aria-labelledby={tabId(section)}>
          {section === 'general' && <GeneralSection />}
          {section === 'import' && <ImportSection />}
          {section === 'ai' && <AiSection />}
          {section === 'backup' && <BackupSection />}
          {section === 'mail' && <MailSection />}
          {section === 'telegram' && <TelegramSection />}
        </div>
      </div>
    </Dialog>
  );
}
