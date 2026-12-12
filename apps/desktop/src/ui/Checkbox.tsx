import type { InputHTMLAttributes, ReactNode } from 'react';
import { Icon } from './Icon';

interface CheckboxProps extends Omit<InputHTMLAttributes<HTMLInputElement>, 'type'> {
  /** Label content; any markup (e.g. field name over value over note). */
  children?: ReactNode;
}

/** Native checkbox, restyled to the review panel's accent box. Use checked + onChange as usual. */
export function Checkbox({ children, className = '', ...rest }: CheckboxProps) {
  return (
    <label className={`checkbox ${className}`}>
      <span className="checkbox-box">
        <input type="checkbox" {...rest} />
        <Icon name="check" size={11} />
      </span>
      {children && <span className="checkbox-label">{children}</span>}
    </label>
  );
}
