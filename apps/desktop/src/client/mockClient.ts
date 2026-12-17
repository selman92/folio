import { artWidth, documentArtUrl, type ArtSpec } from '../ui/DocumentArt';
import { LOCAL_PRESET_DEFAULTS, effectiveLocalBaseUrl, isLoopbackUrl, localPresetSlug } from '../settings/aiProviderLabel';
import { emptyFilters, type DocumentClient } from './DocumentClient';
import type {
  BackupStatus,
  Category,
  ChangeReceipt,
  DocumentChange,
  DocumentNote,
  DocumentPage,
  DocumentRecord,
  FieldKey,
  FilterFacets,
  Filters,
  Folder,
  FolioError,
  FolioEvent,
  HomeCategorySlice,
  HomeMonthPoint,
  HomeSummary,
  JobFailure,
  LibraryStatus,
  LocalAiPreset,
  ParsedReceipt,
  Person,
  PersonLink,
  ReceiptProgress,
  Rect,
  SavedView,
  Scope,
  SearchHit,
  Settings,
  SortOrder,
  Suggestion,
  Tag,
  WatchFolderStatus,
} from './generated';
import type { FolioEvent as MailEvent, MailProgress, MailSource, MailStatus, TelegramSource, TelegramStatus } from './generated';
import { isMailServerName, isMicrosoftMail, knownMailServer, mailDomain } from './mailProviders';

/**
 * In-memory library seeded from the mockup (Design studies/Folio-Refined.html). Implements
 * the whole contract so views can be built before the real backend exists.
 */

interface MockDoc {
  rec: DocumentRecord;
  art: number;
  /** Text the vector art prints on page 1. */
  excerpt: string;
  /** Searchable text per page (index 0 = page 1). */
  pages: string[];
  /** Clause rectangles by page number, returned as highlights when the query is on that page. */
  clauses?: Record<number, Rect>;
  /** Any order; `rec.noteCount` is kept equal to its length. */
  notes: DocumentNote[];
}

interface Catalog {
  folders: Folder[];
  categories: Category[];
  tags: Tag[];
  people: Person[];
  savedViews: SavedView[];
}

interface UndoEntry {
  docs: [string, MockDoc | undefined][];
  suggestions: [string, Suggestion | undefined][];
  catalog?: Catalog;
  /** A note action: undo restores the documents' notes and nothing else. */
  notes?: boolean;
}

const DAY = 86_400_000;
const day = (d: number) => Date.UTC(2026, 11, d, 9);
const dayDate = (d: number) => ({ value: `2026-12-${String(d).padStart(2, '0')}`, precision: 'day' as const, source: 'document' as const });
const fail = (cls: FolioError['class'], message: string): FolioError => ({ class: cls, message }) as FolioError;
const clone = <T>(v: T): T => structuredClone(v);
const rid = (prefix: string) => `${prefix}_${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`;
/** The core's note order: `created_at DESC, id DESC`. */
const newestFirst = (notes: DocumentNote[]) => [...notes].sort((a, b) => b.createdAt - a.createdAt || (a.id < b.id ? 1 : -1));
/** Three finder squares on white: looks like a QR code, scans as nothing. */
const MOCK_QR =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 29 29" width="232" height="232"><path fill="#fff" d="M0 0h29v29H0z"/>' +
  '<path fill="#000" fill-rule="evenodd" d="M4 4h7v7H4zM5 5v5h5V5zM6 6h3v3H6zM18 4h7v7h-7zM19 5v5h5V5zM20 6h3v3h-3zM4 18h7v7H4zM5 19v5h5v-5zM6 20h3v3H6z"/></svg>';

// ---------------------------------------------------------------------------
// Seed
// ---------------------------------------------------------------------------

function seedCatalog(): Catalog {
  const named = <T>(rows: [string, string][], extra: (row: [string, string]) => T) => rows.map(extra);
  return {
    folders: named(
      [['f_home', 'Home'], ['f_finance', 'Finance'], ['f_work', 'Work'], ['f_travel', 'Travel']],
      ([id, name]) => ({ id, name, parentId: null, documentCount: 0 }),
    ),
    categories: (
      [
        ['c_contract', 'Contract', '#B84A27'],
        ['c_invoice', 'Invoice', '#3B6CB7'],
        ['c_receipt', 'Receipt', '#C67D24'],
        ['c_statement', 'Statement', '#2D6A4F'],
        ['c_report', 'Report', '#6B5B95'],
        ['c_travel', 'Travel', '#0E7C7B'],
        ['c_policy', 'Policy', '#9B4D6F'],
        ['c_architecture', 'Architecture', '#5E6472'],
      ] as const
    ).map(([id, name, color]) => ({ id, name, color, documentCount: 0 })),
    tags: named(
      [
        ['t_rent', 'Rent'], ['t_signed', 'Signed'], ['t_renovation', 'Renovation'], ['t_paid', 'Paid'],
        ['t_tax2026', 'Tax 2026'], ['t_itinerary', 'Itinerary'], ['t_boarding', 'Boarding'],
        ['t_active', 'Active'], ['t_warranty', 'Warranty'],
      ],
      ([id, name]) => ({ id, name, documentCount: 0 }),
    ),
    people: named(
      [['p_selman', 'Selman Kaya'], ['p_ada', 'Ada Kaya'], ['p_emre', 'Emre Kaya']],
      ([id, name]) => ({ id, name, note: null, aliases: [], documentCount: 0 }),
    ),
    savedViews: [
      { id: 'v_ada_contracts', name: "Ada's contracts", filters: { ...emptyFilters(), personIds: ['p_ada'], categoryIds: ['c_contract'] }, broken: false },
      { id: 'v_tax_2026', name: 'Tax 2026', filters: { ...emptyFilters(), tagIds: ['t_tax2026'] }, broken: false },
    ],
  };
}

interface Seed {
  id: string; art: number; title: string; orig: string; size: number; date: number;
  folder: string | null; category: string | null; star: boolean; inbox: boolean;
  people: [string, string][]; tags: string[]; excerpt: string; pages: string[];
  clauses?: Record<number, Rect>;
  /** Note text and the December day it was written. */
  notes?: [string, number][];
}

const SEED: Seed[] = [
  {
    id: 'd_lease', art: 0, title: 'Apartment lease', orig: 'lease_scan_final_v2.pdf', size: 385_000, date: 9,
    folder: 'f_home', category: 'c_contract', star: true, inbox: false,
    people: [['p_selman', 'Tenant'], ['p_ada', 'Tenant']], tags: ['t_rent', 't_signed'],
    excerpt: 'The security deposit equals one month of rent. The landlord will return it within 14 days of handover.',
    pages: [
      'Residential Lease Agreement for 24 Garden Street · Selman & Ada Kaya. Overview: the security deposit equals one month of rent. Terms & Coverage.',
      'Financial Terms. 3.2 Security Deposit. The security deposit equals one month of rent. The landlord will return it within 14 days of handover after inspection. Signatures: Tenant 1 Selman Kaya, Tenant 2 Ada Kaya.',
    ],
    clauses: { 2: { x: 24 / 400, y: 202 / 552, w: 352 / 400, h: 44 / 552 } },
    notes: [['Landlord verbally agreed to waive late fee for Jan 2027', 10]],
  },
  {
    id: 'd_img4821', art: 1, title: 'IMG_4821', orig: 'IMG_4821.jpg', size: 1_100_000, date: 12,
    folder: null, category: null, star: false, inbox: true, people: [], tags: [],
    excerpt: 'FORMA Istanbul Store 02 · Customer: Ada Kaya · Oak desk 120 cm $620 · Paid in full. Keep for warranty.',
    pages: ['FORMA Istanbul Store 02 · Customer: Ada Kaya · Oak desk 120 cm 620.00 · Delivery 30.00 · Total $650.00 · Paid in full. Keep for warranty.'],
  },
  {
    id: 'd_residence', art: 2, title: 'Residence 04', orig: 'AtelierNord_Res04_Concept.pdf', size: 4_800_000, date: 12,
    folder: 'f_home', category: 'c_architecture', star: true, inbox: false, people: [['p_selman', 'Owner']], tags: ['t_renovation'],
    excerpt: 'Atelier Nord concept study, elevation drawings, and material schedule for private residence.',
    pages: ['Atelier Nord Residence 04. Private residence concept study, elevation drawings and floor plans.', 'Details. Material schedule for private residence.'],
  },
  {
    id: 'd_invoice', art: 3, title: 'Studio invoice', orig: 'INV-2026-0031.pdf', size: 142_000, date: 11,
    folder: 'f_work', category: 'c_invoice', star: false, inbox: false, people: [['p_selman', 'Client']], tags: ['t_paid', 't_tax2026'],
    excerpt: 'Nord Studio · INV-2026/0031 · Design services, licensing, and materials. Total $1,850.00.',
    pages: ['Invoice INV-2026/0031 from Nord Studio billed to Selman Kaya. Design services $1,250.00, Licensing $360.00, Materials $240.00. Total $1,850.00. Paid in full.'],
    notes: [['Paid via EFT ref #99412 on Dec 4', 12], ['Accountant asked to keep original invoice for Q4 VAT return.', 11]],
  },
  {
    id: 'd_report', art: 4, title: 'Annual report', orig: 'Forma_FY2026_Report.pdf', size: 2_600_000, date: 11,
    folder: 'f_finance', category: 'c_report', star: true, inbox: false, people: [['p_selman', 'Owner']], tags: ['t_tax2026'],
    excerpt: 'Forma FY 2026 consolidated annual performance and long-term portfolio outlook.',
    pages: ['Forma FY 2026 annual report. Performance and outlook.', 'Details. Consolidated annual performance and long-term portfolio outlook.'],
  },
  {
    id: 'd_alps', art: 5, title: 'Swiss Alps', orig: 'CH_Alpine_Route_2026.pdf', size: 6_400_000, date: 10,
    folder: 'f_travel', category: 'c_travel', star: true, inbox: false, people: [['p_selman', 'Traveler'], ['p_ada', 'Traveler']], tags: ['t_itinerary'],
    excerpt: '8-day Alpine route through Zürich, Lucerne, and Interlaken with rail passes.',
    pages: ['Swiss Alps travel guide. Zürich · Lucerne · Interlaken. 8 days alpine route.', 'Details. 8-day Alpine route through Zürich, Lucerne, and Interlaken with rail passes.'],
  },
  {
    id: 'd_statement', art: 6, title: 'Account statement', orig: 'SignalBank_2026_12.pdf', size: 194_000, date: 8,
    folder: 'f_finance', category: 'c_statement', star: false, inbox: false, people: [['p_selman', 'Holder']], tags: ['t_tax2026'],
    excerpt: 'Signal Bank December 2026 summary. Closing balance €18,420.00 across 19 transactions.',
    pages: ['Signal Bank account summary 12 / 2026. Closing balance €18,420.00 across 19 transactions. Signal Bank AG · Zurich.'],
  },
  {
    id: 'd_flight', art: 7, title: 'Flight to Zürich', orig: 'LX1805_BoardingPass.pdf', size: 82_000, date: 8,
    folder: 'f_travel', category: 'c_travel', star: false, inbox: false, people: [['p_selman', 'Passenger']], tags: ['t_boarding'],
    excerpt: 'Alpine Air Flight LX 1805 · Istanbul (IST) to Zürich (ZRH) · Gate B07 · Seat 12A.',
    pages: ['Alpine Air boarding pass. Selman Kaya. Flight LX 1805 Istanbul (IST) to Zürich (ZRH). Gate B07. Seat 12A.'],
  },
  {
    id: 'd_insurance', art: 8, title: 'Family health insurance', orig: 'Policy_2026_Family.pdf', size: 241_000, date: 5,
    folder: 'f_home', category: 'c_policy', star: false, inbox: false,
    people: [['p_selman', 'Holder'], ['p_ada', 'Insured'], ['p_emre', 'Dependent']], tags: ['t_active', 't_signed'],
    excerpt: 'Annual comprehensive household coverage including dental and international travel.',
    pages: ['Family health insurance. Annual Household Policy 2026 for Selman, Ada and Emre Kaya.', 'Details. Annual comprehensive household coverage including dental and international travel.'],
    notes: [['Called clinic — reimbursement approved', 7]],
  },
  {
    id: 'd_scan0094', art: 9, title: 'SCAN_0094', orig: 'SCAN_0094.pdf', size: 271_000, date: 3,
    folder: null, category: null, star: false, inbox: true, people: [], tags: [],
    excerpt: 'Signal Bank · Annual Tax Summary FY 2026 · Interest & withholding totals.',
    pages: ['Signal Bank 12 / 2026. Annual tax summary €4,210.40. Withholding breakdown. Interest & withholding totals. Signal Bank AG · Zurich.'],
  },
];

