import type { ButtonHTMLAttributes } from 'react';
import { Icon, type IconName } from './Icon';

interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: 'outline' | 'primary' | 'accent';
  icon?: IconName;
}

export function Button({ variant = 'outline', icon, className = '', children, ...rest }: ButtonProps) {
  return (
    <button type="button" className={`btn btn-${variant} ${className}`} {...rest}>
      {icon && <Icon name={icon} size={14} />}
      {children}
    </button>
  );
}

interface IconButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  icon: IconName;
  /** Accessible name and tooltip. */
  label: string;
  active?: boolean;
  filled?: boolean;
  size?: number;
}

export function IconButton({ icon, label, active, filled, size = 15, className = '', ...rest }: IconButtonProps) {
  return (
    <button
      type="button"
      className={`btn-icon ${active ? 'active' : ''} ${className}`}
      aria-label={label}
      aria-pressed={active}
      title={label}
      {...rest}
    >
      <Icon name={icon} size={size} filled={filled} />
    </button>
  );
}
