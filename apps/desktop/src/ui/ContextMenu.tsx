import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import { Icon, type IconName } from './Icon';

export type ContextMenuItem =
  | { kind: 'separator'; id: string }
  | {
      kind?: 'item';
      id: string;
      label: string;
      icon?: IconName;
      hint?: string;
      danger?: boolean;
      disabled?: boolean;
      onSelect: () => void;
    };

interface ContextMenuProps {
  label: string;
  x: number;
  y: number;
  items: ContextMenuItem[];
  onClose: () => void;
}

/**
 * Floating context menu positioned at viewport coordinates (x, y), clamped within the window.
 * Supports keyboard navigation (Arrows, Home/End, Enter/Space, Escape) and closes on outside click.
 */
export function ContextMenu({ label, x, y, items, onClose }: ContextMenuProps) {
  const pop = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const listId = useId();

  const actionable = items.flatMap((item, i) => (item.kind !== 'separator' && !item.disabled ? [i] : []));
  const [active, setActive] = useState<number>(() => actionable[0] ?? -1);

  useLayoutEffect(() => {
    const p = pop.current;
    if (!p) return;
    const m = 8;
    const w = p.offsetWidth || 200;
    const h = p.offsetHeight || 160;
    const left = Math.max(m, Math.min(x, innerWidth - w - m));
    const top = Math.max(m, Math.min(y + h > innerHeight - m && y - h >= m ? y - h : y, innerHeight - h - m));
    p.style.left = `${left}px`;
    p.style.top = `${top}px`;
  }, [x, y, items.length]);

  // Focus moves into the menu; once it closes without sending focus elsewhere (Escape, a click
  // outside, an action that opens nothing), it goes back to what had it: the row it was opened on.
  useEffect(() => {
    const back = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    list.current?.focus();
    return () => {
      if (!document.activeElement || document.activeElement === document.body) back?.focus({ preventScroll: true });
    };
  }, []);

  useEffect(() => {
    const down = (e: MouseEvent) => {
      if (!pop.current?.contains(e.target as Node)) onClose();
    };
    const hide = () => onClose();
    addEventListener('mousedown', down, true);
    addEventListener('blur', hide);
    addEventListener('scroll', hide, true);
    addEventListener('resize', hide);
    return () => {
      removeEventListener('mousedown', down, true);
      removeEventListener('blur', hide);
      removeEventListener('scroll', hide, true);
      removeEventListener('resize', hide);
    };
  }, [onClose]);

  const run = (index: number) => {
    const item = items[index];
    if (!item || item.kind === 'separator' || item.disabled) return;
    onClose();
    item.onSelect();
  };

  const step = (delta: number) => {
    if (!actionable.length) return;
    const pos = actionable.indexOf(active);
    const next = pos < 0 ? 0 : (pos + delta + actionable.length) % actionable.length;
    setActive(actionable[next]);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    switch (e.key) {
      case 'ArrowDown': step(1); break;
      case 'ArrowUp': step(-1); break;
      case 'Home': if (actionable.length) setActive(actionable[0]); break;
      case 'End': if (actionable.length) setActive(actionable[actionable.length - 1]); break;
      case 'Enter':
      case ' ':
        run(active);
        break;
      case 'Escape':
        onClose();
        break;
      default:
        return;
    }
    e.preventDefault();
    e.stopPropagation();
  };

  return createPortal(
    <div
      ref={pop}
      className="option-menu"
      onKeyDown={onKeyDown}
      onContextMenu={(e) => e.preventDefault()}
    >
      <ul
        ref={list}
        role="menu"
        aria-label={label}
        aria-activedescendant={active >= 0 ? `${listId}-${active}` : undefined}
        tabIndex={0}
        className="option-menu-list"
      >
        {items.map((item, i) => {
          if (item.kind === 'separator') {
            return <li key={item.id} role="separator" className="context-menu-sep" />;
          }
          const isActive = i === active;
          return (
            <li
              key={item.id}
              id={`${listId}-${i}`}
              role="menuitem"
              aria-disabled={item.disabled || undefined}
              className={`option${isActive ? ' is-active' : ''}${item.danger ? ' is-danger' : ''}${item.disabled ? ' is-disabled' : ''}`}
              onMouseEnter={() => !item.disabled && setActive(i)}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => run(i)}
            >
              {item.icon && <Icon name={item.icon} size={14} />}
              <span className="trunc grow">{item.label}</span>
              {item.hint && <span className="option-hint">{item.hint}</span>}
            </li>
          );
        })}
      </ul>
    </div>,
    document.body,
  );
}
