import { describe, expect, it } from 'vitest';
import { emptyFilters } from './DocumentClient';
import type { FolioEvent, SearchRequest } from './generated';
import { createMockClient } from './mockClient';

const searchReq = (text: string, extra: Partial<SearchRequest> = {}): SearchRequest => ({
  requestId: 'q1', text, scope: { kind: 'library' }, filters: emptyFilters(), sort: 'relevance', limit: 30, ...extra,
});

describe('mock client', () => {
  it('finds the deposit clause on page 2 with UTF-16 match offsets and a highlight rect', async () => {
    const c = createMockClient();
    const res = await c.search(searchReq('security deposit'));
    const hit = res.hits[0];
    expect(res.requestId).toBe('q1');
    expect(hit.document.id).toBe('d_lease');
    expect(hit.page).toBe(2);
    const marked = hit.matchOffsets.map(([a, b]) => hit.excerpt.slice(a, b).toLowerCase());
    expect(marked).toContain('deposit');
    expect(marked).toContain('security');

    const page = await c.getPage({ revisionId: hit.document.revisionId, page: 2, scale: 'x1', highlight: 'deposit' });
    expect(page.highlights).toHaveLength(1);
    expect(page.imageUrl).toMatch(/^data:image\/svg\+xml/);
  });

  it('folds accents so "zurich" finds Zürich, and reports matches hidden by scope', async () => {
    const c = createMockClient();
    const all = await c.search(searchReq('zurich'));
    expect(all.hits.map((h) => h.document.id).sort()).toEqual(['d_alps', 'd_flight', 'd_scan0094', 'd_statement']);
    const inWork = await c.search(searchReq('zurich', { scope: { kind: 'folder', id: 'f_work' } }));
    expect(inWork.hits).toHaveLength(0);
    expect(inWork.matchesOutsideScope).toBe(4);
  });

  it('lists the shared lease under both tenants; facets OR within and AND between', async () => {
    const c = createMockClient();
    const list = (personId: string, categoryIds: string[] = []) =>
      c.listDocuments({ scope: { kind: 'person', id: personId }, filters: { ...emptyFilters(), categoryIds }, sort: 'newest', limit: 50 });
    expect((await list('p_ada', ['c_contract'])).items.map((d) => d.id)).toEqual(['d_lease']);
    expect((await list('p_selman', ['c_contract'])).items.map((d) => d.id)).toEqual(['d_lease']);
    expect((await list('p_ada', ['c_contract', 'c_travel'])).total).toBe(2);
    const view = await c.listDocuments({ scope: { kind: 'savedView', id: 'v_ada_contracts' }, filters: emptyFilters(), sort: 'newest', limit: 50 });
    expect(view.items.map((d) => d.id)).toEqual(['d_lease']);
  });

  it('updates against the expected version, rejects a stale one, and undoes', async () => {
    const c = createMockClient();
    const events: FolioEvent[] = [];
    c.subscribe((e) => events.push(e));
    const before = await c.getDocument('d_lease');
    const changes = [{ op: 'removeTags' as const, tagIds: ['t_rent'] }];

    const res = await c.updateDocument({ documentId: 'd_lease', expectedVersion: before.version, changes, mutationId: 'm1' });
    if (res.status !== 'updated') throw new Error('expected update');
    expect(res.document.tagIds).toEqual(['t_signed']);
    expect(res.document.version).toBe(before.version + 1);

    const stale = await c.updateDocument({ documentId: 'd_lease', expectedVersion: before.version, changes, mutationId: 'm2' });
    expect(stale.status).toBe('conflict');

    await c.undo(res.undoId);
    const after = await c.getDocument('d_lease');
    expect(after.tagIds).toEqual(['t_rent', 't_signed']);
    expect(after.version).toBeGreaterThan(res.document.version);
    await Promise.resolve();
    expect(events.filter((e) => e.type === 'documentsChanged').length).toBeGreaterThanOrEqual(2);
  });

  it('applies the accepted suggestion fields only, leaving the person unlinked, then undoes', async () => {
    const c = createMockClient();
    const s = await c.getSuggestion('d_img4821');
    if (!s) throw new Error('expected a suggestion');
    expect(s.fields.find((f) => f.key === 'people')?.preselected).toBe(false);

    const accepted = s.fields.filter((f) => f.preselected).map((f) => f.key);
    const res = await c.reviewSuggestion({
      suggestionId: s.id, expectedVersion: s.documentVersion, acceptedKeys: accepted, edits: [], markReviewed: true, mutationId: 'r1',
    });
    if (res.status !== 'updated') throw new Error('expected update');
    expect(res.document).toMatchObject({ title: 'Oak desk receipt', categoryId: 'c_receipt', folderId: 'f_home', reviewState: 'reviewed', people: [] });
    expect(await c.getSuggestion('d_img4821')).toBeNull();

    await c.undo(res.undoId);
    expect((await c.getDocument('d_img4821')).reviewState).toBe('inbox');
    expect(await c.getSuggestion('d_img4821')).not.toBeNull();
  });

  it('trashes out of every ordinary scope and restores', async () => {
    const c = createMockClient();
    await c.trashDocuments({ documentIds: ['d_lease'], mutationId: 't1' });
    const lib = await c.listDocuments({ scope: { kind: 'library' }, filters: emptyFilters(), sort: 'newest', limit: 50 });
    expect(lib.items.some((d) => d.id === 'd_lease')).toBe(false);
    expect((await c.search(searchReq('deposit'))).hits).toHaveLength(0);
    expect((await c.getSidebar()).trashCount).toBe(1);
    await c.restoreDocuments({ documentIds: ['d_lease'], mutationId: 't2' });
    expect((await c.search(searchReq('deposit'))).hits).toHaveLength(1);
  });

  it('an edit replaces the suggestion change for an accepted field; an edit without its key is refused', async () => {
    const c = createMockClient();
    const s = await c.getSuggestion('d_img4821');
    if (!s) throw new Error('expected a suggestion');
    const edits = [{ op: 'addPeople' as const, people: [{ personId: 'p_emre', role: 'Buyer' }] }];
    const req = { suggestionId: s.id, expectedVersion: s.documentVersion, edits, markReviewed: true, mutationId: 'r1' };

    await expect(c.reviewSuggestion({ ...req, acceptedKeys: ['title'] })).rejects.toMatchObject({ class: 'invalid' });
    const res = await c.reviewSuggestion({ ...req, acceptedKeys: ['people'] });
    if (res.status !== 'updated') throw new Error('expected update');
    expect(res.document.people).toEqual([{ personId: 'p_emre', role: 'Buyer' }]);
    expect(res.document.title).not.toBe('Oak desk receipt');
  });

  it('counts a folder with its subfolders, and keeps settings valid', async () => {
    const c = createMockClient();
    const count = async (id: string) => (await c.getSidebar()).folders.find((f) => f.id === id)!.documentCount;
    const home = await count('f_home');
    const sub = await c.saveFolder({ name: 'Kitchen', parentId: 'f_home' });
    const lease = await c.getDocument('d_lease');
    const moved = lease.folderId === 'f_home' ? 0 : 1;
    await c.updateDocument({ documentId: 'd_lease', expectedVersion: lease.version, changes: [{ op: 'setFolder', folderId: sub.id }], mutationId: 'f1' });
    expect(await count(sub.id)).toBe(1);
    expect(await count('f_home')).toBe(home + moved);

    const settings = await c.getSettings();
    await expect(c.updateSettings({ ...settings, ai: { ...settings.ai, provider: 'cli' } })).rejects.toMatchObject({ class: 'invalid' });
    const saved = await c.updateSettings({ ...settings, hideThumbnails: true });
    expect((await c.getSettings()).hideThumbnails).toBe(saved.hideThumbnails);
  });

  it('turns the CLI provider on only through enableCliProvider', async () => {
    const c = createMockClient();
    const s = await c.getSettings();
    // Even with an acceptance in hand, an update cannot switch it on.
    await expect(c.updateSettings({ ...s, ai: { ...s.ai, provider: 'cli', disclosureAcceptedAt: 1 } })).rejects.toMatchObject({ class: 'invalid' });
    const on = await c.enableCliProvider({ cliPreset: 'custom', cliCommand: 'my-agent --json' });
    expect(on.ai).toMatchObject({ provider: 'cli', cliPreset: 'custom', cliCommand: 'my-agent --json', disclosureAcceptedAt: expect.any(Number) });
    // Kept on unchanged: fine. Retargeted or re-accepted: refused.
    await c.updateSettings({ ...on, hideThumbnails: true });
    await expect(c.updateSettings({ ...on, ai: { ...on.ai, cliCommand: 'other' } })).rejects.toMatchObject({ class: 'invalid' });
    await expect(c.updateSettings({ ...on, ai: { ...on.ai, disclosureAcceptedAt: 2 } })).rejects.toMatchObject({ class: 'invalid' });
    await expect(c.enableCliProvider({ cliPreset: 'custom', cliCommand: ' ' })).rejects.toMatchObject({ class: 'invalid' });
  });
});
