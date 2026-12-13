import type { Folder, SidebarSummary } from '../client';

export interface TaxonomyDuplicateItem {
  id: string;
  name: string;
  documentCount: number;
}

export interface TaxonomyDuplicateGroup {
  id: string;
  kind: 'category' | 'tag' | 'folder';
  target: TaxonomyDuplicateItem;
  sources: TaxonomyDuplicateItem[];
  depth: number;
}

interface SynonymGroup {
  key: string;
  terms: readonly (readonly [lang: string, term: string])[];
}

/** Shared bilingual synonym groups mirroring `crates/folio-core/src/suggest/rules.rs`. */
const SYNONYMS: readonly SynonymGroup[] = [
  {
    key: 'receipt',
    terms: [
      ['en', 'receipt'], ['en', 'receipts'],
      ['tr', 'fis'], ['tr', 'fisler'], ['tr', 'makbuz'], ['tr', 'makbuzlar'],
      ['de', 'beleg'], ['de', 'belege'], ['de', 'quittung'], ['de', 'quittungen'],
      ['fr', 'recu'], ['fr', 'recus'],
      ['es', 'recibo'], ['es', 'recibos'],
    ],
  },
  {
    key: 'invoice',
    terms: [
      ['en', 'invoice'], ['en', 'invoices'],
      ['tr', 'fatura'], ['tr', 'faturalar'],
      ['de', 'rechnung'], ['de', 'rechnungen'],
      ['fr', 'facture'], ['fr', 'factures'],
      ['es', 'factura'], ['es', 'facturas'],
    ],
  },
  {
    key: 'contract',
    terms: [
      ['en', 'contract'], ['en', 'contracts'], ['en', 'agreement'], ['en', 'agreements'], ['en', 'lease'], ['en', 'leases'],
      ['tr', 'sozlesme'], ['tr', 'sozlesmeler'], ['tr', 'kira sozlesmesi'],
      ['de', 'vertrag'], ['de', 'vertrage'], ['de', 'mietvertrag'],
      ['fr', 'contrat'], ['fr', 'contrats'],
      ['es', 'contrato'], ['es', 'contratos'],
    ],
  },
  {
    key: 'statement',
    terms: [
      ['en', 'statement'], ['en', 'statements'],
      ['tr', 'ekstre'], ['tr', 'ekstreler'], ['tr', 'hesap ozeti'],
      ['de', 'kontoauszug'],
      ['fr', 'releve'],
      ['es', 'extracto'],
    ],
  },
  {
    key: 'policy',
    terms: [
      ['en', 'policy'], ['en', 'policies'], ['en', 'insurance'],
      ['tr', 'police'], ['tr', 'policeler'], ['tr', 'sigorta'],
      ['de', 'versicherung'],
      ['fr', 'assurance'],
      ['es', 'poliza'], ['es', 'seguro'],
    ],
  },
  {
    key: 'travel',
    terms: [
      ['en', 'travel'],
      ['tr', 'seyahat'], ['tr', 'yolculuk'],
      ['de', 'reise'],
      ['fr', 'voyage'],
      ['es', 'viaje'],
    ],
  },
  {
    key: 'report',
    terms: [
      ['en', 'report'], ['en', 'reports'],
      ['tr', 'rapor'], ['tr', 'raporlar'],
      ['de', 'bericht'],
      ['fr', 'rapport'],
      ['es', 'informe'],
    ],
  },
  {
    key: 'tax',
    terms: [
      ['en', 'tax'], ['en', 'taxes'],
      ['tr', 'vergi'], ['tr', 'vergiler'],
      ['de', 'steuer'], ['de', 'steuern'],
      ['fr', 'impot'], ['fr', 'impots'],
      ['es', 'impuesto'], ['es', 'impuestos'],
    ],
  },
  {
    key: 'medical',
    terms: [
      ['en', 'medical'], ['en', 'health'], ['en', 'healthcare'],
      ['tr', 'saglik'], ['tr', 'tip'], ['tr', 'tibbi'],
      ['de', 'medizin'], ['de', 'gesundheit'],
      ['fr', 'sante'],
      ['es', 'salud'],
    ],
  },
  {
    key: 'home',
    terms: [
      ['en', 'home'], ['en', 'house'], ['en', 'household'],
      ['tr', 'ev'], ['tr', 'konut'],
      ['de', 'zuhause'], ['de', 'haus'], ['de', 'haushalt'],
      ['fr', 'maison'],
      ['es', 'hogar'],
    ],
  },
  {
    key: 'work',
    terms: [
      ['en', 'work'], ['en', 'job'], ['en', 'employment'],
      ['tr', 'is'], ['tr', 'meslek'],
      ['de', 'arbeit'], ['de', 'beruf'],
      ['fr', 'travail'],
      ['es', 'trabajo'],
    ],
  },
  {
    key: 'finance',
    terms: [
      ['en', 'finance'], ['en', 'financial'], ['en', 'banking'], ['en', 'bank'],
      ['tr', 'finans'], ['tr', 'mali'], ['tr', 'banka'],
      ['de', 'finanzen'],
      ['fr', 'banque'],
      ['es', 'finanzas'],
    ],
  },
  {
    key: 'legal',
    terms: [
      ['en', 'legal'], ['en', 'law'],
      ['tr', 'hukuk'], ['tr', 'yasal'],
      ['de', 'recht'],
      ['fr', 'juridique'],
    ],
  },
  {
    key: 'education',
    terms: [
      ['en', 'education'], ['en', 'school'],
      ['tr', 'egitim'], ['tr', 'okul'],
      ['de', 'bildung'], ['de', 'schule'],
      ['fr', 'education'],
      ['es', 'educacion'],
    ],
  },
  {
    key: 'warranty',
    terms: [
      ['en', 'warranty'], ['en', 'warranties'], ['en', 'guarantee'],
      ['tr', 'garanti'], ['tr', 'garantiler'],
      ['de', 'garantie'],
      ['fr', 'garantie'],
      ['es', 'garantia'],
    ],
  },
  {
    key: 'paid',
    terms: [
      ['en', 'paid'],
      ['tr', 'odendi'],
      ['de', 'bezahlt'],
      ['fr', 'paye'],
      ['es', 'pagado'],
    ],
  },
  {
    key: 'rent',
    terms: [
      ['en', 'rent'], ['en', 'rental'],
      ['tr', 'kira'],
      ['de', 'miete'],
      ['fr', 'loyer'],
      ['es', 'alquiler'],
    ],
  },
  {
    key: 'groceries',
    terms: [
      ['en', 'groceries'], ['en', 'grocery'], ['en', 'supermarket'],
      ['tr', 'market'], ['tr', 'supermarket'],
      ['de', 'lebensmittel'],
      ['fr', 'epicerie'],
      ['es', 'supermercado'],
    ],
  },
  {
    key: 'utilities',
    terms: [
      ['en', 'utility'], ['en', 'utilities'],
      ['tr', 'abonelik'],
      ['de', 'nebenkosten'],
      ['es', 'servicios'],
    ],
  },
  {
    key: 'architecture',
    terms: [
      ['en', 'architecture'],
      ['tr', 'mimari'],
      ['de', 'architektur'],
    ],
  },
];

