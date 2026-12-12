import { useApp, type SettingsSection } from '../app/state';
import { Button, Dialog } from '../ui';

const SECTIONS: { id: SettingsSection; label: string }[] = [
  { id: 'general', label: 'General' },
  { id: 'import', label: 'Import and OCR' },
  { id: 'ai', label: 'Suggestions' },
  { id: 'backup', label: 'Backup and export' },
];

/**
 * Settings dialog, open while `state.settings` names a section.
 * ponytail: placeholder; track K builds the sections (client.getSettings / updateSettings,
 * watch folder, backup, restore, export, AI opt-in with payload preview).
 */
export function SettingsHost() {
  const section = useApp((s) => s.settings);
  const openSettings = useApp((s) => s.openSettings);
  const closeSettings = useApp((s) => s.closeSettings);
  if (!section) return null;
  return (
    <Dialog title="Settings" onClose={closeSettings} footer={<Button onClick={closeSettings}>Done</Button>}>
      <div className="flex" role="group" aria-label="Settings sections">
        {SECTIONS.map((s) => (
          <Button key={s.id} aria-pressed={s.id === section} onClick={() => openSettings(s.id)}>
            {s.label}
          </Button>
        ))}
      </div>
      <p>{SECTIONS.find((s) => s.id === section)?.label} settings arrive in the next build.</p>
    </Dialog>
  );
}
