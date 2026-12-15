import {
  cloneElement, useEffect, useId, useLayoutEffect, useRef, useState,
  type KeyboardEvent, type MouseEvent, type ReactElement, type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { Icon, type IconName } from './Icon';

const MENU_STOPS = 'input:not(:disabled), button:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex="0"]';

export interface MenuOption {
  id: string;
  label: string;
  icon?: IconName;
  /** Colour dot, e.g. a category colour. */
  color?: string;
  /** Right-aligned secondary text: a count, a shortcut. */
  hint?: string;
}

interface TriggerProps {
  onClick?: (e: MouseEvent<HTMLElement>) => void;
  onKeyDown?: (e: KeyboardEvent<HTMLElement>) => void;
}

interface OptionMenuProps {
  /** The trigger: one focusable element (Button, IconButton, Chip…). Its onClick still runs. */
  children: ReactElement<TriggerProps>;
  /** Accessible name of the list. */
  label: string;
  options: MenuOption[];
  value: string[];
  onChange: (ids: string[]) => void;
  /** Toggle several values and stay open; otherwise pick one and close. */
  multiple?: boolean;
  /** Show a filter input; typing filters by label. Without it, typing jumps to a matching label. */
  searchable?: boolean;
  placeholder?: string;
  /** Offers "Create “…”" when the filter text matches no label exactly. */
  onCreate?: (label: string) => void;
  footer?: ReactNode | ((close: () => void) => ReactNode);
  /** Commands rather than values: a menu of menuitems (Add files → Files… / Folder…). */
  menu?: boolean;
}

/**
 * Anchored popover list: pickers, filter and sort menus, batch actions.
 * Rendered in a portal on <body> with fixed positioning, so ancestors with overflow,
 * transform or backdrop-filter cannot clip it; flips above the trigger when there is no room below.
 */
export function OptionMenu({
  children, label, options, value, onChange, multiple = false, searchable = false,
  onCreate, placeholder = onCreate ? 'Find or create…' : 'Find…', footer, menu = false,
}: OptionMenuProps) {
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState('');
  const [active, setActive] = useState(0);
  const anchor = useRef<HTMLSpanElement>(null);
  const pop = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const foot = useRef<HTMLDivElement>(null);
  const listId = useId();

  const q = filter.trim().toLowerCase();
  const shown = q ? options.filter((o) => o.label.toLowerCase().includes(q)) : options;
  const canCreate = !!onCreate && !!q && !options.some((o) => o.label.trim().toLowerCase() === q);
  const count = shown.length + (canCreate ? 1 : 0);
  const current = Math.min(active, count - 1);
  const activeId = current >= 0 ? `${listId}-${current}` : undefined;

  const trigger = () => anchor.current?.firstElementChild as HTMLElement | null;

  const close = (refocus = true) => {
    setOpen(false);
    if (refocus) trigger()?.focus();
  };

  const show = () => {
    setFilter('');
    setActive(Math.max(0, options.findIndex((o) => value.includes(o.id))));
    setOpen(true);
  };

  const commit = (i: number) => {
    if (i < 0) return;
    if (i >= shown.length) {
      onCreate?.(filter.trim());
      setFilter('');
      if (!multiple) close();
      return;
    }
    const id = shown[i].id;
    if (!multiple) {
      onChange([id]);
      close();
    } else {
      onChange(value.includes(id) ? value.filter((v) => v !== id) : [...value, id]);
    }
  };

  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const move = (to: number) => count && setActive(((to % count) + count) % count);
    const typing = e.target === input.current;
    // Footer fields (dates, buttons) keep their own keys; only Escape and Tab belong to the menu.
    if (foot.current?.contains(e.target as Node) && e.key !== 'Escape' && e.key !== 'Tab') return;
    switch (e.key) {
      case 'ArrowDown': move(current + 1); break;
      case 'ArrowUp': move(current - 1); break;
      case 'Home': if (typing) return; move(0); break;
      case 'End': if (typing) return; move(count - 1); break;
      case 'Enter': commit(current); break;
      case ' ': if (typing) return; commit(current); break;
      case 'Escape': close(); break;
      case 'Tab': {
        // Tab walks filter/list -> footer fields; past either end it closes the menu.
        const stops = [...(pop.current?.querySelectorAll<HTMLElement>(MENU_STOPS) ?? [])];
        const next = stops[stops.indexOf(document.activeElement as HTMLElement) + (e.shiftKey ? -1 : 1)];
        if (next) next.focus();
        else close();
        break;
      }
      default: {
        if (searchable || e.key.length !== 1 || e.ctrlKey || e.metaKey || e.altKey) return;
        const k = e.key.toLowerCase();
        const order = shown.map((_, i) => (current + 1 + i) % shown.length);
        const hit = order.find((i) => shown[i].label.toLowerCase().startsWith(k));
        if (hit !== undefined) setActive(hit);
        break;
      }
    }
    e.preventDefault();
    e.stopPropagation(); // keep frame shortcuts (Escape closes the reader) from also firing
  };

  // Place before paint, again when the list grows or shrinks, and on scroll/resize.
  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      const t = trigger();
      const p = pop.current;
      if (!t || !p) return;
      const r = t.getBoundingClientRect();
      const m = 8;
      const w = p.offsetWidth;
      const h = p.offsetHeight;
      let top = r.bottom + 4;
      if (top + h > innerHeight - m && r.top - 4 - h >= m) top = r.top - 4 - h;
      p.style.left = `${Math.max(m, Math.min(r.left, innerWidth - w - m))}px`;
      p.style.top = `${Math.max(m, Math.min(top, innerHeight - h - m))}px`;
    };
    place();
    addEventListener('resize', place);
    addEventListener('scroll', place, true);
    return () => {
      removeEventListener('resize', place);
      removeEventListener('scroll', place, true);
    };
  }, [open, count]);

  useEffect(() => {
    if (!open) return;
    (searchable ? input.current : list.current)?.focus({ preventScroll: true });
    const outside = (e: PointerEvent) => {
      const t = e.target as Node;
      if (!pop.current?.contains(t) && !trigger()?.contains(t)) close(false);
    };
    document.addEventListener('pointerdown', outside, true);
    return () => document.removeEventListener('pointerdown', outside, true);
  }, [open, searchable]);

  useEffect(() => {
    if (open && activeId) document.getElementById(activeId)?.scrollIntoView?.({ block: 'nearest' });
  }, [open, activeId]);

  const triggerEl = cloneElement(children, {
    'aria-haspopup': menu ? 'menu' : 'listbox',
    'aria-expanded': open,
    'aria-controls': open ? listId : undefined,
    onClick: (e: MouseEvent<HTMLElement>) => {
      children.props.onClick?.(e);
      if (!e.defaultPrevented) (open ? close(false) : show());
    },
    onKeyDown: (e: KeyboardEvent<HTMLElement>) => {
      children.props.onKeyDown?.(e);
      if (!open && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
        e.preventDefault();
        show();
      }
    },
  } as TriggerProps);

  return (
    <>
      <span className="option-menu-anchor" ref={anchor}>{triggerEl}</span>
      {open && createPortal(
        // Portal events still bubble through the React tree; stop them reaching the trigger's ancestors.
        <div
          ref={pop}
          className="option-menu"
          onKeyDown={onKey}
          onClick={(e) => e.stopPropagation()}
          onMouseDown={(e) => e.stopPropagation()}
        >
          {searchable && (
            <input
              ref={input}
              className="option-menu-filter"
              role="combobox"
              aria-label={`Filter ${label}`}
              aria-expanded
              aria-controls={listId}
              aria-autocomplete="list"
              aria-activedescendant={activeId}
              value={filter}
              placeholder={placeholder}
              onChange={(e) => {
                setFilter(e.target.value);
                setActive(0);
              }}
            />
          )}
          <ul
            ref={list}
            id={listId}
            role={menu ? 'menu' : 'listbox'}
            aria-label={label}
            aria-multiselectable={multiple || undefined}
            aria-activedescendant={searchable ? undefined : activeId}
            tabIndex={searchable ? -1 : 0}
            className="option-menu-list"
            onMouseDown={(e) => e.preventDefault()} // keep focus in the filter / list
          >
            {shown.map((o, i) => {
              const selected = value.includes(o.id);
              return (
                <li
                  key={o.id}
                  id={`${listId}-${i}`}
                  role={menu ? 'menuitem' : 'option'}
                  aria-selected={menu ? undefined : selected}
                  className={`option${i === current ? ' active' : ''}`}
                  onMouseMove={() => i !== current && setActive(i)}
                  onClick={() => commit(i)}
                >
                  <span className="option-check">{selected && <Icon name="check" size={13} />}</span>
                  {o.icon && <Icon name={o.icon} size={14} />}
                  {o.color && <span className="cat-dot" style={{ background: o.color }} />}
                  <span className="trunc grow">{o.label}</span>
                  {o.hint && <span className="option-hint">{o.hint}</span>}
                </li>
              );
            })}
            {canCreate && (
              <li
                id={`${listId}-${shown.length}`}
                role="option"
                aria-selected={false}
                className={`option option-create${current === shown.length ? ' active' : ''}`}
                onMouseMove={() => setActive(shown.length)}
                onClick={() => commit(shown.length)}
              >
                <span className="option-check"><Icon name="plus" size={13} /></span>
                <span className="trunc grow">Create “{filter.trim()}”</span>
              </li>
            )}
            {!count && <li className="option-empty" role="presentation">No matches</li>}
          </ul>
          {footer && (
            <div ref={foot} className="option-menu-footer">{typeof footer === 'function' ? footer(() => close()) : footer}</div>
          )}
        </div>,
        document.body,
      )}
    </>
  );
}
