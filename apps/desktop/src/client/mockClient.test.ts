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
    // A parent folder filter includes its subfolders, like the core's SUBFOLDERS CTE.
    const filtered = await c.listDocuments({ scope: { kind: 'library' }, filters: { ...emptyFilters(), folderIds: ['f_home'] }, sort: 'newest', limit: 50 });
    expect(filtered.items.map((d) => d.id)).toContain('d_lease');

    const settings = await c.getSettings();
    await expect(c.updateSettings({ ...settings, ai: { ...settings.ai, provider: 'cli' } })).rejects.toMatchObject({ class: 'invalid' });
    const saved = await c.updateSettings({ ...settings, hideThumbnails: true });
    expect((await c.getSettings()).hideThumbnails).toBe(saved.hideThumbnails);
  });

  it('follows the core name rules for tags, categories and folders', async () => {
    const c = createMockClient();
    const paid = await c.saveTag({ name: 'Paid' });
    // Creating a name that exists returns the existing entity.
    expect((await c.saveTag({ name: ' paid ' })).id).toBe(paid.id);
    const other = await c.saveTag({ name: 'Unpaid' });
    await expect(c.saveTag({ id: other.id, name: 'PAID' })).rejects.toMatchObject({ class: 'invalid', message: 'a tag named PAID already exists; merge instead' });
    const cat = (await c.getSidebar()).categories[0];
    const second = (await c.getSidebar()).categories[1];
    await expect(c.saveCategory({ id: second.id, name: cat.name })).rejects.toMatchObject({ class: 'invalid', message: expect.stringContaining('merge instead') });

    const home = await c.saveFolder({ name: 'Kitchen', parentId: 'f_home' });
    await expect(c.saveFolder({ name: 'kitchen', parentId: 'f_home' })).rejects.toMatchObject({ class: 'invalid', message: 'a folder named kitchen already exists there' });
    // The same name under another parent is fine.
    expect((await c.saveFolder({ name: 'Kitchen' })).id).not.toBe(home.id);
  });

  it('a person merge keeps the merged name and aliases on the survivor', async () => {
    const c = createMockClient();
    const a = await c.savePerson({ name: 'Ada Kaya', aliases: ['Ada K.'] });
    const b = await c.savePerson({ name: 'A. Kaya', aliases: ['ada k.', 'Ada Kaya'] });
    await c.deleteEntity({ kind: 'person', id: b.id, replaceWith: a.id, mutationId: 'm1', dryRun: false });
    expect((await c.getSidebar()).people.find((p) => p.id === a.id)!.aliases).toEqual(['Ada K.', 'A. Kaya']);
  });

  it('import progress carries the receipt batch id', async () => {
    const c = createMockClient();
    const seen: string[] = [];
    c.subscribe((e) => { if (e.type === 'jobProgress') seen.push(e.batchId ?? ''); });
    const r = await c.importBatch({ paths: ['C:\\a.pdf'], keepSubfolders: false, onDuplicate: 'skip', idempotencyKey: 'k1' });
    await new Promise((done) => setTimeout(done));
    expect(seen).toEqual([r.batchId]);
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
    // Turning it off drops the acceptance, as the core does.
    expect((await c.updateSettings({ ...on, ai: { ...on.ai, provider: 'rules' } })).ai.disclosureAcceptedAt).toBeNull();
  });

  it('saves a localhost model server directly, without acceptance', async () => {
    const c = createMockClient();
    const s = await c.getSettings();
    expect(s.ai).toMatchObject({ localPreset: 'ollama', localBaseUrl: '', localModel: '' });
    // Any sent acceptance is cleared; the model is trimmed; empty address keeps meaning the default.
    const saved = await c.updateSettings({ ...s, ai: { ...s.ai, provider: 'local', localModel: ' qwen2.5:7b ', disclosureAcceptedAt: 5 } });
    expect(saved.ai).toMatchObject({ provider: 'local', localModel: 'qwen2.5:7b', localBaseUrl: '', disclosureAcceptedAt: null });
    const slash = await c.updateSettings({ ...saved, ai: { ...saved.ai, localBaseUrl: 'http://localhost:11434/' } });
    expect(slash.ai.localBaseUrl).toBe('http://localhost:11434');
    // Malformed address, missing model or an empty custom address: refused.
    for (const bad of [
      { localModel: '  ' },
      { localBaseUrl: 'ftp://127.0.0.1' },
      { localBaseUrl: 'http://localhost@evil.com' },
      { localPreset: 'custom' as const, localBaseUrl: '' },
    ]) {
      await expect(c.updateSettings({ ...saved, ai: { ...saved.ai, ...bad } })).rejects.toMatchObject({ class: 'invalid' });
    }
  });

  it('turns a network model server on only through enableLocalProvider', async () => {
    const c = createMockClient();
    const s = await c.getSettings();
    const lan = 'http://192.168.1.50:11434';
    await expect(c.updateSettings({ ...s, ai: { ...s.ai, provider: 'local', localBaseUrl: lan, localModel: 'llama3', disclosureAcceptedAt: 1 } }))
      .rejects.toMatchObject({ class: 'invalid', message: 'a network AI server can only be turned on with your confirmation' });

    const on = await c.enableLocalProvider({ localPreset: 'ollama', localBaseUrl: `${lan}/`, localModel: ' llama3 ' });
    expect(on.ai).toMatchObject({ provider: 'local', localPreset: 'ollama', localBaseUrl: lan, localModel: 'llama3', disclosureAcceptedAt: expect.any(Number) });

    // Same confirmed server: another model and unrelated edits are fine, acceptance kept.
    const other = await c.updateSettings({ ...on, ai: { ...on.ai, localModel: 'qwen2.5:7b' } });
    expect(other.ai).toMatchObject({ localModel: 'qwen2.5:7b', disclosureAcceptedAt: on.ai.disclosureAcceptedAt });
    await c.updateSettings({ ...other, hideThumbnails: true });
    // Another address, another preset or a new acceptance: refused.
    await expect(c.updateSettings({ ...other, ai: { ...other.ai, localBaseUrl: 'http://192.168.1.51:11434' } })).rejects.toMatchObject({ class: 'invalid' });
    await expect(c.updateSettings({ ...other, ai: { ...other.ai, localPreset: 'lmStudio' } })).rejects.toMatchObject({ class: 'invalid' });
    await expect(c.updateSettings({ ...other, ai: { ...other.ai, disclosureAcceptedAt: 2 } })).rejects.toMatchObject({ class: 'invalid' });
    // Moving back to this computer needs no acceptance and drops it.
    const back = await c.updateSettings({ ...other, ai: { ...other.ai, localBaseUrl: 'http://127.0.0.1:11434' } });
    expect(back.ai.disclosureAcceptedAt).toBeNull();
    // A loopback enable stores no acceptance either; turning it off clears it.
    const loop = await c.enableLocalProvider({ localPreset: 'ollama', localBaseUrl: '', localModel: 'qwen2.5:7b' });
    expect(loop.ai).toMatchObject({ provider: 'local', localBaseUrl: '', disclosureAcceptedAt: null });
    await expect(c.enableLocalProvider({ localPreset: 'custom', localBaseUrl: '', localModel: 'x' })).rejects.toMatchObject({ class: 'invalid' });
    await expect(c.enableLocalProvider({ localPreset: 'ollama', localBaseUrl: '', localModel: ' ' })).rejects.toMatchObject({ class: 'invalid' });
    const relan = await c.enableLocalProvider({ localPreset: 'ollama', localBaseUrl: lan, localModel: 'llama3' });
    expect((await c.updateSettings({ ...relan, ai: { ...relan.ai, provider: 'rules' } })).ai.disclosureAcceptedAt).toBeNull();
  });

  it('detects, lists and tests local model servers', async () => {
    const c = createMockClient();
    const found = await c.detectLocalProviders();
    expect(found.map((p) => p.preset)).toEqual(['ollama', 'lmStudio', 'llamaCpp', 'jan']);
    expect(found[0]).toEqual({ preset: 'ollama', baseUrl: 'http://127.0.0.1:11434', reachable: true, models: ['qwen2.5:7b', 'llama3.2:latest'], version: '0.6.5' });
    expect(found.slice(1).every((p) => !p.reachable && p.models.length === 0)).toBe(true);

    expect(await c.listLocalModels({ preset: 'ollama', baseUrl: '' })).toEqual({
      baseUrl: 'http://127.0.0.1:11434', isLoopback: true, reachable: true, models: ['qwen2.5:7b', 'llama3.2:latest'], error: null,
    });
    const lan = await c.listLocalModels({ preset: 'ollama', baseUrl: 'http://192.168.1.50:11434/' });
    expect(lan).toMatchObject({ baseUrl: 'http://192.168.1.50:11434', isLoopback: false, reachable: false, models: [] });
    expect(lan.error).toEqual(expect.any(String));
    await expect(c.listLocalModels({ preset: 'custom', baseUrl: '' })).rejects.toMatchObject({ class: 'invalid' });
    await expect(c.listLocalModels({ preset: 'ollama', baseUrl: 'file:///etc' })).rejects.toMatchObject({ class: 'invalid' });

    expect(await c.testLocalModel({ preset: 'ollama', baseUrl: '', model: 'qwen2.5:7b' }))
      .toEqual({ ok: true, latencyMs: 142, isLoopback: true, message: 'Connected and received valid JSON.' });
    expect((await c.testLocalModel({ preset: 'ollama', baseUrl: '', model: 'missing:1b' })).ok).toBe(false);
    expect((await c.testLocalModel({ preset: 'lmStudio', baseUrl: '', model: 'x' })).ok).toBe(false);
    await expect(c.testLocalModel({ preset: 'ollama', baseUrl: '', model: '' })).rejects.toMatchObject({ class: 'invalid' });
  });

  it('labels suggestions and the payload preview with the local model', async () => {
    const c = createMockClient();
    await c.enableLocalProvider({ localPreset: 'lmStudio', localBaseUrl: '', localModel: 'qwen3-8b' });
    await c.requestSuggestion('d_img4821');
    expect((await c.getSuggestion('d_img4821'))?.provider).toBe('local:lmstudio:qwen3-8b');
    expect((await c.previewSuggestionPayload('d_img4821')).provider).toBe('local');
  });
});

