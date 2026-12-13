import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useApp } from '../app/state';
import { ClientProvider, createMockClient, type DocumentClient } from '../client';
import { ImportHost } from '../import/ImportHost';
import { ManageHost } from '../manage/ManageHost';
import { Sidebar } from './Sidebar';

const initial = useApp.getState();

afterEach(() => {
  cleanup();
  useApp.setState(initial, true);
  vi.restoreAllMocks();
});

function setup(client: DocumentClient = createMockClient()) {
  const result = render(
    <ClientProvider client={client}>
      <Sidebar />
      <ManageHost />
      <ImportHost />
    </ClientProvider>,
  );
  return { client, ...result };
}

async function findFolderButton(name: string) {
  const actions = await screen.findByRole('button', { name: `Folder actions for ${name}` });
  const row = actions.closest('.shell-nav-row') as HTMLElement;
  return within(row).getByRole('button', { name: new RegExp(`^${name}`) });
}

describe('Primary navigation', () => {
  it('places Home above Library, activates Home at startup, and switches cleanly', async () => {
    const { container } = setup();
    const homeNav = screen.getByRole('button', { name: 'Home' });
    const libraryNav = await screen.findByRole('button', { name: /^Library/ });

    // Home sits above Library in .shell-nav-wrap.
    const navButtons = [...container.querySelectorAll('.shell-nav-wrap > .shell-nav-item')];
    expect(navButtons[0]).toBe(homeNav);
    expect(navButtons[1]).toBe(libraryNav);

    // At startup (view === 'home'), only Home carries aria-current="page" and roving tabIndex=0.
    expect(homeNav.getAttribute('aria-current')).toBe('page');
    expect(homeNav.tabIndex).toBe(0);
    expect(libraryNav.getAttribute('aria-current')).toBeNull();
    expect(libraryNav.tabIndex).toBe(-1);

    const activeItems = [...container.querySelectorAll('[aria-current="page"]')];
    expect(activeItems).toEqual([homeNav]);

    // Switching to Library activates Library and clears Home.
    fireEvent.click(libraryNav);
    expect(useApp.getState().view).toBe('library');
    expect(useApp.getState().scope).toEqual({ kind: 'library' });
    expect(homeNav.getAttribute('aria-current')).toBeNull();
    expect(libraryNav.getAttribute('aria-current')).toBe('page');

    // Switching to a folder activates the folder; clicking Home returns to Home and clears folder active state.
    const homeFolder = await findFolderButton('Home');
    fireEvent.click(homeFolder);
    expect(useApp.getState().view).toBe('library');
    expect(useApp.getState().scope).toEqual({ kind: 'folder', id: 'f_home' });
    expect(homeFolder.getAttribute('aria-current')).toBe('page');

    fireEvent.click(homeNav);
    expect(useApp.getState().view).toBe('home');
    expect(homeNav.getAttribute('aria-current')).toBe('page');
    expect(homeFolder.getAttribute('aria-current')).toBeNull();
    expect([...container.querySelectorAll('[aria-current="page"]')]).toEqual([homeNav]);
  });
});

