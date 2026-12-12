import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Chip } from './Chip';
import { OptionMenu, type MenuOption } from './OptionMenu';

const FOLDERS: MenuOption[] = [
  { id: 'f_home', label: 'Home' },
  { id: 'f_finance', label: 'Finance', hint: '2' },
  { id: 'f_work', label: 'Work' },
];

function Harness(props: { multiple?: boolean; searchable?: boolean; onCreate?: (l: string) => void; initial?: string[] }) {
  const [value, setValue] = useState(props.initial ?? []);
  return (
    <>
      <OptionMenu label="Folders" options={FOLDERS} value={value} onChange={setValue} {...props}>
        <Chip variant="add" onClick={() => {}}>Pick</Chip>
      </OptionMenu>
      <output data-testid="value">{value.join(',')}</output>
      <button type="button">elsewhere</button>
    </>
  );
}

const key = (k: string) => fireEvent.keyDown(document.activeElement!, { key: k });
const value = () => screen.getByTestId('value').textContent;
const activeLabel = () => document.getElementById(
  (document.activeElement!.getAttribute('aria-activedescendant'))!,
)?.textContent;

afterEach(cleanup);

describe('OptionMenu', () => {
  it('single: arrows and Enter pick one and return focus to the trigger', () => {
    render(<Harness initial={['f_finance']} />);
    const trigger = screen.getByRole('button', { name: 'Pick' });
    trigger.focus();
    key('ArrowDown');
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    expect(document.activeElement).toBe(screen.getByRole('listbox', { name: 'Folders' }));
    expect(activeLabel()).toMatch(/^Finance/); // starts on the current value

    key('ArrowDown');
    key('Enter');
    expect(value()).toBe('f_work');
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(document.activeElement).toBe(trigger);
    expect(trigger.getAttribute('aria-expanded')).toBe('false');

    fireEvent.click(trigger);
    key('h'); // type-ahead
    expect(activeLabel()).toBe('Home');
    key('Escape');
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(document.activeElement).toBe(trigger);
    expect(value()).toBe('f_work');
  });

  it('multiple: Space and Enter toggle and keep the menu open; outside click closes', () => {
    render(<Harness multiple />);
    fireEvent.click(screen.getByRole('button', { name: 'Pick' }));
    expect(screen.getByRole('listbox').getAttribute('aria-multiselectable')).toBe('true');
    key(' ');
    key('ArrowDown');
    key('Enter');
    expect(value()).toBe('f_home,f_finance');
    key('ArrowUp');
    key(' ');
    expect(value()).toBe('f_finance');
    expect(screen.getByRole('option', { name: /Finance/ }).getAttribute('aria-selected')).toBe('true');

    fireEvent.pointerDown(screen.getByRole('button', { name: 'elsewhere' }));
    expect(screen.queryByRole('listbox')).toBeNull();
  });

  it('searchable: filters as you type and offers create when nothing matches exactly', () => {
    const onCreate = vi.fn();
    render(<Harness searchable onCreate={onCreate} />);
    fireEvent.click(screen.getByRole('button', { name: 'Pick' }));
    const input = screen.getByRole('combobox', { name: 'Filter Folders' });
    expect(document.activeElement).toBe(input);

    fireEvent.change(input, { target: { value: 'fin' } });
    expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual(['Finance2', 'Create “fin”']);
    fireEvent.change(input, { target: { value: 'finance' } });
    expect(screen.getAllByRole('option')).toHaveLength(1); // exact match: no create row

    fireEvent.change(input, { target: { value: 'Garage ' } });
    expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual(['Create “Garage”']);
    key('Enter');
    expect(onCreate).toHaveBeenCalledWith('Garage');
    expect(screen.queryByRole('listbox')).toBeNull();
  });

  it('Tab moves into footer fields, which keep their own keys; past the last stop it closes', () => {
    const onDate = vi.fn();
    render(
      <OptionMenu label="Folders" options={FOLDERS} value={[]} onChange={() => {}} footer={<input aria-label="From" onKeyDown={onDate} />}>
        <Chip variant="add" onClick={() => {}}>Pick</Chip>
      </OptionMenu>,
    );
    fireEvent.click(screen.getByText('Pick'));
    expect(document.activeElement).toBe(screen.getByRole('listbox'));
    key('Tab');
    expect(document.activeElement).toBe(screen.getByLabelText('From'));
    key('ArrowDown');
    expect(onDate).toHaveBeenCalled();
    expect(screen.getByRole('listbox')).toBeTruthy();
    fireEvent.keyDown(document.activeElement!, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(screen.getByRole('listbox'));
    key('Tab');
    key('Tab');
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(document.activeElement).toBe(screen.getByText('Pick').closest('button'));
  });
});
