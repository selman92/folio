import { useEffect, useRef, type InputHTMLAttributes, type ReactNode } from 'react';
import { Icon } from './Icon';

interface CheckboxProps extends Omit<InputHTMLAttributes<HTMLInputElement>, 'type'> {
  /** Label content; any markup (e.g. field name over value over note). */
  children?: ReactNode;
  /** Partial selection state (renders a dash inside the box). */
  indeterminate?: boolean;
}

/** Native checkbox, restyled to the review panel's accent box. Use checked + onChange as usual. */
export function Checkbox({ children, className = '', indeterminate = false, ...rest }: CheckboxProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (inputRef.current) inputRef.current.indeterminate = indeterminate;
  }, [indeterminate]);
  return (
    <label className={`checkbox ${className}`}>
      <span className="checkbox-box">
        <input ref={inputRef} type="checkbox" {...rest} />
        <Icon name="check" size={11} />
        <span className="checkbox-dash" aria-hidden="true" />
      </span>
      {children && <span className="checkbox-label">{children}</span>}
    </label>
  );
}