function seedDocs(): Map<string, MockDoc> {
  return new Map(
    SEED.map((s) => {
      const media = s.orig.endsWith('.jpg') ? 'image/jpeg' : 'application/pdf';
      const notes = (s.notes ?? []).map(([body, d], i): DocumentNote => (
        { id: `n_${s.id.slice(2)}_${i + 1}`, documentId: s.id, body, createdAt: day(d), updatedAt: day(d) }
      ));
      const rec: DocumentRecord = {
        id: s.id, revisionId: `r_${s.id.slice(2)}`, title: s.title, originalFilename: s.orig,
        format: s.orig.split('.').pop()!.toUpperCase(), mediaType: media, sizeBytes: s.size, pageCount: s.pages.length,
        date: dayDate(s.date), addedAt: day(s.date), folderId: s.folder, categoryId: s.category, tagIds: s.tags,
        people: s.people.map(([personId, role]) => ({ personId, role })), starred: s.star,
        reviewState: s.inbox ? 'inbox' : 'reviewed', version: 1, flags: [], thumbnailUrl: null, trashedAt: null, hasSourceScan: false,
        noteCount: notes.length,
      };
      return [s.id, { rec, art: s.art, excerpt: s.excerpt, pages: s.pages, clauses: s.clauses, notes }];
    }),
  );
}

function seedSuggestions(): Map<string, Suggestion> {
  const make = (documentId: string, evidence: string, rect: Rect | null, title: string, category: string, folder: string, tags: string[], person: PersonLink, note: string): Suggestion => ({
    id: `s_${documentId.slice(2)}`, documentId, documentVersion: 1, provider: 'rules',
    evidence: [{ page: 1, text: evidence, rect }],
    fields: [
      { key: 'title', change: { op: 'setTitle', title }, preselected: true, note: null, createNames: [] },
      { key: 'category', change: { op: 'setCategory', categoryId: category }, preselected: true, note: null, createNames: [] },
      { key: 'folder', change: { op: 'setFolder', folderId: folder }, preselected: true, note: null, createNames: [] },
      { key: 'tags', change: { op: 'addTags', tagIds: tags }, preselected: true, note: null, createNames: [] },
      { key: 'people', change: { op: 'addPeople', people: [person] }, preselected: false, note, createNames: [] },
    ],
  });
  return new Map([
    ['d_img4821', make('d_img4821', 'FORMA · CUSTOMER / ADA KAYA · Oak desk 120 cm · Paid in full · Keep for warranty',
      { x: 28 / 294, y: 142 / 552, w: 238 / 294, h: 24 / 552 }, 'Oak desk receipt', 'c_receipt', 'f_home',
      ['t_warranty', 't_paid'], { personId: 'p_ada', role: 'Buyer' }, 'Confirm name on receipt before linking')],
    ['d_scan0094', make('d_scan0094', 'Signal Bank · 12 / 2026 · Annual tax summary', null, '2026 Tax summary',
      'c_statement', 'f_finance', ['t_tax2026'], { personId: 'p_selman', role: 'Holder' }, 'Confirm account holder before linking')],
  ]);
}

// ---------------------------------------------------------------------------
// Text helpers
// ---------------------------------------------------------------------------

/** Lowercase and strip accents one UTF-16 unit at a time, so offsets stay valid. */
/** The core's `name_key`: case- and accent-insensitive, runs of spaces as one. */
const nameKey = (s: string) => fold(s.trim().replace(/\s+/g, ' '));

export function fold(s: string): string {
  let out = '';
  for (const ch of s.split('')) {
    const f = ch.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
    out += f.length === 1 ? f : ch;
  }
  return out;
}

function tokens(text: string): string[] {
  return fold(text).split(/[^\p{L}\p{N}]+/u).filter(Boolean);
}

function countOf(hay: string, needle: string): number {
  let n = 0;
  for (let i = hay.indexOf(needle); i !== -1; i = hay.indexOf(needle, i + needle.length)) n++;
  return n;
}

function offsets(text: string, toks: string[]): [number, number][] {
  const hay = fold(text);
  const found: [number, number][] = [];
  for (const t of toks) for (let i = hay.indexOf(t); i !== -1; i = hay.indexOf(t, i + t.length)) found.push([i, i + t.length]);
  found.sort((a, b) => a[0] - b[0]);
  const merged: [number, number][] = [];
  for (const r of found) {
    const last = merged[merged.length - 1];
    if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1]);
    else merged.push([...r]);
  }
  return merged;
}

/** About 160 characters around `at`, cut at word boundaries, with ellipses. */
function excerptAround(text: string, at: number): string {
  let start = at <= 50 ? 0 : text.indexOf(' ', at - 50) + 1;
  let end = Math.min(text.length, start + 160);
  if (end < text.length) end = Math.max(text.lastIndexOf(' ', end), at + 1);
  if (start < 0) start = 0;
  return (start > 0 ? '…' : '') + text.slice(start, end) + (end < text.length ? '…' : '');
}

/** The review field a change belongs to (see `ReviewSuggestionRequest`). */
function fieldOf(c: DocumentChange): FieldKey | null {
  const map: Partial<Record<DocumentChange['op'], FieldKey>> = {
    setTitle: 'title', setDate: 'date', setFolder: 'folder', setCategory: 'category',
    addTags: 'tags', removeTags: 'tags', addPeople: 'people', removePeople: 'people',
  };
  return map[c.op] ?? null;
}

/**
 * The core's settings validation (folio-core `settings::update`). The CLI provider is turned on
 * only through `enableCliProvider`: an update may keep it on unchanged, never switch it on,
 * retarget it or write a new acceptance.
 */
function validSettings(s: Settings, prev: Settings): FolioError | null {
  if (!s.ocrLanguages.length) return fail('invalid', 'choose at least one OCR language');
  if (s.ocrLanguages.some((l) => !/^[a-z0-9_]{3,16}$/.test(l))) return fail('invalid', 'not an OCR language code');
  const lang = s.ai.titleLanguage ?? '';
  if (lang && lang !== 'auto' && !/^[a-z]{2,8}$/.test(lang)) return fail('invalid', `${JSON.stringify(lang)} is not a title language code`);
  const taxLang = s.ai.taxonomyLanguage ?? '';
  if (!taxLang || taxLang === 'auto' || !/^[a-z]{2,8}$/.test(taxLang)) return fail('invalid', `${JSON.stringify(taxLang)} is not an organization language code`);
  const a = s.ai, p = prev.ai;
  if (a.provider === 'cli' && (p.provider !== 'cli' || a.cliPreset !== p.cliPreset || a.cliCommand !== p.cliCommand || a.disclosureAcceptedAt !== p.disclosureAcceptedAt))
    return fail('invalid', 'the CLI provider can only be turned on with your confirmation');
  if (a.provider === 'local') {
    const r = resolveLocalBase(a.localPreset, a.localBaseUrl);
    if ('error' in r) return r.error;
    if (!a.localModel.trim()) return fail('invalid', 'choose a model');
    if (!r.loopback) {
      const old = p.provider === 'local' ? resolveLocalBase(p.localPreset, p.localBaseUrl) : null;
      const confirmed = !!old && !('error' in old) && old.base === r.base
        && p.localPreset === a.localPreset
        && a.disclosureAcceptedAt !== null
        && a.disclosureAcceptedAt === p.disclosureAcceptedAt;
      if (!confirmed) return fail('invalid', 'a network AI server can only be turned on with your confirmation');
    }
  }
  return null;
}

/**
 * folio-core `local::resolve_base_url`: the effective address (the preset default when empty)
 * without trailing slashes, or why it is refused (empty, not http(s), userinfo, malformed).
 */
