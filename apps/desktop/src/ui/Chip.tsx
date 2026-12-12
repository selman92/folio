import type { ButtonHTMLAttributes, ReactNode } from 'react';
import { Icon, type IconName } from './Icon';

interface ChipProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'color'> {
  children: ReactNode;
  icon?: IconName;
  /** Leading colour dot. */
  color?: string;
  /** Adds a remove button; the chip itself is then not clickable. */
  onRemove?: () => void;
  /** Accessible name of the remove button. Defaults to "Remove <children>" when children is text. */
  removeLabel?: string;
  /** `add` is the dashed "+ Add tag" style; `filter` the accent-tinted removable filter. */
  variant?: 'tag' | 'add' | 'filter';
  /** Pressed state for toggle chips (category row). */
  active?: boolean;
}

/**
 * Tag / filter chip. A button when it has onClick (or is an OptionMenu trigger), a span otherwise.
 */
export function Chip({
  children, icon, color, onRemove, removeLabel, variant = 'tag', active, className = '', ...rest
}: ChipProps) {
  const cls = `chip chip-${variant}${active ? ' active' : ''} ${className}`;
  const body = (
    <>
      {icon && <Icon name={icon} size={12} />}
      {color && <span className="cat-dot" style={{ background: color }} />}
      {variant === 'add' && <Icon name="plus" size={11} />}
      <span className="trunc">{children}</span>
    </>
  );
  if (onRemove) {
    return (
      <span className={cls}>
        {body}
        <button
          type="button"
          className="chip-remove"
          aria-label={removeLabel ?? `Remove ${typeof children === 'string' ? children : ''}`.trim()}
          title={removeLabel ?? 'Remove'}
          onClick={onRemove}
        >
          <Icon name="close" size={11} />
        </button>
      </span>
    );
  }
  if (rest.onClick) {
    return (
      <button type="button" className={cls} aria-pressed={active} {...rest}>
        {body}
      </button>
    );
  }
  return <span className={cls}>{body}</span>;
}
