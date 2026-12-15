import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { useApp } from '../app/state';
import { ClientProvider, createMockClient, type DocumentClient, type HomeSummary, type SidebarSummary } from '../client';
import { HomeView } from '../home/HomeView';
import { canonicalKey, findTaxonomyDuplicates } from './taxonomyDuplicates';

const initial = useApp.getState();

afterEach(() => {
  cleanup();
  localStorage.clear();
  useApp.setState(initial, true);
});

function makeSidebar(partial: Partial<SidebarSummary> = {}): SidebarSummary {
  return {
    folders: [],
    categories: [],
    tags: [],
    people: [],
    savedViews: [],
    inboxCount: 0,
    inboxReadySuggestions: 0,
    trashCount: 0,
    status: {
      libraryId: 'lib_1',
      libraryDir: 'D:\\Folio',
      documentCount: 0,
      pendingJobs: 0,
      failedJobs: 0,
      lowDiskSpace: false,
      processingPaused: false,
    },
    ...partial,
  };
}

describe('Gate 2 Frontend & Taxonomy Boundary Probes', () => {
  it('resists corrupt localStorage["folio.homeWidgets"] JSON and invalid shapes', async () => {
    for (const raw of ['{corrupt json', 'null', '123', '"string"', '[]', '{"pulse":"false","vault":false}']) {
      localStorage.setItem('folio.homeWidgets', raw);
      const { unmount } = render(
        <ClientProvider client={createMockClient()}>
          <HomeView />
        </ClientProvider>,
      );
      expect(await screen.findByRole('region', { name: 'Library pulse' })).toBeTruthy();
      expect(screen.getByRole('region', { name: 'Household and quick jump' })).toBeTruthy();
      expect(screen.getByRole('region', { name: 'Upcoming and reminders' })).toBeTruthy();
      if (raw.includes('"vault":false')) {
        expect(screen.queryByRole('region', { name: 'Vault and live intakes' })).toBeNull();
      } else {
        expect(screen.getByRole('region', { name: 'Vault and live intakes' })).toBeTruthy();
      }
      unmount();
    }
  });

  it('handles HomeView when all categories are Uncategorized and when needsReviewCount > 0 with inboxCount === 0', async () => {
    const mock = createMockClient();
    const base = await mock.getHomeSummary();
    const lockedDoc = { ...base.needsReviewItems[0], reviewState: 'reviewed' as const, flags: ['needsPassword' as const] };
    const customSummary: HomeSummary = {
      ...base,
      inboxCount: 0,
      needsReviewCount: 1,
      attention: { ...base.attention, needsPassword: 1, totalFlaggedDocs: 1 },
      needsReviewItems: [lockedDoc],
      categories: [{ categoryId: null, name: 'Uncategorized', color: null, count: 10, bytes: 12000 }],
    };
    const client: DocumentClient = { ...mock, getHomeSummary: async () => customSummary };
    render(
      <ClientProvider client={client}>
        <HomeView />
      </ClientProvider>,
    );

    const overview = await screen.findByRole('region', { name: 'Library overview' });
    const pill = await within(overview).findByRole('button', { name: '1 locked' });
    fireEvent.click(pill);
    expect(screen.getByRole('tab', { name: /Needs Review/ }).getAttribute('aria-selected')).toBe('true');
    expect(await screen.findByRole('button', { name: 'Unlock' })).toBeTruthy();

    // Organize with AI navigates to Inbox when inboxCount === 0
    fireEvent.click(within(overview).getByRole('button', { name: 'Organize with AI →' }));
    expect(useApp.getState().view).toBe('library');
    expect(useApp.getState().scope).toEqual({ kind: 'inbox' });

    // Uncategorized slice click -> Filter Library opens Library
    act(() => useApp.getState().setView('home'));
    const pulse = await screen.findByRole('region', { name: 'Library pulse' });
    fireEvent.click(within(pulse).getByRole('button', { name: /^Uncategorized: 10 documents/ }));
    fireEvent.click(within(pulse).getByRole('button', { name: 'Filter Library →' }));
    expect(useApp.getState().view).toBe('library');
    expect(useApp.getState().scope).toEqual({ kind: 'library' });
  });

  it('handles setQuery("") after searching from Home without reverting to Home', () => {
    useApp.getState().setScope({ kind: 'recent' });
    useApp.getState().setSort('newest');
    useApp.getState().setView('home');

    useApp.getState().setQuery('lease');
    expect(useApp.getState().view).toBe('library');
    expect(useApp.getState().scope).toEqual({ kind: 'library' });
    expect(useApp.getState().sort).toBe('newest');

    useApp.getState().setQuery('');
    expect(useApp.getState().view).toBe('library');
    expect(useApp.getState().scope).toEqual({ kind: 'library' });

    // Switching back to Recent restores remembered 'newest' sort
    useApp.getState().setScope({ kind: 'recent' });
    expect(useApp.getState().sort).toBe('newest');
  });

  it('REGRESSION: canonicalKey & findTaxonomyDuplicates mishandle -e/-es/-en singulars (File/Files, Note/Notes, Garden/Gardens, Plan/Plane)', () => {
    // Singular/plural pairs outside SYNONYMS that end in -e or -en
    expect(canonicalKey('File')).toBe(canonicalKey('Files'));
    expect(canonicalKey('Note')).toBe(canonicalKey('Notes'));
    expect(canonicalKey('Garden')).toBe(canonicalKey('Gardens'));
    // Unrelated words that must NOT collide
    expect(canonicalKey('Plan')).not.toBe(canonicalKey('Plane'));
    expect(canonicalKey('Not')).not.toBe(canonicalKey('Notes'));

    const sidebar = makeSidebar({
      tags: [
        { id: 't_file', name: 'File', documentCount: 2 },
        { id: 't_files', name: 'Files', documentCount: 5 },
        { id: 't_plan', name: 'Plan', documentCount: 3 },
        { id: 't_plane', name: 'Plane', documentCount: 1 },
      ],
    });
    const groups = findTaxonomyDuplicates(sidebar, 'en');
    expect(groups.some((g) => g.target.id === 't_file' && g.sources.some((s) => s.id === 't_files'))).toBe(true);
    expect(groups.some((g) => [g.target.id, ...g.sources.map((s) => s.id)].includes('t_plan'))).toBe(false);
  });

  it('checks sibilant-es & -us/-is follow-up edge cases (case/cases, bus/buses, status, analysis, expense/expenses)', () => {
    expect(canonicalKey('Bus')).toBe(canonicalKey('Buses'));
    expect(canonicalKey('Address')).toBe(canonicalKey('Addresses'));
    expect(canonicalKey('Status')).not.toBe('singular:statu');
    expect(canonicalKey('Analysis')).not.toBe('singular:analysi');
    // Sibilant -ses on -se stems (case/cases, expense/expenses, license/licenses)
    expect(canonicalKey('Case')).toBe(canonicalKey('Cases'));
    expect(canonicalKey('Expense')).toBe(canonicalKey('Expenses'));
    expect(canonicalKey('License')).toBe(canonicalKey('Licenses'));
  });
});