function resolveLocalBase(preset: LocalAiPreset, raw: string): { base: string; loopback: boolean } | { error: FolioError } {
  const base = effectiveLocalBaseUrl(preset, raw);
  if (!base) return { error: fail('invalid', 'enter the server address') };
  let u: URL;
  try {
    u = new URL(base);
  } catch {
    return { error: fail('invalid', 'the server address is not a valid http(s) URL') };
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return { error: fail('invalid', 'the server address must start with http:// or https://') };
  if (u.username || u.password) return { error: fail('invalid', 'the server address must not hold a user name or password') };
  return { base, loopback: isLoopbackUrl(base) };
}

/** The mock's running Ollama: reachable at its default address with two pulled models. */
const MOCK_OLLAMA_MODELS = ['qwen2.5:7b', 'llama3.2:latest'];
const MOCK_OLLAMA_ADDRESSES = new Set([LOCAL_PRESET_DEFAULTS.ollama, 'http://localhost:11434']);

/** Models a mock local server offers at `base`, or null when nothing answers there. */
function mockLocalModels(preset: LocalAiPreset, base: string): string[] | null {
  return preset === 'ollama' && MOCK_OLLAMA_ADDRESSES.has(base) ? [...MOCK_OLLAMA_MODELS] : null;
}

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------

export function createMockClient(): DocumentClient {
  const docs = seedDocs();
  let cat = seedCatalog();
  const suggestions = seedSuggestions();
  const docReceipts = new Map<string, ParsedReceipt>();
  const undos = new Map<string, UndoEntry>();
  const listeners = new Set<(e: FolioEvent) => void>();
  const idempotent = new Map<string, unknown>();
  let seq = 0;

  const emit = (event: FolioEvent) => queueMicrotask(() => listeners.forEach((l) => l(event)));
  const docsChanged = (ids: string[]) => emit({ type: 'documentsChanged', seq: ++seq, documentIds: ids });
  const catalogChanged = () => emit({ type: 'catalogChanged', seq: ++seq });

  const spec = (m: MockDoc): ArtSpec => ({ art: m.art, title: m.rec.title, excerpt: m.excerpt, marked: m.rec.reviewState === 'inbox' });
  const out = (m: MockDoc): DocumentRecord => ({ ...clone(m.rec), thumbnailUrl: documentArtUrl(spec(m), 1) });
  const get = (id: string) => {
    const m = docs.get(id);
    if (!m) throw fail('notFound', `document ${id}`);
    return m;
  };
  const people = (id: string) => cat.people.find((p) => p.id === id);
  const all = () => [...docs.values()];
  const active = () => all().filter((m) => m.rec.trashedAt === null);

  function folderAndDescendants(id: string): Set<string> {
    const ids = new Set([id]);
    for (let grew = true; grew; ) {
      grew = false;
      for (const f of cat.folders) if (f.parentId && ids.has(f.parentId) && !ids.has(f.id)) ids.add(f.id), (grew = true);
    }
    return ids;
  }

  function inScope(m: MockDoc, scope: Scope): boolean {
    const r = m.rec;
    if (scope.kind === 'trash') return r.trashedAt !== null;
    if (r.trashedAt !== null) return false;
    switch (scope.kind) {
      case 'library': return true;
      case 'inbox': return r.reviewState === 'inbox';
      case 'starred': return r.starred;
      case 'recent': return r.addedAt >= Math.max(...active().map((d) => d.rec.addedAt)) - 3 * DAY;
      case 'folder': return r.folderId !== null && folderAndDescendants(scope.id).has(r.folderId);
      case 'category': return r.categoryId === scope.id;
      case 'person': return r.people.some((p) => p.personId === scope.id);
      case 'savedView': {
        const view = cat.savedViews.find((v) => v.id === scope.id);
        return !!view && !view.broken && matches(r, view.filters);
      }
    }
  }

  function matches(r: DocumentRecord, f: Filters): boolean {
    const anyOrAll = (want: string[], have: string[], all: boolean) =>
      !want.length || (all ? want.every((w) => have.includes(w)) : want.some((w) => have.includes(w)));
    const personIds = r.people.map((p) => p.personId);
    return (
      (!f.folderIds.length || (r.folderId !== null && f.folderIds.some((id) => folderAndDescendants(id).has(r.folderId!)))) &&
      (!f.excludeFolderIds.length || r.folderId === null || !f.excludeFolderIds.some((id) => folderAndDescendants(id).has(r.folderId!))) &&
      (!f.categoryIds.length || (r.categoryId !== null && f.categoryIds.includes(r.categoryId))) &&
      (!f.excludeCategoryIds.length || r.categoryId === null || !f.excludeCategoryIds.includes(r.categoryId)) &&
      anyOrAll(f.tagIds, r.tagIds, f.matchAllTags) &&
      (!f.excludeTagIds.length || !f.excludeTagIds.some((id) => r.tagIds.includes(id))) &&
      anyOrAll(f.personIds, personIds, f.matchAllPeople) &&
      (!f.excludePersonIds.length || !f.excludePersonIds.some((id) => personIds.includes(id))) &&
      (!f.unfiledOnly || r.folderId === null) &&
      (!f.uncategorizedOnly || r.categoryId === null) &&
      (!f.undatedOnly || r.date === null) &&
      (!f.hasNotes || r.noteCount > 0) &&
      (!f.starredOnly || r.starred) &&
      (!f.dateFrom || (!!r.date && r.date.value >= f.dateFrom)) &&
      (!f.dateTo || (!!r.date && r.date.value <= f.dateTo))
    );
  }

  function sorted(list: MockDoc[], sort: SortOrder): MockDoc[] {
    const byId = (a: MockDoc, b: MockDoc) => (a.rec.id < b.rec.id ? -1 : 1);
    const date = (m: MockDoc) => m.rec.date?.value ?? '';
    const cmp: Record<SortOrder, (a: MockDoc, b: MockDoc) => number> = {
      relevance: (a, b) => date(b).localeCompare(date(a)) || b.rec.addedAt - a.rec.addedAt || byId(a, b),
      newest: (a, b) => date(b).localeCompare(date(a)) || b.rec.addedAt - a.rec.addedAt || byId(a, b),
      oldest: (a, b) => date(a).localeCompare(date(b)) || a.rec.addedAt - b.rec.addedAt || byId(a, b),
      recentlyAdded: (a, b) => b.rec.addedAt - a.rec.addedAt || byId(a, b),
      title: (a, b) => a.rec.title.localeCompare(b.rec.title) || byId(a, b),
    };
    return [...list].sort(cmp[sort]);
  }

  function page<T>(items: T[], cursor: string | undefined, limit: number) {
    const start = cursor ? Number(cursor) : 0;
    if (!Number.isInteger(start) || start < 0) throw fail('staleCursor', 'unknown cursor');
    const end = start + Math.max(1, limit);
    return { slice: items.slice(start, end), next: end < items.length ? String(end) : null };
  }

  function haystack(m: MockDoc): string {
    const r = m.rec;
    const names = (ids: (string | null)[], list: { id: string; name: string }[]) =>
      ids.map((id) => list.find((x) => x.id === id)?.name ?? '').join(' ');
    return fold([
      r.title, r.originalFilename,
      names([r.folderId], cat.folders), names([r.categoryId], cat.categories), names(r.tagIds, cat.tags),
      r.people.map((p) => { const x = people(p.personId); return x ? [x.name, ...x.aliases].join(' ') : ''; }).join(' '),
      ...m.pages,
      ...m.notes.map((n) => n.body),
    ].join(' '));
  }

  // Undo bookkeeping: remember prior state of what an action touches.
  function record(docIds: string[], opts: { catalog?: boolean; suggestions?: string[]; notes?: boolean } = {}): string {
    const id = rid('u');
    undos.set(id, {
      docs: docIds.map((d) => [d, clone(docs.get(d))]),
      suggestions: (opts.suggestions ?? []).map((d) => [d, clone(suggestions.get(d))]),
      catalog: opts.catalog ? clone(cat) : undefined,
      notes: opts.notes,
    });
    return id;
  }

  /** The core's `validate_note_body`: trimmed at both ends, at most 16 KB of UTF-8. */
  function noteBody(raw: string): string {
    const body = raw.trim();
    if (!body) throw fail('invalid', 'note cannot be empty');
    if (new TextEncoder().encode(body).length > 16_384) throw fail('invalid', 'note is too long (maximum 16 KB)');
    return body;
  }

  function findNote(noteId: string): { m: MockDoc; note: DocumentNote } {
    for (const m of docs.values()) {
      const note = m.notes.find((n) => n.id === noteId);
      if (note) return { m, note };
    }
    throw fail('notFound', `note ${noteId}`);
  }

  function validate(ch: DocumentChange) {
    const need = (ok: boolean, what: string) => { if (!ok) throw fail('invalid', `unknown ${what}`); };
    switch (ch.op) {
      case 'setTitle': if (!ch.title.trim()) throw fail('invalid', 'title is empty'); break;
      case 'setFolder': need(ch.folderId === null || cat.folders.some((f) => f.id === ch.folderId), 'folder'); break;
      case 'setCategory': need(ch.categoryId === null || cat.categories.some((c) => c.id === ch.categoryId), 'category'); break;
      case 'addTags': ch.tagIds.forEach((t) => need(cat.tags.some((x) => x.id === t), 'tag')); break;
      case 'addPeople': ch.people.forEach((p) => need(!!people(p.personId), 'person')); break;
      default: break;
    }
  }

  function apply(r: DocumentRecord, ch: DocumentChange) {
    const same = (a: PersonLink, b: PersonLink) => a.personId === b.personId && (a.role ?? null) === (b.role ?? null);
    switch (ch.op) {
      case 'setTitle': r.title = ch.title.trim(); break;
      case 'setFolder': r.folderId = ch.folderId; break;
      case 'setCategory': r.categoryId = ch.categoryId; break;
      case 'setDate': r.date = ch.date; break;
      case 'setStarred': r.starred = ch.starred; break;
      case 'setReviewState': r.reviewState = ch.reviewState; break;
      case 'addTags': r.tagIds = [...new Set([...r.tagIds, ...ch.tagIds])]; break;
      case 'removeTags': r.tagIds = r.tagIds.filter((t) => !ch.tagIds.includes(t)); break;
      case 'addPeople': for (const p of ch.people) if (!r.people.some((x) => same(x, p))) r.people.push(clone(p)); break;
      case 'removePeople': r.people = r.people.filter((x) => !ch.people.some((p) => same(x, p))); break;
    }
  }

  function change(ids: string[], changes: DocumentChange[]) {
    changes.forEach(validate);
    for (const id of ids) {
      const r = get(id).rec;
      changes.forEach((c) => apply(r, c));
      r.version++;
    }
  }

  function receipt(documentIds: string[], undoId: string | null, affected = documentIds.length): ChangeReceipt {
    return { documentIds, affected, undoId };
  }

  /** Returns the cached result for a repeated mutation ID. */
  function once<T>(key: string, run: () => T): T {
    if (idempotent.has(key)) return clone(idempotent.get(key) as T);
    const result = run();
    idempotent.set(key, clone(result));
    return result;
  }

  function counts(): Catalog {
    const live = active().map((m) => m.rec);
    const c = clone(cat);
    // A folder counts its subfolders' documents too, as the folder scope lists them.
    c.folders.forEach((f) => {
      const ids = folderAndDescendants(f.id);
      f.documentCount = live.filter((r) => r.folderId !== null && ids.has(r.folderId)).length;
    });
    c.categories.forEach((x) => (x.documentCount = live.filter((r) => r.categoryId === x.id).length));
    c.tags.forEach((x) => (x.documentCount = live.filter((r) => r.tagIds.includes(x.id)).length));
    c.people.forEach((x) => (x.documentCount = live.filter((r) => r.people.some((p) => p.personId === x.id)).length));
    return c;
  }

  // Processing, intake, backup and settings: in-memory stand-ins with the core's rules.
  let paused = false;
  let receiptPicks = 0;
  let libraryDir = 'C:\\Users\\you\\AppData\\Roaming\\app.folio.desktop\\library';
  let failures: JobFailure[] = [];
  let watch: WatchFolderStatus | null = null;
  let backup: BackupStatus = { lastVerifiedAt: null, destination: null, destinationAvailable: false, stale: true };
  let settings: Settings = {
    ai: {
      provider: 'off', cliPreset: 'claude', cliCommand: '', disclosureAcceptedAt: null, excludedCategoryIds: [], excludedFolderIds: [],
      titleLanguage: '', taxonomyLanguage: 'en', taxonomyStrict: false, localPreset: 'ollama', localBaseUrl: '', localModel: '',
    },
    hideThumbnails: false,
    ocrLanguages: ['eng', 'tur'],
  };
  const MOCK_PASSWORD = 'folio';

  /** The core's provider ID for suggestions and receipt parses: `cli:<preset>`, `local:<slug>:<model>` or `rules`. */
  const aiProviderId = (): string => {
    const ai = settings.ai;
    if (ai.provider === 'cli') return `cli:${ai.cliPreset}`;
    if (ai.provider === 'local') return `local:${localPresetSlug(ai.localPreset)}:${ai.localModel}`;
    return 'rules';
  };
  /** With an AI provider on, only its own suggestions count as ready (rules ones wait for it). */
  const fromActiveAi = (s: Suggestion): boolean => {
    if (settings.ai.provider === 'cli') return s.provider.startsWith('cli:');
    if (settings.ai.provider === 'local') return s.provider.startsWith('local:');
    return true;
  };

  const status = (): LibraryStatus => ({
    libraryId: 'lib_mock', libraryDir, documentCount: active().length, pendingJobs: 0, failedJobs: failures.length, lowDiskSpace: false, processingPaused: paused,
  });

  function newDoc(name: string, pageCount: number, folderId: string | null, mediaType = 'application/octet-stream'): string {
    const id = rid('d');
    const rec: DocumentRecord = {
      id, revisionId: `r_${id.slice(2)}`, title: name.replace(/\.[^.]+$/, ''), originalFilename: name,
      format: (name.split('.').pop() ?? 'file').toUpperCase(), mediaType, sizeBytes: 250_000 * pageCount, pageCount,
      date: null, addedAt: Date.now(), folderId, categoryId: null, tagIds: [], people: [], starred: false,
      reviewState: 'inbox', version: 1, flags: [], thumbnailUrl: null, trashedAt: null, hasSourceScan: false, noteCount: 0,
    };
    docs.set(id, { rec, art: -1, excerpt: '', pages: Array.from({ length: pageCount }, () => ''), notes: [] });
    return id;
  }

  const fileName = (path: string) => path.split(/[\\/]/).pop() ?? path;

  function setTrashed(ids: string[], trashed: boolean, key: string): ChangeReceipt {
    return once(key, () => {
      ids.forEach(get);
      const undoId = record(ids);
      for (const id of ids) {
        const r = get(id).rec;
        r.trashedAt = trashed ? Date.now() : null;
        r.version++;
      }
      docsChanged(ids);
      return receipt(ids, undoId);
    });
  }

  /**
   * Catalog create/rename, with the core's name rules (folio-core `catalog`): creating a tag or
   * category that exists returns the existing one; renaming onto another's name is refused with
   * "merge instead"; a folder's name is unique among its siblings.
   */
  function save<T extends { id: string; name: string }>(list: T[], input: { id?: string; name: string; parentId?: string | null }, prefix: string, build: (id: string, prev?: T) => T): T {
    const name = input.name.trim();
    if (!name) throw fail('invalid', 'name is empty');
    const prev = input.id ? list.find((x) => x.id === input.id) : undefined;
    if (input.id && !prev) throw fail('notFound', `${prefix} ${input.id}`);
    const kind = ({ t: 'tag', c: 'category', f: 'folder' } as Record<string, string>)[prefix];
    const same = list.find((x) => x.id !== input.id && nameKey(x.name) === nameKey(name) &&
      (prefix !== 'f' || (x as { parentId?: string | null }).parentId === (input.parentId ?? null)));
    if (kind && same) {
      if (prefix === 'f') throw fail('invalid', `a folder named ${name} already exists there`);
      if (!prev) return clone(same);
      throw fail('invalid', `a ${kind} named ${name} already exists; merge instead`);
    }
    const next = build(input.id ?? rid(prefix), prev);
    if (prev) list[list.indexOf(prev)] = next;
    else list.push(next);
    catalogChanged();
    return clone(next);
  }

  return {
    async listDocuments(req): Promise<DocumentPage> {
      const list = sorted(all().filter((m) => inScope(m, req.scope) && matches(m.rec, req.filters)), req.sort);
      const { slice, next } = page(list, req.cursor, req.limit);
      return { items: slice.map(out), total: list.length, nextCursor: next };
    },

    async getFilterFacets(req): Promise<FilterFacets> {
      const inReqScope = all().filter((m) => inScope(m, req.scope));
      const pool = (f: Filters) => inReqScope.filter((m) => matches(m.rec, f));
      const bump = (map: Map<string, number>, key: string) => map.set(key, (map.get(key) ?? 0) + 1);
      const toList = (map: Map<string, number>) =>
        [...map.entries()]
          .map(([id, count]) => ({ id, count }))
          .sort((a, b) => b.count - a.count || a.id.localeCompare(b.id));

      const fForFolders: Filters = { ...req.filters, folderIds: [], excludeFolderIds: [], unfiledOnly: false };
      let folders: { id: string; count: number }[] = [];
      let unfiledCount = 0;
      if (req.scope.kind !== 'folder') {
        const docs = pool(fForFolders);
        const parentOf = new Map(cat.folders.map((f) => [f.id, f.parentId]));
        const map = new Map<string, number>();
        for (const m of docs) {
          if (!m.rec.folderId) {
            unfiledCount++;
            continue;
          }
          const seen = new Set<string>();
          let cur: string | null = m.rec.folderId;
          while (cur && !seen.has(cur)) {
            seen.add(cur);
            bump(map, cur);
            cur = parentOf.get(cur) ?? null;
          }
        }
        folders = toList(map);
      }

      const fForCategories: Filters = { ...req.filters, categoryIds: [], excludeCategoryIds: [], uncategorizedOnly: false };
      let categories: { id: string; count: number }[] = [];
      let uncategorizedCount = 0;
      if (req.scope.kind !== 'category') {
        const docs = pool(fForCategories);
        const map = new Map<string, number>();
        for (const m of docs) {
          if (!m.rec.categoryId) uncategorizedCount++;
          else bump(map, m.rec.categoryId);
        }
        categories = toList(map);
      }

      let people: { id: string; count: number }[] = [];
      if (req.scope.kind !== 'person') {
        const fForPeople: Filters = {
          ...req.filters,
          personIds: req.filters.matchAllPeople ? req.filters.personIds : [],
          excludePersonIds: [],
        };
        const map = new Map<string, number>();
        for (const m of pool(fForPeople)) {
          for (const pid of new Set(m.rec.people.map((p) => p.personId))) bump(map, pid);
        }
        people = toList(map);
      }

      const fForTags: Filters = {
        ...req.filters,
        tagIds: req.filters.matchAllTags ? req.filters.tagIds : [],
        excludeTagIds: [],
      };
      const tagMap = new Map<string, number>();
      for (const m of pool(fForTags)) {
        for (const tid of new Set(m.rec.tagIds)) bump(tagMap, tid);
      }
      const tags = toList(tagMap);

      const undatedCount = pool({ ...req.filters, dateFrom: null, dateTo: null, undatedOnly: false }).filter((m) => m.rec.date === null).length;
      const hasNotesCount = pool({ ...req.filters, hasNotes: false }).filter((m) => m.rec.noteCount > 0).length;
      const starredCount =
        req.scope.kind === 'starred'
          ? 0
          : pool({ ...req.filters, starredOnly: false }).filter((m) => m.rec.starred).length;

      return { folders, categories, people, tags, unfiledCount, uncategorizedCount, undatedCount, hasNotesCount, starredCount };
    },

    async search(req) {
      const toks = tokens(req.text);
      const hitsFor = (pool: MockDoc[]) => pool.filter((m) => toks.length > 0 && toks.every((t) => haystack(m).includes(t)));
      const scoped = all().filter((m) => inScope(m, req.scope) && matches(m.rec, req.filters));
      const found = hitsFor(scoped);
      const outside = hitsFor(active()).filter((m) => !found.includes(m)).length;

      const scored = found.map((m) => {
        const perPage = m.pages.map((p) => toks.reduce((n, t) => n + countOf(fold(p), t), 0));
        const best = perPage.indexOf(Math.max(...perPage));
        const titleHit = toks.some((t) => fold(m.rec.title).includes(t));
        /** The excerpt around the first match in `text`, with its match offsets. */
        const around = (text: string) => {
          const excerpt = excerptAround(text, Math.min(...toks.map((t) => fold(text).indexOf(t)).filter((i) => i >= 0)));
          return { excerpt, matchOffsets: offsets(excerpt, toks) };
        };
        const onPage = perPage[best] > 0;
        // As the core: a hit with no matching page shows its newest matching note, if it has one.
        const note = onPage ? undefined : newestFirst(m.notes).find((n) => toks.some((t) => fold(n.body).includes(t)));
        const base = { document: out(m), titleMatchOffsets: offsets(m.rec.title, toks) };
        const hit: SearchHit = onPage ? { ...base, page: best + 1, ...around(m.pages[best]), matchedNote: false }
          : note ? { ...base, page: null, ...around(note.body), matchedNote: true }
          : { ...base, page: null, excerpt: excerptAround(m.pages[0] ?? '', 0), matchOffsets: [], matchedNote: false };
        return { m, hit, rank: (titleHit ? 1000 : 0) + perPage.reduce((a, b) => a + b, 0) };
      });
      const order = sorted(scored.map((s) => s.m), req.sort === 'relevance' ? 'newest' : req.sort);
      if (req.sort === 'relevance') scored.sort((a, b) => b.rank - a.rank || order.indexOf(a.m) - order.indexOf(b.m));
      else scored.sort((a, b) => order.indexOf(a.m) - order.indexOf(b.m));

      const { slice, next } = page(scored, req.cursor, req.limit);
      return { requestId: req.requestId, hits: slice.map((s) => s.hit), total: scored.length, pendingPages: 0, matchesOutsideScope: outside, nextCursor: next };
    },

    async getDocument(documentId) {
      return out(get(documentId));
    },

    async getPage(req) {
      const m = all().find((d) => d.rec.revisionId === req.revisionId);
      if (!m) throw fail('notFound', `revision ${req.revisionId}`);
      if (req.page < 1 || req.page > m.pages.length) throw fail('invalid', `page ${req.page} of ${m.pages.length}`);
      const toks = tokens(req.highlight ?? '');
      const onPage = toks.some((t) => fold(m.pages[req.page - 1]).includes(t));
      const clause = m.clauses?.[req.page];
      return {
        revisionId: req.revisionId, page: req.page, imageUrl: documentArtUrl(spec(m), req.page),
        width: artWidth(spec(m)), height: 552, textBoxes: [], highlights: onPage && clause ? [clause] : [],
        text: null, extractedText: m.pages[req.page - 1] || undefined,
      };
    },

    async getSidebar() {
      const c = counts();
      const inboxReadySuggestions = active().filter((m) => {
        if (m.rec.reviewState !== 'inbox') return false;
        const s = suggestions.get(m.rec.id);
        if (!s) return false;
        if (!fromActiveAi(s)) return false;
        return s.fields.some((f) =>
          f.key === 'title' || f.key === 'category' || f.key === 'folder' || f.key === 'tags' || (f.key === 'date' && f.preselected),
        );
      }).length;
      return {
        ...c,
        inboxCount: active().filter((m) => m.rec.reviewState === 'inbox').length,
        inboxReadySuggestions,
        trashCount: all().filter((m) => m.rec.trashedAt !== null).length,
        status: status(),
      };
    },

    async getLibraryStatus() {
      return status();
    },

    async getHomeSummary(): Promise<HomeSummary> {
      const liveDocs = active();
      const live = liveDocs.map((m) => m.rec);
      const documentCount = live.length;
      const totalBytes = live.reduce((sum, r) => sum + r.sizeBytes, 0);
      const inboxCount = live.filter((r) => r.reviewState === 'inbox').length;
      const unfiledCount = live.filter((r) => r.folderId === null).length;
      const starredCount = live.filter((r) => r.starred).length;

      const failedStages = new Set(['extract', 'ocr', 'index']);
      const docFailedIds = new Set(failures.filter((f) => live.some((r) => r.id === f.documentId)).map((f) => f.documentId));
      const docFailedIndexingIds = new Set(
        failures.filter((f) => failedStages.has(f.stage) && live.some((r) => r.id === f.documentId)).map((f) => f.documentId),
      );
      const indexedCount = live.filter((r) => {
        const hasPending = r.flags.includes('indexing');
        const hasFailedIndex = r.flags.includes('poorScan') || r.flags.includes('ocrUnavailable') || docFailedIndexingIds.has(r.id);
        return !hasPending && !hasFailedIndex;
      }).length;

      const needsPassword = live.filter((r) => r.flags.includes('needsPassword')).length;
      const poorScan = live.filter((r) => r.flags.includes('poorScan')).length;
      const ocrUnavailable = live.filter((r) => r.flags.includes('ocrUnavailable')).length;
      const failedJobs = docFailedIds.size;
      const flaggedIds = new Set<string>();
      for (const r of live) {
        if (
          r.flags.some(
            (f) => f === 'needsPassword' || f === 'poorScan' || f === 'ocrUnavailable' || f === 'previewUnavailable' || f === 'originalMissing',
          ) ||
          docFailedIds.has(r.id)
        ) {
          flaggedIds.add(r.id);
        }
      }

      const reviewDocs = liveDocs.filter((m) => flaggedIds.has(m.rec.id) || m.rec.reviewState === 'inbox');
      const needsReviewCount = reviewDocs.length;
      reviewDocs.sort(
        (a, b) =>
          Number(flaggedIds.has(b.rec.id)) - Number(flaggedIds.has(a.rec.id)) ||
          b.rec.addedAt - a.rec.addedAt ||
          (a.rec.id < b.rec.id ? -1 : 1),
      );
      const needsReviewItems = reviewDocs.slice(0, 6).map(out);

      const catBuckets = new Map<string | null, HomeCategorySlice>();
      for (const r of live) {
        const key = r.categoryId ?? null;
        const existing = catBuckets.get(key);
        if (existing) {
          existing.count += 1;
          existing.bytes += r.sizeBytes;
        } else {
          const catObj = key ? cat.categories.find((c) => c.id === key) : undefined;
          catBuckets.set(key, {
            categoryId: key,
            name: catObj?.name ?? 'Uncategorized',
            color: catObj?.color ?? null,
            count: 1,
            bytes: r.sizeBytes,
          });
        }
      }
      const categories = [...catBuckets.values()].sort(
        (a, b) => b.count - a.count || a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }),
      );

      const now = new Date();
      const curYear = now.getUTCFullYear();
      const curMonth = now.getUTCMonth();
      const months: string[] = [];
      for (let delta = -11; delta <= 0; delta++) {
        const d = new Date(Date.UTC(curYear, curMonth + delta, 1));
        months.push(d.toISOString().slice(0, 7));
      }
      const addedCounts = new Map<string, number>();
      const docDateCounts = new Map<string, number>();
      for (const r of live) {
        const addedYm = new Date(r.addedAt).toISOString().slice(0, 7);
        addedCounts.set(addedYm, (addedCounts.get(addedYm) ?? 0) + 1);
        if (r.date) {
          const docYm = r.date.value.slice(0, 7);
          docDateCounts.set(docYm, (docDateCounts.get(docYm) ?? 0) + 1);
        }
      }
      const activity: HomeMonthPoint[] = months.map((month) => ({
        month,
        addedCount: addedCounts.get(month) ?? 0,
        docDateCount: docDateCounts.get(month) ?? 0,
      }));

      return {
        documentCount,
        totalBytes,
        inboxCount,
        unfiledCount,
        starredCount,
        indexedCount,
        pendingJobs: 0,
        addedThisMonth: activity[11].addedCount,
        addedLastMonth: activity[10].addedCount,
        needsReviewCount,
        attention: {
          needsPassword,
          poorScan,
          ocrUnavailable,
          failedJobs,
          totalFlaggedDocs: flaggedIds.size,
        },
        categories,
        activity,
        needsReviewItems,
      };
    },

    async getSuggestion(documentId) {
      get(documentId);
      return clone(suggestions.get(documentId) ?? null);
    },

    async previewImport(req) {
      const candidates = req.paths.map((path) => ({
        path, relativeFolder: null, sizeBytes: 250_000, format: (path.split('.').pop() ?? 'file').toUpperCase(),
      }));
      return { candidates, skipped: [], duplicates: [], requiredBytes: candidates.length * 250_000, availableBytes: 50e9 };
    },

    async updateDocument(req) {
      return once(req.mutationId, () => {
        const m = get(req.documentId);
        if (m.rec.version !== req.expectedVersion) return { status: 'conflict' as const, current: out(m) };
        const undoId = record([req.documentId]);
        change([req.documentId], req.changes);
        docsChanged([req.documentId]);
        return { status: 'updated' as const, document: out(m), undoId };
      });
    },

    async bulkUpdate(req) {
      return once(req.mutationId, () => {
        req.documentIds.forEach(get);
        const undoId = record(req.documentIds);
        change(req.documentIds, req.changes);
        docsChanged(req.documentIds);
        return receipt(req.documentIds, undoId);
      });
    },

    async trashDocuments(req) {
      return setTrashed(req.documentIds, true, req.mutationId);
    },

    async restoreDocuments(req) {
      return setTrashed(req.documentIds, false, req.mutationId);
    },

    async purgeDocuments(req) {
      return once(req.mutationId, () => {
        for (const id of req.documentIds) {
          if (get(id).rec.trashedAt === null) throw fail('invalid', `${id} is not in the trash`);
        }
        req.documentIds.forEach((id) => { docs.delete(id); suggestions.delete(id); });
        docsChanged(req.documentIds);
        return receipt(req.documentIds, null);
      });
    },

    async undo(undoId) {
      const entry = undos.get(undoId);
      if (!entry) throw fail('notFound', `undo ${undoId}`);
      undos.delete(undoId);
      for (const [id, prev] of entry.docs) {
        const now = docs.get(id);
        if (!prev) docs.delete(id);
        else if (entry.notes) {
          // As the core: a note undo leaves the document's fields and `version` alone.
          // ponytail: restores the document's whole note list, so undoing out of order drops
          // later note edits; log per note if the mock ever needs that.
          if (now) {
            now.notes = prev.notes;
            now.rec.noteCount = prev.notes.length;
          }
        } else {
          // Notes are not document fields: undoing a metadata edit keeps the notes of today.
          const notes = now?.notes ?? prev.notes;
          docs.set(id, { ...prev, notes, rec: { ...prev.rec, noteCount: notes.length, version: Math.max(prev.rec.version, now?.rec.version ?? 0) + 1 } });
        }
      }
      for (const [id, prev] of entry.suggestions) {
        if (prev) suggestions.set(id, prev);
        else suggestions.delete(id);
      }
      if (entry.catalog) {
        cat = entry.catalog;
        catalogChanged();
      }
      const ids = entry.docs.map(([id]) => id);
      if (ids.length) docsChanged(ids);
      // ponytail: snapshots restore whole records, so nothing is ever reported as skipped.
      return { receipt: receipt(ids, null), skipped: [] };
    },

    async listNotes(documentId) {
      return clone(newestFirst(get(documentId).notes));
    },

    // Notes change `noteCount` and the search text, never `rec.version` (see the core's `add_note`).
    async addNote(req) {
      return once(req.mutationId, () => {
        const body = noteBody(req.body);
        const m = get(req.documentId);
        const undoId = record([req.documentId], { notes: true });
        const now = Date.now();
        const note: DocumentNote = { id: rid('n'), documentId: req.documentId, body, createdAt: now, updatedAt: now };
        m.notes.unshift(note);
        m.rec.noteCount = m.notes.length;
        docsChanged([req.documentId]);
        return { note: clone(note), undoId };
      });
    },

    async updateNote(req) {
      return once(req.mutationId, () => {
        const body = noteBody(req.body);
        const { m, note } = findNote(req.noteId);
        const undoId = record([m.rec.id], { notes: true });
        // Saving the text a note already has changes nothing, `updatedAt` included.
        if (note.body !== body) {
          note.body = body;
          note.updatedAt = Date.now();
        }
        docsChanged([m.rec.id]);
        return { note: clone(note), undoId };
      });
    },

    async deleteNote(req) {
      return once(req.mutationId, () => {
        const { m, note } = findNote(req.noteId);
        const undoId = record([m.rec.id], { notes: true });
        m.notes.splice(m.notes.indexOf(note), 1);
        m.rec.noteCount = m.notes.length;
        docsChanged([m.rec.id]);
        return receipt([m.rec.id], undoId);
      });
    },

    async reviewSuggestion(req) {
      return once(req.mutationId, () => {
        const s = [...suggestions.values()].find((x) => x.id === req.suggestionId);
        if (!s) throw fail('notFound', `suggestion ${req.suggestionId}`);
        const m = get(s.documentId);
        // Same rule as the core: an edit replaces the suggestion's change for an accepted field.
        const edited = req.edits.map(fieldOf);
        if (edited.some((k) => !k || !req.acceptedKeys.includes(k))) throw fail('invalid', 'an edit must be for an accepted field');
        if (m.rec.version !== req.expectedVersion) return { status: 'conflict' as const, current: out(m) };
        const undoId = record([s.documentId], { suggestions: [s.documentId], catalog: true });
        let createdCatalog = false;
        const changes: DocumentChange[] = [];
        for (const f of s.fields) {
          if (!req.acceptedKeys.includes(f.key) || edited.includes(f.key)) continue;
          const names = f.createNames ?? [];
          if (!names.length) {
            changes.push(f.change);
            continue;
          }
          if (f.key === 'category' && f.change.op === 'setCategory' && !f.change.categoryId) {
            let existing = cat.categories.find((c) => c.name.toLowerCase() === names[0].toLowerCase());
            if (!existing) {
              existing = { id: rid('c'), name: names[0], color: '#B84A27', documentCount: 0 };
              cat.categories.push(existing);
              createdCatalog = true;
            }
            changes.push({ op: 'setCategory', categoryId: existing.id });
          } else if (f.key === 'folder' && f.change.op === 'setFolder' && !f.change.folderId) {
            let parentId: string | null = null;
            for (const seg of names[0].split(' / ').map((s) => s.trim()).filter(Boolean)) {
              let existing = cat.folders.find((x) => x.parentId === parentId && x.name.toLowerCase() === seg.toLowerCase());
              if (!existing) {
                existing = { id: rid('f'), name: seg, parentId, documentCount: 0 };
                cat.folders.push(existing);
                createdCatalog = true;
              }
              parentId = existing.id;
            }
            if (parentId) changes.push({ op: 'setFolder', folderId: parentId });
          } else if (f.key === 'tags' && f.change.op === 'addTags') {
            const ids = [...f.change.tagIds];
            for (const tn of names) {
              let existing = cat.tags.find((t) => t.name.toLowerCase() === tn.toLowerCase());
              if (!existing) {
                existing = { id: rid('t'), name: tn, documentCount: 0 };
                cat.tags.push(existing);
                createdCatalog = true;
              }
              if (!ids.includes(existing.id)) ids.push(existing.id);
            }
            if (ids.length) changes.push({ op: 'addTags', tagIds: ids });
          } else {
            changes.push(f.change);
          }
        }
        changes.push(...req.edits);
        if (req.markReviewed) changes.push({ op: 'setReviewState', reviewState: 'reviewed' });
        if (changes.length) change([s.documentId], changes);
        suggestions.delete(s.documentId);
        if (createdCatalog) catalogChanged();
        docsChanged([s.documentId]);
        return { status: 'updated' as const, document: out(m), undoId };
      });
    },

    async applyInboxSuggestions(req) {
      return once(req.mutationId, () => {
        const only = req.documentIds ? new Set(req.documentIds) : null;
        const targets: { m: MockDoc; s: Suggestion; fields: Suggestion['fields'] }[] = [];
        for (const m of active()) {
          if (m.rec.reviewState !== 'inbox') continue;
          if (only && !only.has(m.rec.id)) continue;
          const s = suggestions.get(m.rec.id);
          if (!s) continue;
          if (!fromActiveAi(s)) continue;
          const fields = s.fields.filter((f) =>
            f.key === 'title' || f.key === 'category' || f.key === 'folder' || f.key === 'tags' || (f.key === 'date' && f.preselected),
          );
          if (fields.length > 0) targets.push({ m, s, fields });
        }
        if (targets.length === 0) return receipt([], null);

        const docIds = targets.map((t) => t.m.rec.id);
        const undoId = record(docIds, { suggestions: docIds, catalog: true });
        let createdCatalog = false;
        for (const { m, fields } of targets) {
          const changes: DocumentChange[] = [];
          for (const f of fields) {
            const names = f.createNames ?? [];
            if (!names.length) {
              changes.push(f.change);
              continue;
            }
            if (f.key === 'category' && f.change.op === 'setCategory' && !f.change.categoryId) {
              let existing = cat.categories.find((c) => c.name.toLowerCase() === names[0].toLowerCase());
              if (!existing) {
                existing = { id: rid('c'), name: names[0], color: '#B84A27', documentCount: 0 };
                cat.categories.push(existing);
                createdCatalog = true;
              }
              changes.push({ op: 'setCategory', categoryId: existing.id });
            } else if (f.key === 'folder' && f.change.op === 'setFolder' && !f.change.folderId) {
              let parentId: string | null = null;
              for (const seg of names[0].split(' / ').map((x) => x.trim()).filter(Boolean)) {
                let existing = cat.folders.find((x) => x.parentId === parentId && x.name.toLowerCase() === seg.toLowerCase());
                if (!existing) {
                  existing = { id: rid('f'), name: seg, parentId, documentCount: 0 };
                  cat.folders.push(existing);
                  createdCatalog = true;
                }
                parentId = existing.id;
              }
              if (parentId) changes.push({ op: 'setFolder', folderId: parentId });
            } else if (f.key === 'tags' && f.change.op === 'addTags') {
              const ids = [...f.change.tagIds];
              for (const tn of names) {
                let existing = cat.tags.find((t) => t.name.toLowerCase() === tn.toLowerCase());
                if (!existing) {
                  existing = { id: rid('t'), name: tn, documentCount: 0 };
                  cat.tags.push(existing);
                  createdCatalog = true;
                }
                if (!ids.includes(existing.id)) ids.push(existing.id);
              }
              if (ids.length) changes.push({ op: 'addTags', tagIds: ids });
            } else {
              changes.push(f.change);
            }
          }
          changes.push({ op: 'setReviewState', reviewState: 'reviewed' });
          change([m.rec.id], changes);
          suggestions.delete(m.rec.id);
        }
        if (createdCatalog) catalogChanged();
        docsChanged(docIds);
        return receipt(docIds, undoId);
      });
    },

    async importBatch(req) {
      return once(req.idempotencyKey, () => {
        const ids = req.paths.map((path) => newDoc(fileName(path), 1, req.targetFolderId ?? null));
        docsChanged(ids);
        const batchId = rid('b');
        // After the receipt, as from the core's queue: the progress row follows this batch by its id.
        setTimeout(() => emit({ type: 'jobProgress', batchId, stage: 'import', done: ids.length, total: ids.length, failed: 0 }));
        // In interactive browser dev mode, simulate realistic per-document stage progression so the
        // Inbox Quick-Drop animation can be previewed without a Rust backend.
        if (!import.meta.env.VITEST) {
          const self = this;
          const aiOn = settings.ai.provider !== 'off';
          ids.forEach((documentId, idx) => {
            const offset = idx * 240;
            setTimeout(() => emit({ type: 'documentStage', documentId, stage: 'import', state: 'done', remainingJobs: 2 }), 20 + offset);
            setTimeout(() => emit({ type: 'documentStage', documentId, stage: 'thumbnail', state: 'started', remainingJobs: 2 }), 140 + offset);
            setTimeout(() => emit({ type: 'documentStage', documentId, stage: 'thumbnail', state: 'done', elapsedMs: 360, remainingJobs: 1 }), 500 + offset);
            setTimeout(() => emit({ type: 'documentStage', documentId, stage: 'extract', state: 'started', remainingJobs: 1 }), 580 + offset);
            setTimeout(() => {
              emit({
                type: 'documentStage',
                documentId,
                stage: 'extract',
                state: 'done',
                detail: '3 pages · OCR',
                elapsedMs: 1240,
                remainingJobs: aiOn ? 1 : 0,
              });
            }, 1820 + offset);
            if (aiOn) {
              setTimeout(() => emit({ type: 'documentStage', documentId, stage: 'suggest', state: 'started', remainingJobs: 1 }), 1900 + offset);
              setTimeout(() => {
                void self.requestSuggestion(documentId).finally(() => {
                  emit({ type: 'documentStage', documentId, stage: 'suggest', state: 'done', elapsedMs: 920, remainingJobs: 0 });
                });
              }, 2820 + offset);
            }
          });
        }
        return { batchId, documentIds: ids, duplicates: [], skipped: [] };
      });
    },

    async unlockDocument(req) {
      const m = get(req.documentId);
      if (req.password !== MOCK_PASSWORD) throw fail('needsPassword', 'that password did not unlock the document');
      m.rec.flags = m.rec.flags.filter((f) => f !== 'needsPassword');
      m.rec.version++;
      docsChanged([m.rec.id]);
      return out(m);
    },

    async importScan(req) {
      return once(req.idempotencyKey, () => {
        if (!req.paths.length) throw fail('invalid', 'pick at least one image');
        const day = new Date().toISOString().slice(0, 10);
        const id = newDoc(`Scan ${day}.pdf`, req.paths.length, req.targetFolderId ?? null, 'application/pdf');
        docsChanged([id]);
        return { batchId: rid('b'), documentIds: [id], duplicates: [], skipped: [] };
      });
    },

    async parseReceipt(req) {
      if (!req.paths.length) throw fail('invalid', 'pick at least one receipt image');
      const isTr = settings.ai.titleLanguage === 'tr';
      const to = req.translateTo || undefined;
      const en = ['Whole Milk 1L', 'Vine Tomatoes', 'Sourdough Bread', 'Olive Oil 1L'];
      const tr = (i: number) => (!to ? undefined : to === 'en' ? en[i] : `[${to}] ${en[i]}`);
      const rawText = 'MİGROS\nKADIKÖY ŞUBESİ\nSÜT 1L 85,00\nDOMATES 54,90\nEKMEK 35,00\nZEYTİNYAĞI 289,00\nTOPLAM 463,90';
      const parser = aiProviderId();
      if (req.requestId) {
        // The core's progress sequence, slowed so the browser preview shows it; instant under test.
        const ms = import.meta.env.MODE === 'test' ? 0 : 350;
        const wait = (n: number) => new Promise((r) => setTimeout(r, n * ms));
        const lines = rawText.split('\n');
        const photos = req.paths.length;
        const base = { requestId: req.requestId, photos, lines: 0, script: null, preview: [], parser: null };
        const progress = (p: Partial<ReceiptProgress>) => emit({ type: 'receiptProgress', ...base, stage: 'reading', photo: 0, ...p });
        for (let photo = 1; photo <= photos; photo++) {
          progress({ photo });
          await wait(1);
          progress({ stage: 'read', photo, lines: lines.length, script: 'latin', preview: lines.slice(0, 4) });
        }
        const local = parser === 'rules';
        progress({ stage: local ? 'local' : 'structuring', lines: lines.length * photos, parser: local ? null : parser });
        await wait(local ? 0.5 : 3.5);
      }
      return {
        title: isTr ? '2026-12-12 Migros Market Fişi' : '2026-12-12 Migros Grocery Receipt',
        merchant: 'MİGROS',
        subtitle: 'KADIKÖY ŞUBESİ',
        date: '2026-12-12',
        time: '16:42',
        receiptNumber: 'FİŞ NO: 0042',
        currency: '₺',
        items: [
          { name: 'Tam Yağlı Süt 1L', quantity: '2 × 42.50', price: '85.00', translation: tr(0) },
          { name: 'Salkım Domates', quantity: '0.85 kg', price: '54.90', translation: tr(1) },
          { name: 'Ekşi Mayalı Ekmek', price: '35.00', translation: tr(2) },
          { name: 'Zeytinyağı 1L', price: '289.00', translation: tr(3) },
        ],
        translatedTo: to,
        subtotal: '463.90',
        tax: '4.64',
        total: '463.90',
        paymentMethod: 'KREDİ KARTI',
        rawText,
        parser,
        sourceLanguage: req.sourceLanguage || 'tr',
      };
    },

    async getDocumentReceipt(documentId) {
      return clone(docReceipts.get(documentId) ?? null);
    },

    async parseDocumentReceipt(documentId) {
      const m = get(documentId);
      const rawText = m.pages.join('\n');
      const parser = aiProviderId();
      const parsed: ParsedReceipt = {
        title: m.rec.title,
        merchant: /migros/i.test(rawText) ? 'MİGROS' : m.rec.title.slice(0, 24),
        subtitle: /edirne|kipa/i.test(rawText) ? '5523-5M HIPER 5M EDİRNE KİPA AVM' : undefined,
        date: m.rec.date?.value ?? '2026-05-16',
        time: '08:29',
        receiptNumber: '876922617',
        currency: /₺|kdv|tl|fatura|migros/i.test(rawText) ? '₺' : '$',
        items: [
          { name: 'Pınar Süt 1L', price: '75.00' },
          { name: 'Sütaş Kaymaksız Yoğurt 600g', price: '59.50' },
          { name: 'Domates Salkım', quantity: '1 Kg', price: '154.50' },
        ],
        subtotal: '289.00',
        tax: '18.42',
        total: '289.00',
        rawText,
        parser,
        sourceLanguage: 'tr',
      };
      docReceipts.set(documentId, parsed);
      return clone(parsed);
    },

    async importReceipt(req) {
      return once(req.idempotencyKey, () => {
        if (!req.sourcePaths.length) throw fail('invalid', 'pick at least one receipt image');
        const id = `d_rcpt_${++seq}`;
        const revisionId = `r_rcpt_${seq}`;
        const title = req.receipt.title.trim() || `${req.receipt.merchant} Receipt`;
        const catId = req.categoryId ?? cat.categories.find((c) => /receipt|fiş|makbuz/i.test(c.name))?.id ?? null;
        const rec: DocumentRecord = {
          id, revisionId, title, format: 'PNG', originalFilename: `${title}.png`, mediaType: 'image/png',
          sizeBytes: Math.round((req.renderedPngBase64.length * 3) / 4), pageCount: 1,
          date: req.receipt.date ? { value: req.receipt.date, precision: 'day', source: 'document' } : null,
          addedAt: Date.now(), folderId: req.targetFolderId ?? null, categoryId: catId, tagIds: [], people: [],
          starred: false, reviewState: 'reviewed', version: 1, flags: [], thumbnailUrl: null, trashedAt: null,
          hasSourceScan: true, noteCount: 0,
        };
        const text = [req.receipt.merchant, ...req.receipt.items.map((i) => `${i.name}${i.translation ? ` / ${i.translation}` : ''} ${i.price}`), `TOTAL ${req.receipt.total}`].join('\n');
        docs.set(id, { rec, art: 1, excerpt: `${req.receipt.merchant} · ${req.receipt.currency}${req.receipt.total}`, pages: [text], clauses: [], notes: [] });
        docsChanged([id]);
        return { batchId: rid('b'), documentIds: [id], duplicates: [], skipped: [] };
      });
    },

    async listPendingReceiptRenders() {
      return [];
    },

    async finalizeReceiptRender(req) {
      const m = docs.get(req.documentId);
      if (!m) return;
      m.rec.hasSourceScan = true;
      m.rec.originalFilename = `${m.rec.title}.png`;
      m.rec.mediaType = 'image/png';
      m.rec.format = 'PNG';
      docsChanged([req.documentId]);
    },

    async stageClipboardImage(req) {
      if (!req.dataBase64.trim()) throw fail('invalid', 'clipboard image is empty');
      if (!req.mediaType.toLowerCase().startsWith('image/')) throw fail('invalid', `unsupported clipboard image type ${req.mediaType}`);
      const ext = req.mediaType.includes('jpeg') || req.mediaType.includes('jpg') ? 'jpg' : req.mediaType.includes('webp') ? 'webp' : 'png';
      const stem = req.filename?.replace(/\.[^.]+$/, '').trim();
      const name = stem && !/^(image|blob|clipboard)$/i.test(stem) ? `${stem}.${ext}` : `Pasted image ${++seq}.${ext}`;
      return `C:\\Temp\\folio-clipboard\\${name}`;
    },

    // No phone ever connects to the mock: a fake link and a placeholder code.
    async startPhoneCapture() {
      return { url: 'https://192.168.1.23:49213/c/3f9a6c0e8b7d4e21a5c9f0b1d2e3a4b5/', qrSvg: MOCK_QR };
    },

    async stopPhoneCapture() {},

    async phoneCaptureStatus() {
      return 0;
    },

    async cancelImport() {
      // Mock imports finish at once: there is never pending work to cancel.
    },

    async setProcessingPaused(p) {
      paused = p;
      emit({ type: 'libraryStatus', ...status() });
    },

    async retryFailed(req) {
      const retry = failures.filter((f) => !req.documentIds || req.documentIds.includes(f.documentId));
      failures = failures.filter((f) => !retry.includes(f));
      if (retry.length) emit({ type: 'libraryStatus', ...status() });
      return retry.length;
    },

    async listFailures() {
      return clone(failures);
    },

    async prioritize() {
      return 0;
    },

    async getWatchFolder() {
      return clone(watch);
    },

    async setWatchFolder(req) {
      if (req.path !== null && !req.path.trim()) throw fail('invalid', 'choose a folder');
      watch = req.path === null ? null : { path: req.path, available: true, imported: 0, lastImportedAt: null, lastScanAt: null, pending: 0 };
      return clone(watch);
    },

    async exportDocuments(req) {
      if (!req.destinationDir.trim()) throw fail('invalid', 'choose a destination folder');
      const ids = req.documentIds ?? active().map((m) => m.rec.id);
      ids.forEach(get);
      return { written: ids.length, skipped: 0, manifestPath: req.includeManifest ? `${req.destinationDir}\\folio-manifest.json` : null };
    },

    async backupNow(req) {
      if (!req.destinationDir.trim()) throw fail('invalid', 'choose a destination folder');
      if (req.passphrase.length < 8) throw fail('invalid', 'use a passphrase of at least 8 characters');
      const live = active();
      const totalBytes = live.reduce((n, m) => n + m.rec.sizeBytes, 0);
      const filesTotal = live.length + 1;
      emit({ type: 'backupProgress', stage: 'preparing', filesDone: 0, filesTotal: 0, bytesDone: 0, bytesTotal: 0 });
      emit({ type: 'backupProgress', stage: 'archiving', filesDone: filesTotal, filesTotal, bytesDone: totalBytes, bytesTotal: totalBytes });
      emit({ type: 'backupProgress', stage: 'verifying', filesDone: filesTotal, filesTotal, bytesDone: totalBytes, bytesTotal: totalBytes });
      emit({ type: 'backupProgress', stage: 'finalizing', filesDone: filesTotal, filesTotal, bytesDone: totalBytes, bytesTotal: totalBytes });
      backup = { lastVerifiedAt: Date.now(), destination: req.destinationDir, destinationAvailable: true, stale: false };
      const stamp = new Date().toISOString().slice(0, 10);
      return {
        path: `${req.destinationDir}\\folio-backup-${stamp}.folio`,
        bytes: totalBytes,
        documents: live.length,
        verified: true,
      };
    },

    async getBackupStatus() {
      const stale = backup.lastVerifiedAt === null || Date.now() - backup.lastVerifiedAt > 7 * DAY;
      return { ...backup, stale };
    },

    async restoreBackup(req) {
      if (!req.archivePath.trim() || !req.targetDir.trim()) throw fail('invalid', 'choose a backup and a target folder');
      if (!req.passphrase) throw fail('invalid', 'enter the backup passphrase');
      return { libraryDir: req.targetDir, documents: active().length, verified: true };
    },

    async getSettings() {
      return clone(settings);
    },

    async updateSettings(next) {
      const s = clone(next);
      // As the core: acceptance belongs to an enabled CLI provider or a confirmed network
      // local server only; validSettings checks it was re-sent unchanged.
      const local = s.ai.provider === 'local' ? resolveLocalBase(s.ai.localPreset, s.ai.localBaseUrl) : null;
      const keepAcceptance = s.ai.provider === 'cli' || (!!local && !('error' in local) && !local.loopback);
      if (!keepAcceptance) s.ai.disclosureAcceptedAt = null;
      const bad = validSettings(s, settings);      if (bad) throw bad;
      if (local && !('error' in local)) {
        s.ai.localModel = s.ai.localModel.trim();
        if (s.ai.localBaseUrl.trim()) s.ai.localBaseUrl = local.base;
      }
      settings = s;
      return clone(settings);
    },


    // The host's native confirmation is not modelled: the mock always accepts.
    async enableCliProvider({ cliPreset, cliCommand }) {
      if (cliPreset === 'custom' && !cliCommand.trim()) throw fail('invalid', 'a custom CLI provider needs a command');
      settings = { ...settings, ai: { ...settings.ai, provider: 'cli', cliPreset, cliCommand, disclosureAcceptedAt: Date.now() } };
      return clone(settings);
    },

    async requestSuggestion(documentId) {
      const m = get(documentId);
      if (m.rec.trashedAt !== null) throw fail('invalid', 'the document is in the trash');
      if (settings.ai.provider === 'off') return;
      const body = m.pages[0] ?? m.excerpt ?? m.rec.originalFilename;
      const lower = body.toLowerCase();
      const pickCat = (...words: string[]) =>
        cat.categories.find((c) => words.some((w) => c.name.toLowerCase().includes(w)))?.id ?? cat.categories[0]?.id ?? null;
      const isReceipt = /receipt|makbuz|fiş|total|paid/.test(lower);
      const isInvoice = /invoice|fatura|due|kdv/.test(lower);
      const isContract = /lease|contract|agreement|tenant|sözleşme/.test(lower);
      const categoryId = isReceipt ? pickCat('receipt', 'makbuz')
        : isInvoice ? pickCat('invoice', 'fatura')
        : isContract ? pickCat('contract', 'sözleşme')
        : pickCat('receipt', 'invoice', 'contract');
      const catName = cat.categories.find((c) => c.id === categoryId)?.name ?? 'Document';
      const firstLine = body.split('\n').map((l) => l.trim()).find(Boolean) ?? m.rec.title;
      const stem = m.rec.originalFilename.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ');
      const title = settings.ai.titleLanguage === 'tr'
        ? (isReceipt ? `${stem} — Alışveriş Fişi` : isInvoice ? `${stem} — Fatura Belgesi` : isContract ? `${stem} — Sözleşme Belgesi` : `${stem} — ${catName} Belgesi`)
        : (isReceipt ? `${stem} — Purchase Receipt` : isInvoice ? `${stem} — Invoice Statement` : isContract ? `${stem} — Signed Agreement` : `${stem} — ${catName} Document`);
      const fields: Suggestion['fields'] = [];
      if (title !== m.rec.title) {
        fields.push({ key: 'title', change: { op: 'setTitle', title }, preselected: true, note: null, createNames: [] });
      }
      if (categoryId && categoryId !== m.rec.categoryId) {
        fields.push({ key: 'category', change: { op: 'setCategory', categoryId }, preselected: true, note: null, createNames: [] });
      } else if (!categoryId && !settings.ai.taxonomyStrict) {
        const proposedCategory = isReceipt ? 'Receipt' : isInvoice ? 'Invoice' : isContract ? 'Contract' : 'Document';
        fields.push({ key: 'category', change: { op: 'setCategory', categoryId: null }, preselected: false, note: 'New category', createNames: [proposedCategory] });
      }
      const folderId = cat.folders[0]?.id ?? null;
      if (folderId && folderId !== m.rec.folderId) {
        fields.push({ key: 'folder', change: { op: 'setFolder', folderId }, preselected: false, note: null, createNames: [] });
      } else if (!folderId && !settings.ai.taxonomyStrict) {
        fields.push({ key: 'folder', change: { op: 'setFolder', folderId: null }, preselected: false, note: 'New folder', createNames: ['Inbox Archive'] });
      }
      const tagName = isReceipt ? 'receipt' : isInvoice ? 'invoice' : 'archive';
      fields.push({ key: 'tags', change: { op: 'addTags', tagIds: [] }, preselected: false, note: 'Creates new tag', createNames: [tagName] });
      if (fields.length > 0) {
        suggestions.set(documentId, {
          id: `s_${++seq}`,
          documentId,
          documentVersion: m.rec.version,
          provider: aiProviderId(),
          evidence: [{ page: 1, text: firstLine.slice(0, 120), rect: null }],
          fields,
        });
        docsChanged([documentId]);
      }
    },

    async previewSuggestionPayload(documentId) {
      const m = get(documentId);
      const ex = settings.ai;
      const candidates = [
        ...cat.folders.filter((f) => !ex.excludedFolderIds.includes(f.id)).map((f) => `folder ${f.id} ${f.name}`),
        ...cat.categories.filter((c) => !ex.excludedCategoryIds.includes(c.id)).map((c) => `category ${c.id} ${c.name}`),
        ...cat.tags.map((t) => `tag ${t.id} ${t.name}`),
        ...cat.people.map((p) => `person ${p.id} ${p.name}`),
      ];
      const lang = ex.titleLanguage || 'auto';
      const taxLang = ex.taxonomyLanguage || 'en';
      const strict = ex.taxonomyStrict ? 'strict' : 'flexible';
      const text = [
        `Title language: ${lang}`,
        `Organization language: ${taxLang}`,
        `Taxonomy strictness: ${strict}`,
        `Filename: ${m.rec.originalFilename}`,
        `Page 1: ${m.pages[0] ?? ''}`,
        'Candidates:',
        ...candidates,
      ].join('\n');
      return { provider: ex.provider === 'local' ? 'local' : 'cli', text, candidateCount: candidates.length };
    },

    async detectCliAgents() {
      return [
        { preset: 'claude' as const, found: true, path: 'C:\\Tools\\claude.exe', version: '2.1.0' },
        { preset: 'codex' as const, found: false, path: null, version: null },
        { preset: 'agy' as const, found: true, path: 'C:\\Users\\Selman\\AppData\\Local\\agy\\bin\\agy.exe', version: '1.5.30' },
        { preset: 'gemini' as const, found: true, path: 'C:\\Tools\\gemini.cmd', version: '0.38.0' },
        { preset: 'opencode' as const, found: false, path: null, version: null },
        { preset: 'copilot' as const, found: false, path: null, version: null },
      ];
    },

    async detectLocalProviders() {
      const presets: LocalAiPreset[] = ['ollama', 'lmStudio', 'llamaCpp', 'jan'];
      return presets.map((preset) => {
        const baseUrl = LOCAL_PRESET_DEFAULTS[preset];
        const models = mockLocalModels(preset, baseUrl);
        return { preset, baseUrl, reachable: models !== null, models: models ?? [], version: models && preset === 'ollama' ? '0.6.5' : null };
      });
    },

    async listLocalModels({ preset, baseUrl }) {
      const r = resolveLocalBase(preset, baseUrl);
      if ('error' in r) throw r.error;
      const models = mockLocalModels(preset, r.base);
      return {
        baseUrl: r.base,
        isLoopback: r.loopback,
        reachable: models !== null,
        models: models ?? [],
        error: models === null ? `could not reach a model server at ${r.base}` : null,
      };
    },

    async testLocalModel({ preset, baseUrl, model }) {
      const r = resolveLocalBase(preset, baseUrl);
      if ('error' in r) throw r.error;
      const name = model.trim();
      if (!name) throw fail('invalid', 'choose a model');
      const models = mockLocalModels(preset, r.base);
      if (models === null) return { ok: false, latencyMs: 0, isLoopback: r.loopback, message: `Could not reach a model server at ${r.base}.` };
      if (!models.includes(name)) return { ok: false, latencyMs: 18, isLoopback: r.loopback, message: `The server does not offer the model "${name}".` };
      return { ok: true, latencyMs: 142, isLoopback: r.loopback, message: 'Connected and received valid JSON.' };
    },

    // The host's confirmation for a network server is the UI's dialog; the mock always accepts.
    async enableLocalProvider({ localPreset, localBaseUrl, localModel }) {
      const r = resolveLocalBase(localPreset, localBaseUrl);
      if ('error' in r) throw r.error;
      const model = localModel.trim();
      if (!model) throw fail('invalid', 'choose a model');
      settings = {
        ...settings,
        ai: {
          ...settings.ai,
          provider: 'local',
          localPreset,
          localBaseUrl: localBaseUrl.trim() ? r.base : '',
          localModel: model,
          disclosureAcceptedAt: r.loopback ? null : Date.now(),
        },
      };
      return clone(settings);
    },

    async pickImportPaths(kind) {
      if (kind === 'folder') return ['C:\\Scans'];
      if (kind === 'images') return ['C:\\Scans\\IMG_0001.jpg', 'C:\\Scans\\IMG_0002.jpg'];
      // A second pick is the rest of the same long receipt.
      if (kind === 'receipt') return [receiptPicks++ ? `C:\\Scans\\migros_receipt_${receiptPicks}.jpg` : 'C:\\Scans\\migros_receipt.jpg'];
      return ['C:\\Scans\\lease_scan_final_v2.pdf', 'C:\\Scans\\INV-2026-0031.pdf'];
    },

    async pickDirectory() {
      return 'D:\\Folio backups';
    },

    async pickFile() {
      return 'D:\\Folio backups\\folio-backup.folio';
    },

    async openOriginal(documentId) {
      get(documentId);
    },

    async openSourceScan(documentId) {
      const m = get(documentId);
      if (!m.rec.hasSourceScan) throw fail('notFound', 'this document has no stored source scan');
    },

    async revealLibraryFolder() {},

    async openLibrary(dir) {
      if (!dir.trim()) throw fail('invalid', 'choose a library folder');
      libraryDir = dir;
      return status();
    },

    onFileDrop() {
      // The browser mock has no native drops; the host delivers them in the desktop app.
      return () => {};
    },

    async saveFolder(input) {
      if (input.parentId && input.id && folderAndDescendants(input.id).has(input.parentId)) throw fail('invalid', 'folder cycle');
      if (input.parentId && !cat.folders.some((f) => f.id === input.parentId)) throw fail('invalid', 'unknown parent folder');
      return save(cat.folders, input, 'f', (id, prev) => ({ id, name: input.name.trim(), parentId: input.parentId ?? null, documentCount: prev?.documentCount ?? 0 }));
    },

    async saveCategory(input) {
      return save(cat.categories, input, 'c', (id, prev) => ({ id, name: input.name.trim(), color: input.color ?? prev?.color ?? null, documentCount: 0 }));
    },

    async saveTag(input) {
      return save(cat.tags, input, 't', (id) => ({ id, name: input.name.trim(), documentCount: 0 }));
    },

    async savePerson(input) {
      return save(cat.people, input, 'p', (id) => ({ id, name: input.name.trim(), note: input.note ?? null, aliases: input.aliases, documentCount: 0 }));
    },

    async saveSavedView(input) {
      return save(cat.savedViews, input, 'v', (id) => ({ id, name: input.name.trim(), filters: clone(input.filters), broken: false }));
    },

    async deleteEntity(req) {
      return once(req.mutationId, () => {
        const { kind, id, replaceWith = null } = req;
        const listOf: { id: string }[] = { folder: cat.folders, category: cat.categories, tag: cat.tags, person: cat.people, savedView: cat.savedViews }[kind];
        if (!listOf.some((x) => x.id === id)) throw fail('notFound', `${kind} ${id}`);
        if (replaceWith && !listOf.some((x) => x.id === replaceWith)) throw fail('invalid', `unknown ${kind} ${replaceWith}`);
        const touches = (r: DocumentRecord) =>
          (kind === 'folder' && r.folderId === id) || (kind === 'category' && r.categoryId === id) ||
          (kind === 'tag' && r.tagIds.includes(id)) || (kind === 'person' && r.people.some((p) => p.personId === id));
        const affected = all().filter((m) => touches(m.rec)).map((m) => m.rec.id);
        if (req.dryRun) return receipt(affected, null);

        const undoId = record(affected, { catalog: true });
        for (const docId of affected) {
          const r = get(docId).rec;
          if (kind === 'folder') r.folderId = replaceWith ?? cat.folders.find((f) => f.id === id)!.parentId;
          if (kind === 'category') r.categoryId = replaceWith;
          if (kind === 'tag') r.tagIds = [...new Set(r.tagIds.map((t) => (t === id ? replaceWith : t)).filter((t): t is string => !!t))];
          if (kind === 'person') {
            const links = r.people.flatMap((p) => (p.personId !== id ? [p] : replaceWith ? [{ ...p, personId: replaceWith }] : []));
            r.people = links.filter((p, i) => links.findIndex((q) => q.personId === p.personId && q.role === p.role) === i);
          }
          r.version++;
        }
        if (kind === 'folder') {
          const parent = cat.folders.find((f) => f.id === id)!.parentId;
          cat.folders.forEach((f) => { if (f.parentId === id) f.parentId = replaceWith ?? parent; });
        }
        const key = ({ folder: 'folderIds', category: 'categoryIds', tag: 'tagIds', person: 'personIds' } as const)[kind as Exclude<typeof kind, 'savedView'>];
        if (key) {
          for (const v of cat.savedViews) {
            if (!v.filters[key].includes(id)) continue;
            if (replaceWith) v.filters[key] = v.filters[key].map((x) => (x === id ? replaceWith : x));
            else v.broken = true; // never broaden a view's results
          }
        }
        if (kind === 'person' && replaceWith) {
          // The survivor keeps the merged person's name and aliases as aliases (deduped by name key).
          const gone = cat.people.find((p) => p.id === id)!;
          const keep = cat.people.find((p) => p.id === replaceWith)!;
          const seen = new Set([keep.name, ...keep.aliases].map(nameKey));
          for (const a of [gone.name, ...gone.aliases]) {
            if (seen.has(nameKey(a))) continue;
            seen.add(nameKey(a));
            keep.aliases = [...keep.aliases, a];
          }
        }
        listOf.splice(listOf.findIndex((x) => x.id === id), 1);
        catalogChanged();
        if (affected.length) docsChanged(affected);
        return receipt(affected, undoId);
      });
    },

    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },

    // Mail intake
    ...mockMail((name) => {
      const id = newDoc(name, 1, null, 'application/pdf');
      docsChanged([id]);
      return id;
    }, emit),
    // Telegram intake
    ...mockTelegram((name, media) => {
      const id = newDoc(name, 1, null, media);
      docsChanged([id]);
      return id;
    }),
  };
}

