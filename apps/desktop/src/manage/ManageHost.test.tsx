import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useApp, type ManageTarget } from '../app/state';
import { ClientProvider, createMockClient, emptyFilters, type CatalogKind, type DocumentClient } from '../client';
import { ManageHost, openCatalogList } from './ManageHost';

const initial = useApp.getState();
afterEach(() => {
  cleanup();
  useApp.setState(initial, true);
  localStorage.removeItem('folio.pinnedItems');
});

function setup(target: ManageTarget | null, client: DocumentClient = createMockClient()) {
  const deleteEntity = vi.spyOn(client, 'deleteEntity');
  useApp.getState().setManage(target);
  render(
    <ClientProvider client={client}>
      <ManageHost />
    </ClientProvider>,
  );
  return { client, deleteEntity };
}

const click = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));
const listOf = async (client: DocumentClient, kind: CatalogKind) => {
  const s = await client.getSidebar();
  return { folder: s.folders, category: s.categories, tag: s.tags, person: s.people, savedView: s.savedViews }[kind] as { id: string }[];
};
const closed = () => waitFor(() => expect(useApp.getState().manage).toBeNull());

describe('manage dialog', () => {
  it.each([
    ['folder', 'f_home'],
    ['category', 'c_contract'],
    ['tag', 't_signed'],
    ['person', 'p_emre'],
    ['savedView', 'v_tax_2026'],
  ] as const)('dry-runs a %s delete, changes nothing before confirm, then deletes with undo', async (kind, id) => {
    const { client, deleteEntity } = setup({ kind, id });
    await screen.findByRole('dialog', { name: `Edit ${kind === 'savedView' ? 'view' : kind}` });
    click('Delete…');
    expect(document.activeElement?.tagName).toBe('H3'); // the destructive button is never focused for you
    expect(await screen.findByText('You can undo this.')).toBeTruthy();
    expect(deleteEntity).toHaveBeenCalledTimes(1);
    expect(deleteEntity.mock.calls[0][0]).toMatchObject({ kind, id, dryRun: true });
    expect((await listOf(client, kind)).some((x) => x.id === id)).toBe(true);

    click(/^Delete (folder|category|tag|person|saved view)$/);
    await closed();
    expect(deleteEntity.mock.calls[1][0]).toMatchObject({ kind, id, dryRun: false });
    expect((await listOf(client, kind)).some((x) => x.id === id)).toBe(false);
    expect(useApp.getState().toast?.undoId).toBeTruthy();
  });

  it('previews a tag merge, changes nothing before confirm, then merges', async () => {
    const { client, deleteEntity } = setup({ kind: 'tag', id: 't_rent' });
    await screen.findByRole('dialog', { name: 'Edit tag' });
    click('Merge into…');
    expect((screen.getByRole('button', { name: 'Merge' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByRole('combobox', { name: 'Merge into' }), { target: { value: 't_signed' } });
    expect(await screen.findByText(/tagged “Rent” is tagged “Signed” instead/)).toBeTruthy();
    expect(deleteEntity.mock.calls.every(([r]) => r.dryRun)).toBe(true);
    expect((await client.getDocument('d_lease')).tagIds).toEqual(['t_rent', 't_signed']);

    click('Merge into “Signed”');
    await closed();
    expect((await client.getDocument('d_lease')).tagIds).toEqual(['t_signed']);
    expect(useApp.getState().toast?.message).toBe('Merged “Rent” into “Signed”. 1 document changed');
  });

  it('merges people, moves the scope to the survivor, and Undo restores the links', async () => {
    useApp.getState().setScope({ kind: 'person', id: 'p_ada' });
    const { client } = setup({ kind: 'person', id: 'p_ada' });
    await screen.findByRole('dialog', { name: 'Edit person' });
    click('Merge into…');
    fireEvent.change(screen.getByRole('combobox', { name: 'Merge into' }), { target: { value: 'p_selman' } });
    expect(await screen.findByText(/aliases become aliases of “Selman Kaya”/)).toBeTruthy();
    click('Merge into “Selman Kaya”');
    await closed();

    expect(useApp.getState().scope).toEqual({ kind: 'person', id: 'p_selman' });
    expect((await client.getDocument('d_lease')).people.map((p) => p.personId)).toEqual(['p_selman']);
    await client.undo(useApp.getState().toast!.undoId!);
    expect((await client.getDocument('d_lease')).people.map((p) => p.personId)).toEqual(['p_selman', 'p_ada']);
    expect((await client.getSidebar()).people.some((p) => p.id === 'p_ada')).toBe(true);
  });

  it('deleting a folder keeps its documents and moves the scope off it', async () => {
    useApp.getState().setScope({ kind: 'folder', id: 'f_home' });
    const { client } = setup({ kind: 'folder', id: 'f_home' });
    await screen.findByRole('dialog', { name: 'Edit folder' });
    click('Delete…');
    expect(await screen.findByText(/will move to the top level\./)).toBeTruthy();
    click('Delete folder');
    await closed();
    expect(useApp.getState().scope).toEqual({ kind: 'library' });
    const lease = await client.getDocument('d_lease');
    expect([lease.folderId, lease.trashedAt]).toEqual([null, null]);
    expect((await client.listDocuments({ scope: { kind: 'library' }, filters: emptyFilters(), sort: 'newest', limit: 50 })).total).toBe(10);
  });

  it('retargets or drops filter chips that point at a merged or deleted entity', async () => {
    useApp.getState().setFilters({ ...emptyFilters(), tagIds: ['t_rent'], categoryIds: ['c_report'] });
    setup({ kind: 'tag', id: 't_rent' });
    await screen.findByRole('dialog', { name: 'Edit tag' });
    click('Merge into…');
    fireEvent.change(screen.getByRole('combobox', { name: 'Merge into' }), { target: { value: 't_paid' } });
    await screen.findByText(/tagged “Rent”/);
    click('Merge into “Paid”');
    await closed();
    expect(useApp.getState().filters.tagIds).toEqual(['t_paid']);

    useApp.getState().setManage({ kind: 'category', id: 'c_report' });
    await screen.findByRole('dialog', { name: 'Edit category' });
    click('Delete…');
    await screen.findByText(/loses the category “Report”/);
    click('Delete category');
    await closed();
    expect(useApp.getState().filters.categoryIds).toEqual([]);
  });

  it('a rename onto an existing tag name is an error that offers the merge instead', async () => {
    const { client, deleteEntity } = setup({ kind: 'tag', id: 't_rent' });
    const saveTag = vi.spyOn(client, 'saveTag');
    await screen.findByRole('dialog', { name: 'Edit tag' });
    fireEvent.change(screen.getByRole('textbox', { name: 'Name' }), { target: { value: '  PAID ' } });
    click('Save');
    expect(screen.getByRole('alert').textContent).toContain('A tag named “Paid” already exists.');
    expect(saveTag).not.toHaveBeenCalled();
    click('Merge into “Paid” instead…');
    expect((screen.getByRole('combobox', { name: 'Merge into' }) as HTMLSelectElement).value).toBe('t_paid');
    await screen.findByText(/tagged “Rent” is tagged “Paid” instead/);
    expect(deleteEntity.mock.calls.map(([r]) => r.dryRun)).toEqual([true]);
  });

  it('renames in place, keeping the category colour', async () => {
    const { client } = setup({ kind: 'category', id: 'c_contract' });
    await screen.findByRole('dialog', { name: 'Edit category' });
    fireEvent.change(screen.getByRole('textbox', { name: 'Name' }), { target: { value: 'Contracts' } });
    click('Save');
    expect(await screen.findByText('Renamed to “Contracts”')).toBeTruthy();
    expect((await client.getSidebar()).categories.find((c) => c.id === 'c_contract')).toMatchObject({ name: 'Contracts', color: '#B84A27' });
  });

  it('shows a duplicate sibling folder name in place and never offers a cycle', async () => {
    const client = createMockClient();
    const inner = await client.saveFolder({ name: 'home', parentId: 'f_finance' });
    await client.saveFolder({ name: 'Deeper', parentId: inner.id });
    setup({ kind: 'folder', id: inner.id }, client);
    await screen.findByRole('dialog', { name: 'Edit folder' });
    const location = screen.getByRole('combobox', { name: 'Location' });
    expect(within(location).queryByText('Finance / home / Deeper')).toBeNull();
    fireEvent.change(location, { target: { value: '' } });
    click('Save');
    expect(screen.getByRole('alert').textContent).toContain('A folder named “Home” is already at the top level.');
  });

  it('tells people who share a name apart', async () => {
    const client = createMockClient();
    const aunt = await client.savePerson({ name: 'Ada Kaya', note: 'Aunt, Izmir', aliases: [] });
    setup({ kind: 'person', id: 'p_ada' }, client);
    await screen.findByRole('dialog', { name: 'Edit person' });
    expect(screen.getByRole('note').textContent).toContain('Also named “Ada Kaya”: Ada Kaya (Aunt, Izmir).');
    click('Merge into…');
    const options = within(screen.getByRole('combobox', { name: 'Merge into' })).getAllByRole('option').map((o) => o.textContent);
    expect(options).toContain('Ada Kaya (Aunt, Izmir)');

    cleanup();
    setup({ kind: 'person', id: aunt.id }, client);
    await screen.findByRole('dialog', { name: 'Edit person' });
    click('Merge into…');
    const back = within(screen.getByRole('combobox', { name: 'Merge into' })).getAllByRole('option').map((o) => o.textContent);
    expect(back).toContain('Ada Kaya (3 documents)');
  });

  it('marks a broken saved view, names what is gone, and saves only once it is removed', async () => {
    const client = createMockClient();
    await client.deleteEntity({ kind: 'tag', id: 't_tax2026', dryRun: false, mutationId: 'm1' });
    const save = vi.spyOn(client, 'saveSavedView');
    setup({ kind: 'savedView', id: 'v_tax_2026' }, client);
    await screen.findByRole('dialog', { name: 'Edit view' });
    expect(screen.getByRole('note').textContent).toContain('a tag it uses no longer exists');
    fireEvent.change(screen.getByRole('textbox', { name: 'Name' }), { target: { value: 'Taxes' } });
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true);
    click('Remove filter Missing tag');
    click('Save');
    await screen.findByText('Renamed to “Taxes”');
    expect(save.mock.calls[0][0].filters.tagIds).toEqual([]);
  });

  it('lists every folder, category and tag with its count and opens one', async () => {
    setup(null);
    openCatalogList();
    const list = await screen.findByRole('dialog', { name: 'Organize taxonomy' });
    expect(within(list).getByRole('region', { name: 'Folders' })).toBeTruthy();
    expect(within(list).getByRole('region', { name: 'Categories' })).toBeTruthy();
    fireEvent.click(await within(list).findByRole('button', { name: 'Rent, 1 document' }));
    expect(useApp.getState().manage).toEqual({ kind: 'tag', id: 't_rent' });
    fireEvent.keyDown(await screen.findByRole('dialog', { name: 'Edit tag' }), { key: 'Escape' });
    fireEvent.keyDown(await screen.findByRole('dialog', { name: 'Organize taxonomy' }), { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('shows folders by full path and opens a folder to edit, move, merge or delete', async () => {
    const client = createMockClient();
    await client.saveFolder({ name: 'Utilities', parentId: 'f_home' });
    setup(null, client);
    openCatalogList();
    const folders = within(await screen.findByRole('dialog', { name: 'Organize taxonomy' })).getByRole('region', { name: 'Folders' });
    await within(folders).findByRole('button', { name: 'Home / Utilities, 0 documents' });
    const rows = within(folders).getAllByRole('button', { name: /documents?$/ }).map((b) => b.getAttribute('aria-label'));
    expect(rows).toEqual(['Finance, 2 documents', 'Home, 3 documents', 'Home / Utilities, 0 documents', 'Travel, 2 documents', 'Work, 1 document']);
    fireEvent.click(within(folders).getByRole('button', { name: 'Home, 3 documents' }));
    expect(useApp.getState().manage).toEqual({ kind: 'folder', id: 'f_home' });
    expect(await screen.findByRole('dialog', { name: 'Edit folder' })).toBeTruthy();
  });

  it('pins and unpins folders and categories from the list, never tags', async () => {
    setup(null);
    openCatalogList();
    const list = await screen.findByRole('dialog', { name: 'Organize taxonomy' });
    const folders = within(list).getByRole('region', { name: 'Folders' });
    const categories = within(list).getByRole('region', { name: 'Categories' });

    fireEvent.click(await within(folders).findByRole('button', { name: 'Pin Travel to sidebar' }));
    fireEvent.click(await within(categories).findByRole('button', { name: 'Pin Invoice to sidebar' }));
    expect(useApp.getState().pinnedItems).toEqual([{ kind: 'folder', id: 'f_travel' }, { kind: 'category', id: 'c_invoice' }]);
    expect(useApp.getState().toast?.message).toBe('Pinned “Invoice” to sidebar');
    expect(useApp.getState().manage).toBeNull(); // pinning does not open the row
    const unpin = within(folders).getByRole('button', { name: 'Unpin Travel from sidebar' });
    expect(unpin.getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(unpin);
    expect(useApp.getState().pinnedItems).toEqual([{ kind: 'category', id: 'c_invoice' }]);
    expect(useApp.getState().toast?.message).toBe('Unpinned “Travel” from sidebar');

    expect(within(within(list).getByRole('region', { name: 'Tags' })).queryByRole('button', { name: /^Pin / })).toBeNull();
  });

  it('creates a folder and a category inline', async () => {
    const { client } = setup(null);
    openCatalogList();
    const list = await screen.findByRole('dialog', { name: 'Organize taxonomy' });

    fireEvent.click(within(list).getByRole('button', { name: 'New folder' }));
    const folderName = within(list).getByRole('textbox', { name: 'Folder name' });
    fireEvent.change(folderName, { target: { value: 'Archive' } });
    fireEvent.keyDown(folderName, { key: 'Enter' });
    await waitFor(() => expect(useApp.getState().toast?.message).toBe('Created folder “Archive”'));
    expect(screen.getByRole('dialog', { name: 'Organize taxonomy' })).toBeTruthy(); // Enter in the field never closes the list
    expect(await within(list).findByRole('button', { name: 'Archive, 0 documents' })).toBeTruthy();

    fireEvent.click(within(list).getByRole('button', { name: 'New category' }));
    const categoryName = within(list).getByRole('textbox', { name: 'Category name' });
    fireEvent.change(categoryName, { target: { value: 'Warranty' } });
    fireEvent.keyDown(categoryName, { key: 'Enter' });
    await waitFor(() => expect(useApp.getState().toast?.message).toBe('Created category “Warranty”'));
    expect((await client.getSidebar()).categories.some((c) => c.name === 'Warranty')).toBe(true);
  });

  it('finds any folder, category or tag from one search, and Escape clears it first', async () => {
    setup(null);
    openCatalogList();
    const list = await screen.findByRole('dialog', { name: 'Organize taxonomy' });
    const search = await within(list).findByRole('searchbox', { name: 'Find a folder, category or tag' });

    fireEvent.change(search, { target: { value: 'trav' } });
    expect(within(list).getAllByRole('button', { name: 'Travel, 2 documents' })).toHaveLength(2); // the folder and the category
    expect(within(list).queryByRole('region', { name: 'Tags' })).toBeNull();
    expect(within(within(list).getByRole('region', { name: 'Folders' })).getAllByRole('button', { name: /documents?$/ })).toHaveLength(1);
    expect(within(within(list).getByRole('region', { name: 'Categories' })).getAllByRole('button', { name: /documents?$/ })).toHaveLength(1);

    fireEvent.change(search, { target: { value: 'zzz' } });
    expect(within(list).getByText('No matches for “zzz”.')).toBeTruthy();

    fireEvent.keyDown(search, { key: 'Escape' });
    expect((search as HTMLInputElement).value).toBe('');
    expect(screen.getByRole('dialog', { name: 'Organize taxonomy' })).toBeTruthy();
  });
});