describe('Folder context menu', () => {
  it('opens on right-click and supports inline rename, new subfolder, export, and delete', async () => {
    const { client } = setup();
    const exportSpy = vi.spyOn(client, 'exportDocuments');
    const homeBtn = await findFolderButton('Home');

    // Right-click opens the folder context menu with common actions.
    fireEvent.contextMenu(homeBtn, { clientX: 80, clientY: 120 });
    expect(screen.getByRole('menu', { name: 'Home folder actions' })).toBeTruthy();
    expect(screen.getByRole('menuitem', { name: 'New subfolder' })).toBeTruthy();
    expect(screen.getByRole('menuitem', { name: 'Add files here…' })).toBeTruthy();
    expect(screen.getByRole('menuitem', { name: 'Reorganize with AI' })).toBeTruthy();
    expect(screen.getByRole('menuitem', { name: 'Rename' })).toBeTruthy();
    expect(screen.getByRole('menuitem', { name: /Export folder…/ })).toBeTruthy();
    expect(screen.getByRole('menuitem', { name: 'Move or manage…' })).toBeTruthy();
    expect(screen.getByRole('menuitem', { name: 'Merge into…' })).toBeTruthy();
    expect(screen.getByRole('menuitem', { name: 'Delete folder…' })).toBeTruthy();

    // Inline rename saves immediately on Enter.
    fireEvent.click(screen.getByRole('menuitem', { name: 'Rename' }));
    const renameInput = screen.getByRole<HTMLInputElement>('textbox', { name: 'Rename Home' });
    fireEvent.change(renameInput, { target: { value: 'Household' } });
    fireEvent.keyDown(renameInput, { key: 'Enter' });
    await waitFor(async () => {
      expect((await client.getSidebar()).folders.some((f) => f.id === 'f_home' && f.name === 'Household')).toBe(true);
    });

    // Right-click -> New subfolder creates a nested folder directly under it.
    const renamedBtn = await screen.findByRole('button', { name: /^Household/ });
    fireEvent.contextMenu(renamedBtn, { clientX: 80, clientY: 120 });
    fireEvent.click(screen.getByRole('menuitem', { name: 'New subfolder' }));
    const subInput = screen.getByRole<HTMLInputElement>('textbox', { name: 'Folder name' });
    fireEvent.change(subInput, { target: { value: 'Utilities' } });
    fireEvent.keyDown(subInput, { key: 'Enter' });
    await waitFor(async () => {
      const sub = (await client.getSidebar()).folders.find((f) => f.name === 'Utilities');
      expect(sub?.parentId).toBe('f_home');
    });

    // Right-click -> Export folder exports the folder's documents.
    fireEvent.contextMenu(await screen.findByRole('button', { name: /^Household/ }), { clientX: 80, clientY: 120 });
    fireEvent.click(screen.getByRole('menuitem', { name: /Export folder…/ }));
    await waitFor(() => expect(exportSpy).toHaveBeenCalledTimes(1));

    // Right-click -> Delete folder opens the manage dialog straight on the delete step.
    fireEvent.contextMenu(await screen.findByRole('button', { name: /^Household/ }), { clientX: 80, clientY: 120 });
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete folder…' }));
    expect(await screen.findByRole('button', { name: 'Delete folder' })).toBeTruthy();
  });

  it('opens the AI organizer for an existing folder via Reorganize with AI', async () => {
    const client = createMockClient();
    const cur = await client.getSettings();
    await client.updateSettings({ ...cur, ai: { ...cur.ai, provider: 'rules' } });
    setup(client);

    const homeBtn = await findFolderButton('Home');
    fireEvent.contextMenu(homeBtn, { clientX: 80, clientY: 120 });
    fireEvent.click(screen.getByRole('menuitem', { name: 'Reorganize with AI' }));

    expect(await screen.findByRole('heading', { name: 'Reorganize “Home” with AI' })).toBeTruthy();
    expect(await screen.findByRole('list', { name: 'Home suggestions' })).toBeTruthy();
  });

  it('gives focus back to the folder row when the menu closes with Escape (keyboard and right-click)', async () => {
    setup();
    const homeBtn = await findFolderButton('Home');
    homeBtn.focus();
    fireEvent.keyDown(homeBtn, { key: 'ContextMenu' });
    const menu = screen.getByRole('menu', { name: 'Home folder actions' });
    expect(document.activeElement).toBe(menu);
    fireEvent.keyDown(menu, { key: 'Escape' });
    await waitFor(() => expect(document.activeElement).toBe(homeBtn));

    (document.activeElement as HTMLElement).blur();
    fireEvent.contextMenu(homeBtn, { clientX: 80, clientY: 120 });
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
    await waitFor(() => expect(document.activeElement).toBe(homeBtn));
  });

  it('opens New folder menu when right-clicking the Folders section header', async () => {
    setup();
    const header = await screen.findByText('Folders');
    fireEvent.contextMenu(header, { clientX: 40, clientY: 90 });
    expect(screen.getByRole('menu', { name: 'Folder actions' })).toBeTruthy();
    fireEvent.click(screen.getByRole('menuitem', { name: 'New folder' }));
    expect(screen.getByRole('textbox', { name: 'Folder name' })).toBeTruthy();
  });

  it('collapses and expands parent folders via disclosure chevrons', async () => {
    const client = createMockClient();
    await client.saveFolder({ name: 'Utilities', parentId: 'f_home' });
    setup(client);

    const toggle = await screen.findByRole('button', { name: 'Collapse Home' });
    expect(toggle.getAttribute('aria-expanded')).toBe('true');

    fireEvent.click(toggle);
    const expand = await screen.findByRole('button', { name: 'Expand Home' });
    expect(expand.getAttribute('aria-expanded')).toBe('false');
    expect(useApp.getState().collapsedFolders).toContain('f_home');

    fireEvent.click(expand);
    expect((await screen.findByRole('button', { name: 'Collapse Home' })).getAttribute('aria-expanded')).toBe('true');
    expect(useApp.getState().collapsedFolders).not.toContain('f_home');
  });
});