describe('mock client notes', () => {
  const EFT = 'Paid via EFT ref #99412 on Dec 4';

  it('lists seeded notes newest first and counts them on the record', async () => {
    const c = createMockClient();
    const notes = await c.listNotes('d_invoice');
    expect(notes.map((n) => n.body)).toEqual([EFT, 'Accountant asked to keep original invoice for Q4 VAT return.']);
    expect(notes[0].createdAt).toBeGreaterThan(notes[1].createdAt);
    expect(notes.every((n) => n.documentId === 'd_invoice')).toBe(true);
    expect((await c.getDocument('d_invoice')).noteCount).toBe(2);
    expect((await c.getDocument('d_lease')).noteCount).toBe(1);
    expect((await c.getDocument('d_flight')).noteCount).toBe(0);
    expect(await c.listNotes('d_flight')).toEqual([]);
    await expect(c.listNotes('d_missing')).rejects.toMatchObject({ class: 'notFound' });
  });

  it('adds a trimmed note, keeps its line breaks, and leaves the document version alone', async () => {
    const c = createMockClient();
    const events: FolioEvent[] = [];
    c.subscribe((e) => events.push(e));
    const before = await c.getDocument('d_flight');

    const res = await c.addNote({ documentId: 'd_flight', body: '  \n Gate moved to B12\n\n  boarding 09:40 \t\n', mutationId: 'n1' });
    expect(res.note).toMatchObject({ documentId: 'd_flight', body: 'Gate moved to B12\n\n  boarding 09:40' });
    expect(res.note.updatedAt).toBe(res.note.createdAt);
    expect(res.undoId).toEqual(expect.any(String));
    expect(await c.listNotes('d_flight')).toEqual([res.note]);

    const after = await c.getDocument('d_flight');
    expect(after.noteCount).toBe(before.noteCount + 1);
    expect(after.version).toBe(before.version);
    await Promise.resolve();
    expect(events).toContainEqual(expect.objectContaining({ type: 'documentsChanged', documentIds: ['d_flight'] }));

    // The same mutation again answers with the first result and adds nothing.
    expect(await c.addNote({ documentId: 'd_flight', body: 'Gate moved to B12', mutationId: 'n1' })).toEqual(res);
    expect((await c.getDocument('d_flight')).noteCount).toBe(1);
  });

  it('refuses an empty, an oversized, or an orphan note', async () => {
    const c = createMockClient();
    const add = (body: string, documentId = 'd_flight') => c.addNote({ documentId, body, mutationId: crypto.randomUUID() });
    await expect(add('')).rejects.toMatchObject({ class: 'invalid' });
    await expect(add(' \n\t ')).rejects.toMatchObject({ class: 'invalid' });
    await expect(add('x'.repeat(16_385))).rejects.toMatchObject({ class: 'invalid' });
    // The limit is bytes of UTF-8, not characters: 8,193 two-byte letters are over it.
    await expect(add('ü'.repeat(8_193))).rejects.toMatchObject({ class: 'invalid' });
    await expect(add('fine', 'd_missing')).rejects.toMatchObject({ class: 'notFound' });
    expect((await c.addNote({ documentId: 'd_flight', body: 'x'.repeat(16_384), mutationId: 'max' })).note.body).toHaveLength(16_384);
    expect((await c.getDocument('d_flight')).noteCount).toBe(1);

    const [note] = await c.listNotes('d_invoice');
    await expect(c.updateNote({ noteId: note.id, body: '   ', mutationId: 'u1' })).rejects.toMatchObject({ class: 'invalid' });
    await expect(c.updateNote({ noteId: 'n_missing', body: 'x', mutationId: 'u2' })).rejects.toMatchObject({ class: 'notFound' });
    await expect(c.deleteNote({ noteId: 'n_missing', mutationId: 'x1' })).rejects.toMatchObject({ class: 'notFound' });
    expect((await c.listNotes('d_invoice'))[0]).toEqual(note);
  });

  it('edits a note in place and deletes it, without touching the document version', async () => {
    const c = createMockClient();
    const doc = await c.getDocument('d_invoice');
    const [note, older] = await c.listNotes('d_invoice');

    const same = await c.updateNote({ noteId: note.id, body: ` ${EFT} `, mutationId: 'u0' });
    expect(same.note).toEqual(note);

    const res = await c.updateNote({ noteId: note.id, body: ' Paid via EFT ref #99412 on Dec 5\n', mutationId: 'u1' });
    expect(res.note).toMatchObject({ id: note.id, documentId: 'd_invoice', body: 'Paid via EFT ref #99412 on Dec 5', createdAt: note.createdAt });
    expect(res.note.updatedAt).not.toBe(note.updatedAt);
    // Still ordered by when it was written, not by when it was edited.
    expect(await c.listNotes('d_invoice')).toEqual([res.note, older]);

    const gone = await c.deleteNote({ noteId: note.id, mutationId: 'x1' });
    expect(gone).toMatchObject({ documentIds: ['d_invoice'], affected: 1, undoId: expect.any(String) });
    expect(await c.deleteNote({ noteId: note.id, mutationId: 'x1' })).toEqual(gone);
    expect(await c.listNotes('d_invoice')).toEqual([older]);
    const after = await c.getDocument('d_invoice');
    expect(after.noteCount).toBe(doc.noteCount - 1);
    expect(after.version).toBe(doc.version);
  });

  it('finds a document by its note and excerpts the note when no page matches', async () => {
    const c = createMockClient();
    const res = await c.search(searchReq('EFT 99412'));
    expect(res.hits.map((h) => h.document.id)).toEqual(['d_invoice']);
    const hit = res.hits[0];
    expect(hit).toMatchObject({ matchedNote: true, page: null, excerpt: EFT, titleMatchOffsets: [] });
    expect(hit.matchOffsets.map(([a, b]) => hit.excerpt.slice(a, b))).toEqual(['EFT', '99412']);

    // A page match wins over the note, and other hits are never marked.
    const paid = (await c.search(searchReq('paid'))).hits.find((h) => h.document.id === 'd_invoice')!;
    expect(paid).toMatchObject({ matchedNote: false, page: 1 });
    expect((await c.search(searchReq('zurich'))).hits.every((h) => !h.matchedNote)).toBe(true);
    // A metadata-only hit with no matching note keeps the first page's opening.
    const byTag = (await c.search(searchReq('renovation'))).hits[0];
    expect(byTag).toMatchObject({ matchedNote: false, page: null, matchOffsets: [] });

    // Search follows the notes as they change.
    const added = await c.addNote({ documentId: 'd_flight', body: 'Upgraded to business, voucher KX7731', mutationId: 'n1' });
    expect((await c.search(searchReq('kx7731'))).hits[0]).toMatchObject({ document: { id: 'd_flight', noteCount: 1 }, matchedNote: true });
    await c.deleteNote({ noteId: added.note.id, mutationId: 'x1' });
    expect((await c.search(searchReq('kx7731'))).hits).toHaveLength(0);
  });

  it('undoes adding, editing and deleting a note', async () => {
    const c = createMockClient();
    const seeded = await c.listNotes('d_invoice');
    const version = (await c.getDocument('d_invoice')).version;
    const state = async () => ({ notes: await c.listNotes('d_invoice'), doc: await c.getDocument('d_invoice') });

    const added = await c.addNote({ documentId: 'd_invoice', body: 'Refund pending', mutationId: 'n1' });
    expect((await state()).doc.noteCount).toBe(3);
    expect((await c.undo(added.undoId)).receipt.documentIds).toEqual(['d_invoice']);
    expect(await state()).toMatchObject({ notes: seeded, doc: { noteCount: 2, version } });
    expect((await c.search(searchReq('refund'))).hits).toHaveLength(0);

    const edited = await c.updateNote({ noteId: seeded[0].id, body: 'Paid in cash', mutationId: 'u1' });
    expect((await c.search(searchReq('EFT 99412'))).hits).toHaveLength(0);
    await c.undo(edited.undoId);
    // The old text and the old `updatedAt` both come back.
    expect(await state()).toMatchObject({ notes: seeded, doc: { noteCount: 2, version } });

    const events: FolioEvent[] = [];
    c.subscribe((e) => events.push(e));
    const deleted = await c.deleteNote({ noteId: seeded[0].id, mutationId: 'x1' });
    expect((await state()).doc.noteCount).toBe(1);
    await c.undo(deleted.undoId!);
    expect(await state()).toMatchObject({ notes: seeded, doc: { noteCount: 2, version } });
    expect((await c.search(searchReq('EFT 99412'))).hits[0]).toMatchObject({ matchedNote: true });
    await Promise.resolve();
    expect(events.filter((e) => e.type === 'documentsChanged')).toHaveLength(2);
    await expect(c.undo(deleted.undoId!)).rejects.toMatchObject({ class: 'notFound' });
  });

  it('undoing a metadata edit keeps a note written after it', async () => {
    const c = createMockClient();
    const doc = await c.getDocument('d_flight');
    const res = await c.updateDocument({ documentId: 'd_flight', expectedVersion: doc.version, changes: [{ op: 'setTitle', title: 'LX 1805' }], mutationId: 'm1' });
    if (res.status !== 'updated') throw new Error('expected update');
    const added = await c.addNote({ documentId: 'd_flight', body: 'Seat changed to 14C', mutationId: 'n1' });

    await c.undo(res.undoId);
    expect(await c.getDocument('d_flight')).toMatchObject({ title: 'Flight to Zürich', noteCount: 1 });
    expect(await c.listNotes('d_flight')).toEqual([added.note]);
  });
});

