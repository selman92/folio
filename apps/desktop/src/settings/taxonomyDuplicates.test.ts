import { describe, expect, it } from 'vitest';
import type { SidebarSummary } from '../client';
import { canonicalKey, findTaxonomyDuplicates, fold, foldKey, sameTerm } from './taxonomyDuplicates';

function makeSidebar(partial: Partial<SidebarSummary> = {}): SidebarSummary {
  return {
    folders: [],
    categories: [],
    tags: [],
    people: [],
    savedViews: [],
    inboxCount: 0,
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

describe('findTaxonomyDuplicates', () => {
  it('folds Turkish dotted/dotless i and strips diacritics cleanly', () => {
    expect(fold('İSTANBUL IŞIK')).toBe('istanbul işik');
    expect(foldKey('İSTANBUL IŞIK')).toBe('istanbul isik');
    expect(foldKey('  Fişler  ')).toBe('fisler');
    expect(foldKey('Sözleşme')).toBe('sozlesme');
    expect(canonicalKey('FİŞ')).toBe('concept:receipt');
    expect(canonicalKey('Belege')).toBe('concept:receipt');
  });

  it('detects bilingual categories and tags and picks target by taxonomyLanguage', () => {
    const sidebar = makeSidebar({
      categories: [
        { id: 'c_fis', name: 'Fiş', color: null, documentCount: 14 },
        { id: 'c_rcpt', name: 'Receipt', color: null, documentCount: 8 },
        { id: 'c_fat', name: 'Fatura', color: null, documentCount: 5 },
        { id: 'c_inv', name: 'Invoice', color: null, documentCount: 21 },
      ],
      tags: [
        { id: 't_makbuz', name: 'makbuz', documentCount: 3 },
        { id: 't_fis', name: 'Fiş', documentCount: 12 },
        { id: 't_rcpt', name: 'receipt', documentCount: 6 },
        { id: 't_soz', name: 'Sözleşme', documentCount: 4 },
        { id: 't_con', name: 'Contract', documentCount: 9 },
      ],
    });

    const enGroups = findTaxonomyDuplicates(sidebar, 'en');
    const enCatInv = enGroups.find((g) => g.kind === 'category' && g.id === 'category:concept:invoice')!;
    expect(enCatInv.target).toEqual({ id: 'c_inv', name: 'Invoice', documentCount: 21 });
    expect(enCatInv.sources).toEqual([{ id: 'c_fat', name: 'Fatura', documentCount: 5 }]);

    const enCatRcpt = enGroups.find((g) => g.kind === 'category' && g.id === 'category:concept:receipt')!;
    expect(enCatRcpt.target).toEqual({ id: 'c_rcpt', name: 'Receipt', documentCount: 8 });
    expect(enCatRcpt.sources).toEqual([{ id: 'c_fis', name: 'Fiş', documentCount: 14 }]);

    const enTagRcpt = enGroups.find((g) => g.kind === 'tag' && g.id === 'tag:concept:receipt')!;
    expect(enTagRcpt.target.id).toBe('t_rcpt');
    expect(enTagRcpt.sources.map((s) => s.id)).toEqual(['t_fis', 't_makbuz']);

    const trGroups = findTaxonomyDuplicates(sidebar, 'tr');
    const trCatInv = trGroups.find((g) => g.kind === 'category' && g.id === 'category:concept:invoice')!;
    expect(trCatInv.target.id).toBe('c_fat');
    expect(trCatInv.sources.map((s) => s.id)).toEqual(['c_inv']);

    const trTagRcpt = trGroups.find((g) => g.kind === 'tag' && g.id === 'tag:concept:receipt')!;
    // Both 'Fiş' and 'makbuz' match 'tr' and are singular; higher documentCount wins ('Fiş' 12 > 'makbuz' 3).
    expect(trTagRcpt.target.id).toBe('t_fis');
    expect(trTagRcpt.sources.map((s) => s.id)).toEqual(['t_makbuz', 't_rcpt']);
  });

  it('prefers singular form over plural even when plural has higher documentCount', () => {
    const sidebar = makeSidebar({
      categories: [
        { id: 'c_rcpts', name: 'Receipts', color: null, documentCount: 40 },
        { id: 'c_rcpt', name: 'Receipt', color: null, documentCount: 2 },
        { id: 'c_warrs', name: 'Warranties', color: null, documentCount: 15 },
        { id: 'c_warr', name: 'Warranty', color: null, documentCount: 1 },
      ],
      tags: [
        { id: 't_passports', name: 'Passports', documentCount: 9 },
        { id: 't_passport', name: 'Passport', documentCount: 2 },
        { id: 't_faturalar', name: 'Faturalar', documentCount: 18 },
        { id: 't_fatura', name: 'Fatura', documentCount: 3 },
      ],
    });

    const groups = findTaxonomyDuplicates(sidebar, 'en');
    expect(groups.find((g) => g.id === 'category:concept:receipt')?.target.id).toBe('c_rcpt');
    expect(groups.find((g) => g.id === 'category:concept:warranty')?.target.id).toBe('c_warr');
    expect(groups.find((g) => g.id === 'tag:singular:passport')?.target.id).toBe('t_passport');

    const trGroups = findTaxonomyDuplicates(sidebar, 'tr');
    expect(groups.find((g) => g.id === 'tag:concept:invoice')).toBeDefined();
    expect(trGroups.find((g) => g.id === 'tag:concept:invoice')?.target.id).toBe('t_fatura');
  });

  it('handles -e/-en/-es plurals accurately without false collisions on Plan/Plane or Stare/Star', () => {
    expect(canonicalKey('File')).toBe(canonicalKey('Files'));
    expect(canonicalKey('Note')).toBe(canonicalKey('Notes'));
    expect(canonicalKey('Garden')).toBe(canonicalKey('Gardens'));
    expect(canonicalKey('Tax')).toBe(canonicalKey('Taxes'));
    expect(canonicalKey('Box')).toBe(canonicalKey('Boxes'));
    expect(canonicalKey('Bus')).toBe(canonicalKey('Buses'));
    expect(canonicalKey('Address')).toBe(canonicalKey('Addresses'));
    expect(canonicalKey('Case')).toBe(canonicalKey('Cases'));
    expect(canonicalKey('Expense')).toBe(canonicalKey('Expenses'));
    expect(canonicalKey('License')).toBe(canonicalKey('Licenses'));
    expect(sameTerm('Case', 'Cases')).toBe(true);
    expect(sameTerm('Bus', 'Buses')).toBe(true);
    expect(sameTerm('Fiş', 'Receipt')).toBe(true);
    expect(sameTerm('Plan', 'Plane')).toBe(false);
    expect(canonicalKey('Plan')).not.toBe(canonicalKey('Plane'));
    expect(canonicalKey('Star')).not.toBe(canonicalKey('Stare'));
    expect(canonicalKey('Not')).not.toBe(canonicalKey('Notes'));
    expect(canonicalKey('Beleg')).toBe('concept:receipt');
    expect(canonicalKey('Belege')).toBe('concept:receipt');

    const sidebar = makeSidebar({
      tags: [
        { id: 't_files', name: 'Files', documentCount: 10 },
        { id: 't_file', name: 'File', documentCount: 2 },
        { id: 't_notes', name: 'Notes', documentCount: 7 },
        { id: 't_note', name: 'Note', documentCount: 1 },
        { id: 't_plan', name: 'Plan', documentCount: 3 },
        { id: 't_plane', name: 'Plane', documentCount: 4 },
        { id: 't_stare', name: 'Stare', documentCount: 2 },
        { id: 't_star', name: 'Star', documentCount: 2 },
      ],
    });
    const groups = findTaxonomyDuplicates(sidebar, 'en');
    expect(groups).toHaveLength(2);
    expect(groups.find((g) => g.target.id === 't_file')?.sources.map((s) => s.id)).toEqual(['t_files']);
    expect(groups.find((g) => g.target.id === 't_note')?.sources.map((s) => s.id)).toEqual(['t_notes']);
  });

  it('detects sibling & nested folders and sorts folder groups bottom-up (leaves before parents)', () => {
    const sidebar = makeSidebar({
      folders: [
        { id: 'f_home', name: 'Home', parentId: null, documentCount: 5 },
        { id: 'f_work', name: 'Work', parentId: null, documentCount: 5 },
        // Same-parent sibling folders under Home
        { id: 'f_home_tax', name: 'Tax', parentId: 'f_home', documentCount: 4 },
        { id: 'f_home_vergi', name: 'Vergi', parentId: 'f_home', documentCount: 2 },
        // Different parent (Work / Tax) must NOT merge with Home / Tax
        { id: 'f_work_tax', name: 'Tax', parentId: 'f_work', documentCount: 3 },
        // Nested bilingual folder trees: Fişler/Market/Organics vs Receipts/Groceries/Organic
        { id: 'f_fisler', name: 'Fişler', parentId: null, documentCount: 11 },
        { id: 'f_rcpts', name: 'Receipts', parentId: null, documentCount: 24 },
        { id: 'f_market', name: 'Market', parentId: 'f_fisler', documentCount: 7 },
        { id: 'f_groceries', name: 'Groceries', parentId: 'f_rcpts', documentCount: 15 },
        { id: 'f_organics', name: 'Organics', parentId: 'f_market', documentCount: 3 },
        { id: 'f_organic', name: 'Organic', parentId: 'f_groceries', documentCount: 1 },
      ],
    });

    const groups = findTaxonomyDuplicates(sidebar, 'en');
    const folderGroups = groups.filter((g) => g.kind === 'folder');
    expect(folderGroups).toHaveLength(4);

    // Deepest depth first (depth 2 -> depth 1 -> depth 0)
    expect(folderGroups.map((g) => g.depth)).toEqual([2, 1, 1, 0]);
    expect(folderGroups[0].target.id).toBe('f_organic');
    expect(folderGroups[0].sources.map((s) => s.id)).toEqual(['f_organics']);

    // Depth-1 groups include Home/Tax+Home/Vergi and Receipts/Groceries+Fişler/Market
    const depth1Targets = folderGroups.slice(1, 3).map((g) => g.target.id);
    expect(depth1Targets).toContain('f_groceries');
    expect(depth1Targets).toContain('f_home_tax');

    // Depth-0 root group merges Fişler into Receipts last
    expect(folderGroups[3].target.id).toBe('f_rcpts');
    expect(folderGroups[3].sources.map((s) => s.id)).toEqual(['f_fisler']);

    // Work / Tax was left untouched
    expect(folderGroups.flatMap((g) => [g.target.id, ...g.sources.map((s) => s.id)])).not.toContain('f_work_tax');
  });

  it('handles cyclic folder parentIds safely without looping', () => {
    const sidebar = makeSidebar({
      folders: [
        { id: 'f_a', name: 'Fişler', parentId: 'f_b', documentCount: 1 },
        { id: 'f_b', name: 'Receipts', parentId: 'f_a', documentCount: 2 },
      ],
    });
    expect(() => findTaxonomyDuplicates(sidebar, 'en')).not.toThrow();
  });
});