/** Lowercase with Turkish dotted/dotless i folded to `i`, matching `suggest::fold`. */
export function fold(s: string): string {
  let out = '';
  for (const c of s) {
    if (c === 'İ' || c === 'I' || c === 'ı') out += 'i';
    else if (c === '\u0307') continue;
    else out += c.toLowerCase();
  }
  return out;
}

/** `fold` with combining marks stripped and whitespace collapsed, matching `rules::fold_key`. */
export function foldKey(s: string): string {
  const folded = fold(s);
  const stripped = folded.normalize('NFD').replace(/\p{M}/gu, '');
  return stripped.trim().split(/\s+/).filter(Boolean).join(' ');
}

const SIBILANT_ES = /(sses|xes|zes|ches|shes)$/;

function singularVariants(folded: string): string[] {
  const out = [folded];
  const pushIf = (s: string) => {
    if (s && !out.includes(s)) out.push(s);
  };
  if ((folded.endsWith('lar') || folded.endsWith('ler')) && folded.length > 4) {
    pushIf(folded.slice(0, -3));
  }
  if (folded.endsWith('ies') && folded.length > 4) {
    pushIf(`${folded.slice(0, -3)}y`);
  }
  if (folded === 'buses') {
    pushIf('bus');
  } else if (SIBILANT_ES.test(folded) && folded.length > 4) {
    pushIf(folded.slice(0, -2));
  }
  if (
    folded.endsWith('s') &&
    !folded.endsWith('ss') &&
    !folded.endsWith('us') &&
    !folded.endsWith('is') &&
    folded.length > 3
  ) {
    pushIf(folded.slice(0, -1));
  }
  return out;
}