// ---------------------------------------------------------------------------
// Mail intake: a pretend mailbox. Connecting succeeds at once for a well-formed address with
// any app password (or a Google-shaped client ID); each "Check now" brings one new PDF into the
// Inbox, and the past holds a few PDFs per period for "Import from past mail", one in every
// few emails, taken over a few seconds with progress events like the core's.
// ---------------------------------------------------------------------------

type MailOps = Pick<
  DocumentClient,
  'getMailStatus' | 'connectMail' | 'disconnectMail' | 'setMailOptions' | 'checkMailNow' | 'getMailSource' | 'importPastMail' | 'getMailProgress' | 'stopMailImport'
>;

/** Past mail in the mock: emails per PDF, and the pause per email and for listing them. */
const EMAILS_PER_PDF = 4;
const EMAIL_MS = 60;
const LISTING_MS = 300;

function mockMail(addPdf: (name: string) => string, emit: (e: MailEvent) => void): MailOps {
  let status: MailStatus = {
    state: 'off', address: null, clientId: null, lastCheckAt: null, lastError: null,
    imported: 0, duplicates: 0, failed: 0, options: { includeImages: false, senders: [], label: '' }, method: null, server: null,
  };
  const sources = new Map<string, MailSource>();
  const SENDERS = ['"Northwind Energy" <billing@northwind.example>', '"City Clinic" <no-reply@clinic.example>', '"Harbor Bank" <statements@harbor.example>'];
  const now = () => clone(status);
  // Past mail: PDFs in the pretend mailbox by age (newest first), and how many are imported.
  const pastDays = [2, 5, 9, 16, 24, 41, 60, 77, 130, 200, 290, 340, 500, 800, 1200];
  let pastTaken = 0;
  let progress: MailProgress | null = null;
  let stop = false;
  const tell = (p: MailProgress) => {
    progress = p;
    emit({ type: 'mailProgress', ...p });
  };
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  return {
    async getMailStatus() {
      return now();
    },
    async connectMail(req) {
      if (req.backfillDays > 90) throw fail('invalid', 'import at most the last 90 days');
      if (req.method === 'password') {
        const domain = mailDomain(req.address);
        if (!domain) throw fail('invalid', 'that is not an email address');
        const server = req.server.trim() ? req.server.trim().toLowerCase() : knownMailServer(domain);
        if (!server && isMicrosoftMail(domain)) throw fail('invalid', 'Outlook.com and Hotmail no longer let apps sign in with a password, so Folio cannot connect to this mailbox');
        if (!server) throw fail('invalid', "enter your provider's mail (IMAP) server, such as imap.example.com");
        if (!isMailServerName(server)) throw fail('invalid', 'that is not a mail server name (such as imap.example.com, without a port)');
        if (!req.password.replace(/ /g, '').trim()) throw fail('invalid', 'enter the app password (letters, digits and symbols, spaces are ignored)');
        status = { ...status, state: 'connected', method: 'password', address: req.address.trim(), server, clientId: null, lastCheckAt: Date.now(), lastError: null };
        return now();
      }
      const id = req.clientId.trim();
      if (!/^[A-Za-z0-9._-]{1,200}$/.test(id) || !id.endsWith('.apps.googleusercontent.com')) {
        throw fail('invalid', 'that is not a Google OAuth client ID (it ends in .apps.googleusercontent.com)');
      }
      status = { ...status, state: 'connected', method: 'google', address: 'you@example.com', server: null, clientId: id, lastCheckAt: Date.now(), lastError: null };
      return now();
    },
    async disconnectMail() {
      status = { ...status, state: 'off', method: null, address: null, server: null, clientId: null, lastCheckAt: null, lastError: null };
      return now();
    },
    async setMailOptions(options) {
      const senders: string[] = [];
      for (const raw of options.senders) {
        const s = raw.trim().replace(/^@/, '').toLowerCase();
        if (!s) continue;
        if (!s.includes('.') || s.length > 254 || /[\s<>"(),;:[\]\\]/.test(s)) throw fail('invalid', `“${raw}” is not an address or domain`);
        if (!senders.includes(s)) senders.push(s);
      }
      if (senders.length > 50) throw fail('invalid', 'at most 50 senders');
      const label = options.label.trim();
      if (label.length > 225) throw fail('invalid', 'that label name is too long');
      status = { ...status, options: { includeImages: options.includeImages, senders, label } };
      return now();
    },
    async checkMailNow() {
      if (status.state !== 'connected') return now();
      const n = status.imported;
      const sender = SENDERS[n % SENDERS.length];
      const id = addPdf(`Statement_${2026_12_01 + n}.pdf`);
      sources.set(id, { sender, subject: `Your document ${n + 1}`, receivedAt: Date.now(), messageId: rid('m') });
      status = { ...status, imported: n + 1, lastCheckAt: Date.now() };
      // Shown like the core's: only a check that imports, once going and once done.
      const p: MailProgress = {
        startedAt: Date.now(), past: false, running: true, imported: 1, duplicates: 0, failed: 0, cap: null,
        messages: 1, total: 1, earlier: 0, stopped: null, error: null,
      };
      tell(p);
      tell({ ...p, running: false });
      return now();
    },
    async importPastMail(req) {
      if (!Number.isInteger(req.cap) || req.cap < 1 || req.cap > 5000) throw fail('invalid', 'import between 1 and 5000 documents at a time');
      if (req.days !== null && (req.days < 1 || req.days > 3650)) throw fail('invalid', 'choose a period of 1 day to 10 years, or all mail');
      if (status.state === 'off') throw fail('conflict', 'connect a mailbox first');
      if (status.state !== 'connected') throw fail('conflict', 'reconnect the mailbox first');
      if (progress?.running) throw fail('conflict', 'mail is being imported already');
      const inPeriod = pastDays.filter((d) => req.days === null || d <= req.days).length;
      const earlier = Math.min(pastTaken, inPeriod);
      const p: MailProgress = {
        startedAt: Date.now(), past: true, running: true, imported: 0, duplicates: 0, failed: 0, cap: req.cap,
        messages: 0, total: null, earlier: earlier * EMAILS_PER_PDF, stopped: null, error: null,
      };
      tell({ ...p });
      await sleep(LISTING_MS); // listing the mailbox: no total yet
      p.total = (inPeriod - earlier) * EMAILS_PER_PDF;
      tell({ ...p });
      while (!p.stopped) {
        if (p.messages >= p.total) p.stopped = 'end';
        else if (stop) p.stopped = 'stopped';
        else if (p.imported >= req.cap) p.stopped = 'cap';
        if (p.stopped) break;
        await sleep(EMAIL_MS);
        p.messages++;
        if (p.messages % EMAILS_PER_PDF === 0) {
          const n = pastTaken++;
          const id = addPdf(`Invoice_2026_${String(n + 1).padStart(3, '0')}.pdf`);
          sources.set(id, { sender: SENDERS[n % SENDERS.length], subject: `Invoice ${n + 1}`, receivedAt: Date.now() - pastDays[n] * 86_400_000, messageId: rid('m') });
          p.imported++;
          status = { ...status, imported: status.imported + 1 };
        }
        tell({ ...p });
      }
      stop = false;
      tell({ ...p, running: false });
      const { imported, duplicates, failed, messages, stopped } = p;
      return { imported, duplicates, failed, messages, earlier: p.earlier, stopped: stopped!, status: now() };
    },
    async getMailProgress() {
      return clone(progress);
    },
    async stopMailImport() {
      if (progress?.running && progress.past) stop = true;
    },
    async getMailSource(documentId) {
      return clone(sources.get(documentId) ?? null);
    },
  };
}

// ---------------------------------------------------------------------------
// Telegram intake: pretend bot connection + pairing + Inbox import.
// ---------------------------------------------------------------------------

type TelegramOps = Pick<
  DocumentClient,
  'getTelegramStatus' | 'connectTelegram' | 'disconnectTelegram' | 'setTelegramOptions' | 'checkTelegramNow' | 'getTelegramSource'
>;

function mockTelegram(addDoc: (name: string, media: string) => string): TelegramOps {
  let status: TelegramStatus = {
    state: 'off',
    botUsername: null,
    pairCode: null,
    pairedUser: null,
    lastCheckAt: null,
    lastError: null,
    imported: 0,
    receipts: 0,
    duplicates: 0,
    failed: 0,
    options: { receiptMode: 'auto', replyConfirmations: true, translateReceiptsTo: '' },
  };
  const sources = new Map<string, TelegramSource>();
  const now = () => clone(status);
  return {
    async getTelegramStatus() {
      return now();
    },
    async connectTelegram(req) {
      const token = req.botToken.trim();
      if (!/^\d{6,15}:[A-Za-z0-9_-]{20,128}$/.test(token)) {
        throw fail('invalid', 'that does not look like a Telegram bot token from @BotFather (123456789:ABC…)');
      }
      status = {
        ...status,
        state: 'pairing',
        botUsername: 'my_folio_bot',
        pairCode: 'F7K2-9P4M',
        pairedUser: null,
        lastCheckAt: Date.now(),
        lastError: null,
      };
      return now();
    },
    async disconnectTelegram() {
      status = {
        ...status,
        state: 'off',
        botUsername: null,
        pairCode: null,
        pairedUser: null,
        lastCheckAt: null,
        lastError: null,
      };
      return now();
    },
    async setTelegramOptions(options) {
      const lang = options.translateReceiptsTo.trim().toLowerCase();
      if (lang && !/^[a-z]{2,8}$/.test(lang)) {
        throw fail('invalid', `"${lang}" is not a language code`);
      }
      status = {
        ...status,
        options: {
          receiptMode: options.receiptMode,
          replyConfirmations: options.replyConfirmations,
          translateReceiptsTo: lang,
        },
      };
      return now();
    },
    async checkTelegramNow() {
      if (status.state === 'pairing') {
        status = {
          ...status,
          state: 'connected',
          pairCode: null,
          pairedUser: '@selman',
          lastCheckAt: Date.now(),
          lastError: null,
        };
        return now();
      }
      if (status.state !== 'connected') return now();
      const n = status.imported;
      const isReceipt = n % 2 === 0;
      const id = addDoc(
        isReceipt ? `2026-12-13 Migros Receipt ${n + 1}.jpg` : `Telegram_Document_${n + 1}.pdf`,
        isReceipt ? 'image/jpeg' : 'application/pdf',
      );
      sources.set(id, {
        sender: '@selman',
        caption: isReceipt ? 'Weekly groceries' : '',
        receivedAt: Date.now(),
        isReceipt,
      });
      status = {
        ...status,
        imported: n + 1,
        receipts: status.receipts + (isReceipt ? 1 : 0),
        lastCheckAt: Date.now(),
      };
      return now();
    },
    async getTelegramSource(documentId) {
      return clone(sources.get(documentId) ?? null);
    },
  };
}