describe('mock client home summary and AI taxonomy settings', () => {
  it('computes accurate home summary metrics and excludes trashed documents', async () => {
    const c = createMockClient();
    const s = await c.getHomeSummary();
    expect(s.documentCount).toBe(10);
    expect(s.inboxCount).toBe(2);
    expect(s.unfiledCount).toBe(2);
    expect(s.starredCount).toBe(4);
    expect(s.indexedCount).toBe(10);
    expect(s.pendingJobs).toBe(0);
    expect(s.needsReviewCount).toBe(2);
    expect(s.needsReviewItems.map((d) => d.id)).toEqual(['d_img4821', 'd_scan0094']);
    expect(s.categories.find((cat) => cat.categoryId === null)?.name).toBe('Uncategorized');
    expect(s.categories.find((cat) => cat.categoryId === null)?.count).toBe(2);
    expect(s.activity).toHaveLength(12);

    // Trashing an inbox document updates counts and excludes it from home summary.
    await c.trashDocuments({ documentIds: ['d_img4821'], mutationId: 'trash-1' });
    const after = await c.getHomeSummary();
    expect(after.documentCount).toBe(9);
    expect(after.inboxCount).toBe(1);
    expect(after.needsReviewCount).toBe(1);
    expect(after.needsReviewItems.map((d) => d.id)).toEqual(['d_scan0094']);
  });

  it('validates taxonomyLanguage, previews organization language, and enforces taxonomyStrict', async () => {
    const c = createMockClient();
    const s = await c.getSettings();
    expect(s.ai.taxonomyLanguage).toBe('en');
    expect(s.ai.taxonomyStrict).toBe(false);
    expect(s.ai.titleLanguage).toBe('');

    await expect(c.updateSettings({ ...s, ai: { ...s.ai, taxonomyLanguage: '' } })).rejects.toMatchObject({ class: 'invalid' });
    await expect(c.updateSettings({ ...s, ai: { ...s.ai, taxonomyLanguage: 'auto' } })).rejects.toMatchObject({ class: 'invalid' });

    const updated = await c.updateSettings({ ...s, ai: { ...s.ai, provider: 'rules', taxonomyLanguage: 'tr', taxonomyStrict: true } });
    expect(updated.ai.taxonomyLanguage).toBe('tr');
    expect(updated.ai.taxonomyStrict).toBe(true);

    const preview = await c.previewSuggestionPayload('d_img4821');
    expect(preview.text).toContain('Organization language: tr');
    expect(preview.text).toContain('Taxonomy strictness: strict');

    // Remove all categories/folders to verify taxonomyStrict omits createNames for category/folder.
    for (const cat of (await c.getSidebar()).categories) {
      await c.deleteEntity({ kind: 'category', id: cat.id, dryRun: false, mutationId: `dc_${cat.id}` });
    }
    for (const f of (await c.getSidebar()).folders) {
      await c.deleteEntity({ kind: 'folder', id: f.id, dryRun: false, mutationId: `df_${f.id}` });
    }
    await c.requestSuggestion('d_img4821');
    const sug = await c.getSuggestion('d_img4821');
    expect(sug?.fields.some((f) => f.key === 'category')).toBe(false);
    expect(sug?.fields.some((f) => f.key === 'folder')).toBe(false);
  });
});