function findConcept(label: string): { group: SynonymGroup; lang: string } | null {
  const fk = foldKey(label);
  const vars = singularVariants(fk);
  for (const group of SYNONYMS) {
    for (const [lang, term] of group.terms) {
      if (vars.includes(term)) {
        return { group, lang };
      }
    }
  }
  return null;
}

export function canonicalKey(s: string): string {
  const concept = findConcept(s);
  if (concept) return `concept:${concept.group.key}`;
  const fk = foldKey(s);
  if (!fk) return fold(s);
  const vars = singularVariants(fk);
  const base = vars.reduce((shortest, v) => (v.length < shortest.length ? v : shortest), fk);
  return `singular:${base}`;
}

/** Whether two labels refer to the same concept or singular/plural stem, matching `rules::same_term`. */
export function sameTerm(a: string, b: string): boolean {
  const fa = foldKey(a);
  const fb = foldKey(b);
  if (!fa || !fb) return false;
  if (fa === fb) return true;
  const ca = findConcept(a);
  const cb = findConcept(b);
  if (ca && cb && ca.group.key === cb.group.key) return true;
  const va = singularVariants(fa);
  const vb = singularVariants(fb);
  return va.some((x) => vb.includes(x));
}

function isPluralSegment(segment: string, peerSegments: string[]): boolean {
  const fk = foldKey(segment);
  if (!fk) return false;
  const vars = singularVariants(fk);
  if (peerSegments.some((other) => {
    const ok = foldKey(other);
    return ok !== fk && ok.length < fk.length && vars.includes(ok);
  })) {
    return true;
  }
  if ((fk.endsWith('lar') || fk.endsWith('ler')) && fk.length > 4) return true;
  if (fk.endsWith('ies') && fk.length > 4) return true;
  if (fk.endsWith('s') && !fk.endsWith('ss') && !fk.endsWith('us') && !fk.endsWith('is') && fk.length > 3) return true;
  const concept = findConcept(segment);
  if (concept) {
    if (fk.endsWith('en') && fk.length > 4) {
      const stem = fk.slice(0, -2);
      if (concept.group.terms.some(([, t]) => t === stem)) return true;
    }
    if (fk.endsWith('e') && fk.length > 4) {
      const stem = fk.slice(0, -1);
      if (concept.group.terms.some(([, t]) => t === stem)) return true;
    }
  }
  return false;
}

function segmentLangRank(segment: string, taxonomyLanguage: string): number {
  const concept = findConcept(segment);
  if (!concept) return 1;
  if (concept.lang === taxonomyLanguage) return 0;
  if (concept.lang === 'en') return 1;
  return 2;
}

