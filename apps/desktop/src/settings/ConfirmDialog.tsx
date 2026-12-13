import { Button, Dialog, Icon, type IconName } from '../ui';

interface ConfirmDialogProps {
  title: string;
  body: string;
  detail?: string;
  confirmLabel: string;
  confirmVariant?: 'primary' | 'accent';
  icon?: IconName;
  busy?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

/** In-app themed confirmation dialog replacing native OS message boxes. */
export function ConfirmDialog({
  title,
  body,
  detail,
  confirmLabel,
  confirmVariant = 'primary',
  icon = 'alert',
  busy = false,
  onConfirm,
  onCancel,
}: ConfirmDialogProps) {
  return (
    <Dialog
      title={title}
      onClose={onCancel}
      className="set-confirm"
      footer={
        <>
          <Button onClick={onCancel} disabled={busy}>
            Cancel
          </Button>
          <Button variant={confirmVariant} onClick={onConfirm} disabled={busy}>
            {confirmLabel}
          </Button>
        </>
      }
    >
      <div className="set-confirm-row">
        <Icon name={icon} size={18} />
        <p>{body}</p>
      </div>
      {detail && <div className="set-confirm-detail mono">{detail}</div>}
    </Dialog>
  );
}
