import { afterEach, describe, expect, it } from 'vitest';
import { useApp } from '../app/state';
import { createMockClient } from '../client';
import { trashOrRestore, viewOrder } from './actions';

const initial = useApp.getState();
afterEach(() => {
  useApp.setState(initial, true);
  viewOrder.ids = [];
});

describe('trashOrRestore', () => {
  it('hands the reader to the next document, or the previous one at the end', async () => {
    const client = createMockClient();
    const ids = (await client.listDocuments({ scope: { kind: 'library' }, filters: initial.filters, sort: 'newest', limit: 50 })).items.map((d) => d.id);
    viewOrder.ids = ids;

    useApp.setState({ selectedId: ids[2] });
    await trashOrRestore(client, [ids[2]], false);
    expect(useApp.getState().selectedId).toBe(ids[3]);

    useApp.setState({ selectedId: ids.at(-1)! });
    await trashOrRestore(client, [ids.at(-1)!], false);
    expect(useApp.getState().selectedId).toBe(ids.at(-2));
  });
});