function compareSegments(
  aSegments: string[],
  aCount: number,
  aId: string,
  bSegments: string[],
  bCount: number,
  bId: string,
  peerSegmentLists: string[][],
  taxonomyLanguage: string,
): number {
  // 1. Prefer item matching taxonomyLanguage (sum of segment language ranks; lower is better).
  const aLang = aSegments.reduce((sum, seg) => sum + segmentLangRank(seg, taxonomyLanguage), 0);
  const bLang = bSegments.reduce((sum, seg) => sum + segmentLangRank(seg, taxonomyLanguage), 0);
  if (aLang !== bLang) return aLang - bLang;

  // 2. Prefer singular form (leaf segment first, then full path plural count).
  const aLeafPeers = peerSegmentLists.map((segs) => segs[segs.length - 1]);
  const bLeafPeers = aLeafPeers;
  const aLeafPlural = isPluralSegment(aSegments[aSegments.length - 1], aLeafPeers) ? 1 : 0;
  const bLeafPlural = isPluralSegment(bSegments[bSegments.length - 1], bLeafPeers) ? 1 : 0;
  if (aLeafPlural !== bLeafPlural) return aLeafPlural - bLeafPlural;

  const aPluralCount = aSegments.reduce((sum, seg, i) => {
    const peers = peerSegmentLists.map((segs) => segs[i]).filter(Boolean);
    return sum + (isPluralSegment(seg, peers) ? 1 : 0);
  }, 0);
  const bPluralCount = bSegments.reduce((sum, seg, i) => {
    const peers = peerSegmentLists.map((segs) => segs[i]).filter(Boolean);
    return sum + (isPluralSegment(seg, peers) ? 1 : 0);
  }, 0);
  if (aPluralCount !== bPluralCount) return aPluralCount - bPluralCount;

  // 3. Prefer highest documentCount.
  if (aCount !== bCount) return bCount - aCount;

  // 4. Deterministic tie-breakers: capitalized first, shorter string, then id.
  const aCap = /^[A-Z\p{Lu}]/u.test(aSegments[aSegments.length - 1]) ? 0 : 1;
  const bCap = /^[A-Z\p{Lu}]/u.test(bSegments[bSegments.length - 1]) ? 0 : 1;
  if (aCap !== bCap) return aCap - bCap;

  const aName = aSegments.join(' / ');
  const bName = bSegments.join(' / ');
  if (aName.length !== bName.length) return aName.length - bName.length;
  return aId.localeCompare(bId);
}

function buildGroup(
  id: string,
  kind: 'category' | 'tag' | 'folder',
  entries: { item: TaxonomyDuplicateItem; segments: string[] }[],
  taxonomyLanguage: string,
  depth: number,
): TaxonomyDuplicateGroup {
  const peerSegments = entries.map((e) => e.segments);
  const sorted = [...entries].sort((a, b) =>
    compareSegments(
      a.segments,
      a.item.documentCount,
      a.item.id,
      b.segments,
      b.item.documentCount,
      b.item.id,
      peerSegments,
      taxonomyLanguage,
    ),
  );
  return {
    id,
    kind,
    target: sorted[0].item,
    sources: sorted.slice(1).map((e) => e.item),
    depth,
  };
}

function groupFlatEntities(
  kind: 'category' | 'tag',
  items: readonly { id: string; name: string; documentCount: number }[],
  taxonomyLanguage: string,
): TaxonomyDuplicateGroup[] {
  type Entry = { item: TaxonomyDuplicateItem; segments: string[] };
  const buckets: Entry[][] = [];

  for (const item of items) {
    if (!foldKey(item.name)) continue;
    const entry: Entry = {
      item: { id: item.id, name: item.name, documentCount: item.documentCount },
      segments: [item.name],
    };
    const matchingIndices: number[] = [];
    for (let i = 0; i < buckets.length; i++) {
      if (buckets[i].some((m) => sameTerm(m.item.name, item.name))) {
        matchingIndices.push(i);
      }
    }
    if (matchingIndices.length === 0) {
      buckets.push([entry]);
    } else {
      const targetBucket = buckets[matchingIndices[0]];
      targetBucket.push(entry);
      for (let k = matchingIndices.length - 1; k >= 1; k--) {
        const idx = matchingIndices[k];
        targetBucket.push(...buckets[idx]);
        buckets.splice(idx, 1);
      }
    }
  }

  const out: TaxonomyDuplicateGroup[] = [];
  for (const list of buckets) {
    if (list.length < 2) continue;
    const group = buildGroup(`${kind}:pending`, kind, list, taxonomyLanguage, 0);
    group.id = `${kind}:${canonicalKey(group.target.name)}`;
    out.push(group);
  }
  return out.sort((a, b) => a.target.name.localeCompare(b.target.name));
}

