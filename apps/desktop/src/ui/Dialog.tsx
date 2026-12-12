import { useEffect, useId, useRef, type KeyboardEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { IconButton } from './Button';
import { trapTab } from './focus';

interface DialogProps {
  title: string;
  onClose: () => void;
  children: ReactNode;
  /** Actions, right-aligned under the body. */
  footer?: ReactNode;
  wide?: boolean;
  className?: string;
}

/**
 * Modal dialog in a portal: focuses its first field (or itself), keeps Tab inside, closes on
 * Escape and backdrop click, and returns focus where it was. Mount it to open, unmount to close.
 */
export function Dialog({ title, onClose, children, footer, wide, className }: DialogProps) {
  const box = useRef<HTMLDivElement>(null);
  const titleId = useId();

  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    const first = box.current?.querySelector<HTMLElement>('.dialog-body :is(input, select, textarea, button)');
    (first ?? box.current)?.focus();
    return () => previous?.focus?.();
  }, []);

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.stopPropagation(); // the frame's Escape (close reader, clear search) stays out of it
      onClose();
    } else {
      trapTab(e, box.current);
    }
  };

  return createPortal(
    <div className="dialog-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div
        ref={box}
        className={`dialog${wide ? ' dialog-wide' : ''}${className ? ` ${className}` : ''}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        onKeyDown={onKeyDown}
      >
        {/* A div, not <header>: inside a dialog a header would be a second banner landmark. */}
        <div className="dialog-head">
          <h2 id={titleId} className="dialog-title">{title}</h2>
          <IconButton icon="close" label="Close" onClick={onClose} />
        </div>
        <div className="dialog-body">{children}</div>
        {footer && <footer className="dialog-foot">{footer}</footer>}
      </div>
    </div>,
    document.body,
  );
}
