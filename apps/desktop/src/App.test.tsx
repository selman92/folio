import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { App } from './App';
import { useApp } from './app/state';
import { ClientProvider, createMockClient } from './client';

const initial = useApp.getState();

afterEach(() => {
  cleanup();
  useApp.setState(initial, true);
});

function renderApp() {
  return render(
    <ClientProvider client={createMockClient()}>
      <App />
    </ClientProvider>,
  );
}

describe('app frame', () => {
  it('renders the mock library in both themes', async () => {
    act(() => useApp.getState().setTheme('vellum'));
    renderApp();
    const list = await screen.findByRole('list');
    expect(await within(list).findByText('Apartment lease')).toBeTruthy();
    expect(within(list).getAllByRole('listitem')).toHaveLength(10);
    expect(document.documentElement.dataset.theme).toBe('vellum');
    const nav = screen.getByRole('navigation', { name: 'Library navigation' });
    expect(await within(nav).findByRole('button', { name: /Ada Kaya/ })).toBeTruthy();

    act(() => useApp.getState().setTheme('slate'));
    expect(document.documentElement.dataset.theme).toBe('slate');
    expect(within(list).getByText('Apartment lease')).toBeTruthy();
  });

  it('opens a search hit on its matching page with the clause highlighted', async () => {
    const { container } = renderApp();
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search documents' }), { target: { value: 'deposit' } });
    const list = await screen.findByRole('list');
    const hit = await within(list).findByRole('button', { name: /Apartment lease/ });
    expect(within(hit).getByText('p.2')).toBeTruthy();

    fireEvent.click(hit);
    expect(await screen.findByText('2 / 2')).toBeTruthy();
    await screen.findByAltText('Page 2 of Apartment lease');
    expect(container.querySelectorAll('.paper-highlight')).toHaveLength(1);
  });

  it('switches layout independently of theme and opens the reader as an overlay', async () => {
    renderApp();
    act(() => useApp.getState().setLayout('gallery'));
    const list = await screen.findByRole('list');
    fireEvent.click(await within(list).findByRole('button', { name: /Studio invoice/ }));
    expect(await screen.findByRole('dialog', { name: 'Document reader' })).toBeTruthy();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});