function folderChain(folder: Folder, byId: Map<string, Folder>): Folder[] {
  const chain: Folder[] = [];
  const seen = new Set<string>();
  let cur: Folder | undefined = folder;
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id);
    chain.unshift(cur);
    cur = cur.parentId ? byId.get(cur.parentId) : undefined;
  }
  return chain;
}

function sameFolderPath(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((seg, i) => sameTerm(seg, b[i]));
}

function groupFolders(
  folders: readonly Folder[],
  taxonomyLanguage: string,
): TaxonomyDuplicateGroup[] {
  const byId = new Map(folders.map((f) => [f.id, f]));
  type FolderEntry = { item: TaxonomyDuplicateItem; segments: string[]; depth: number };
  const buckets: FolderEntry[][] = [];

  for (const f of folders) {
    const chain = folderChain(f, byId);
    const segments = chain.map((c) => c.name);
    if (segments.some((seg) => !foldKey(seg))) continue;
    const displayPath = segments.join(' / ');
    const entry: FolderEntry = {
      item: { id: f.id, name: displayPath, documentCount: f.documentCount },
      segments,
      depth: chain.length - 1,
    };
    const matchingIndices: number[] = [];
    for (let i = 0; i < buckets.length; i++) {
      if (buckets[i].some((m) => sameFolderPath(m.segments, segments))) {
        matchingIndices.push(i);
      }
    }
    if (matchingIndices.length === 0) {
      buckets.push([entry]);
    } else {
      const targetBucket = buckets[matchingIndices[0]];
      targetBucket.push(entry);
      for (let k = matchingIndices.length - 1; k >= 1; k--) {
        const idx = matchingIndices[k];
        targetBucket.push(...buckets[idx]);
        buckets.splice(idx, 1);
      }
    }
  }

  const out: TaxonomyDuplicateGroup[] = [];
  for (const list of buckets) {
    if (list.length < 2) continue;
    const depth = list[0].depth;
    const group = buildGroup('folder:pending', 'folder', list, taxonomyLanguage, depth);
    const targetEntry = list.find((e) => e.item.id === group.target.id)!;
    group.id = `folder:${JSON.stringify(targetEntry.segments.map((s) => canonicalKey(s)))}`;
    out.push(group);
  }
  // Bottom-up order: deepest folder depth first (leaves before parents) to avoid folder_sibling_name collisions.
  return out.sort((a, b) => b.depth - a.depth || a.target.name.localeCompare(b.target.name));
}

/**
 * Finds bilingual, diacritic/case-folded, and singular/plural duplicate categories, tags,
 * and folders using a purely local check matching `folio-core::suggest::rules`.
 */
export function findTaxonomyDuplicates(
  sidebar: SidebarSummary,
  taxonomyLanguage: string,
): TaxonomyDuplicateGroup[] {
  const categories = groupFlatEntities('category', sidebar.categories, taxonomyLanguage);
  const tags = groupFlatEntities('tag', sidebar.tags, taxonomyLanguage);
  const folders = groupFolders(sidebar.folders, taxonomyLanguage);
  return [...categories, ...tags, ...folders];
}
