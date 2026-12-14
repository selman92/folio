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

export type SupportedTranslationLang = 'en' | 'tr' | 'de' | 'fr' | 'es';

export interface CatalogTranslationStep {
  id: string;
  kind: 'category' | 'tag' | 'folder';
  action: 'rename' | 'merge';
  source: {
    id: string;
    name: string;
    displayPath: string;
    documentCount: number;
    parentId: string | null;
    color: string | null;
  };
  targetName: string;
  targetDisplay?: string;
  targetId?: string;
  targetDocumentCount?: number;
  depth: number;
}

interface DisplayForm {
  singular: string;
  plural?: string;
}

interface SynonymGroup {
  key: string;
  display: Record<SupportedTranslationLang, DisplayForm>;
  terms: readonly (readonly [lang: SupportedTranslationLang, term: string, plural?: true])[];
}

const SUPPORTED_LANGS: readonly SupportedTranslationLang[] = ['en', 'tr', 'de', 'fr', 'es'];

/** Shared bilingual synonym groups mirroring `crates/folio-core/src/suggest/rules.rs`, with canonical display forms. */
const SYNONYMS: readonly SynonymGroup[] = [
  {
    key: 'receipt',
    display: {
      en: { singular: 'Receipt', plural: 'Receipts' },
      tr: { singular: 'Fiş', plural: 'Fişler' },
      de: { singular: 'Beleg', plural: 'Belege' },
      fr: { singular: 'Reçu', plural: 'Reçus' },
      es: { singular: 'Recibo', plural: 'Recibos' },
    },
    terms: [
      ['en', 'receipt'], ['en', 'receipts', true],
      ['tr', 'fis'], ['tr', 'fisler', true], ['tr', 'makbuz'], ['tr', 'makbuzlar', true],
      ['de', 'beleg'], ['de', 'belege', true], ['de', 'quittung'], ['de', 'quittungen', true],
      ['fr', 'recu'], ['fr', 'recus', true],
      ['es', 'recibo'], ['es', 'recibos', true],
    ],
  },
  {
    key: 'invoice',
    display: {
      en: { singular: 'Invoice', plural: 'Invoices' },
      tr: { singular: 'Fatura', plural: 'Faturalar' },
      de: { singular: 'Rechnung', plural: 'Rechnungen' },
      fr: { singular: 'Facture', plural: 'Factures' },
      es: { singular: 'Factura', plural: 'Facturas' },
    },
    terms: [
      ['en', 'invoice'], ['en', 'invoices', true],
      ['tr', 'fatura'], ['tr', 'faturalar', true],
      ['de', 'rechnung'], ['de', 'rechnungen', true],
      ['fr', 'facture'], ['fr', 'factures', true],
      ['es', 'factura'], ['es', 'facturas', true],
    ],
  },
  {
    key: 'contract',
    display: {
      en: { singular: 'Contract', plural: 'Contracts' },
      tr: { singular: 'Sözleşme', plural: 'Sözleşmeler' },
      de: { singular: 'Vertrag', plural: 'Verträge' },
      fr: { singular: 'Contrat', plural: 'Contrats' },
      es: { singular: 'Contrato', plural: 'Contratos' },
    },
    terms: [
      ['en', 'contract'], ['en', 'contracts', true], ['en', 'agreement'], ['en', 'agreements', true], ['en', 'lease'], ['en', 'leases', true],
      ['tr', 'sozlesme'], ['tr', 'sozlesmeler', true], ['tr', 'kira sozlesmesi'],
      ['de', 'vertrag'], ['de', 'vertrage', true], ['de', 'mietvertrag'],
      ['fr', 'contrat'], ['fr', 'contrats', true],
      ['es', 'contrato'], ['es', 'contratos', true],
    ],
  },
  {
    key: 'statement',
    display: {
      en: { singular: 'Statement', plural: 'Statements' },
      tr: { singular: 'Ekstre', plural: 'Ekstreler' },
      de: { singular: 'Kontoauszug', plural: 'Kontoauszüge' },
      fr: { singular: 'Relevé', plural: 'Relevés' },
      es: { singular: 'Extracto', plural: 'Extractos' },
    },
    terms: [
      ['en', 'statement'], ['en', 'statements', true],
      ['tr', 'ekstre'], ['tr', 'ekstreler', true], ['tr', 'hesap ozeti'],
      ['de', 'kontoauszug'],
      ['fr', 'releve'],
      ['es', 'extracto'],
    ],
  },
  {
    key: 'policy',
    display: {
      en: { singular: 'Policy', plural: 'Policies' },
      tr: { singular: 'Poliçe', plural: 'Poliçeler' },
      de: { singular: 'Versicherung', plural: 'Versicherungen' },
      fr: { singular: 'Assurance', plural: 'Assurances' },
      es: { singular: 'Póliza', plural: 'Pólizas' },
    },
    terms: [
      ['en', 'policy'], ['en', 'policies', true], ['en', 'insurance'],
      ['tr', 'police'], ['tr', 'policeler', true], ['tr', 'sigorta'],
      ['de', 'versicherung'],
      ['fr', 'assurance'],
      ['es', 'poliza'], ['es', 'seguro'],
    ],
  },
  {
    key: 'travel',
    display: {
      en: { singular: 'Travel' },
      tr: { singular: 'Seyahat' },
      de: { singular: 'Reise' },
      fr: { singular: 'Voyage' },
      es: { singular: 'Viaje' },
    },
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
    display: {
      en: { singular: 'Report', plural: 'Reports' },
      tr: { singular: 'Rapor', plural: 'Raporlar' },
      de: { singular: 'Bericht', plural: 'Berichte' },
      fr: { singular: 'Rapport', plural: 'Rapports' },
      es: { singular: 'Informe', plural: 'Informes' },
    },
    terms: [
      ['en', 'report'], ['en', 'reports', true],
      ['tr', 'rapor'], ['tr', 'raporlar', true],
      ['de', 'bericht'],
      ['fr', 'rapport'],
      ['es', 'informe'],
    ],
  },
  {
    key: 'tax',
    display: {
      en: { singular: 'Tax', plural: 'Taxes' },
      tr: { singular: 'Vergi', plural: 'Vergiler' },
      de: { singular: 'Steuer', plural: 'Steuern' },
      fr: { singular: 'Impôt', plural: 'Impôts' },
      es: { singular: 'Impuesto', plural: 'Impuestos' },
    },
    terms: [
      ['en', 'tax'], ['en', 'taxes', true],
      ['tr', 'vergi'], ['tr', 'vergiler', true],
      ['de', 'steuer'], ['de', 'steuern', true],
      ['fr', 'impot'], ['fr', 'impots', true],
      ['es', 'impuesto'], ['es', 'impuestos', true],
    ],
  },
  {
    key: 'medical',
    display: {
      en: { singular: 'Medical' },
      tr: { singular: 'Sağlık' },
      de: { singular: 'Medizin' },
      fr: { singular: 'Santé' },
      es: { singular: 'Salud' },
    },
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
    display: {
      en: { singular: 'Home' },
      tr: { singular: 'Ev' },
      de: { singular: 'Zuhause' },
      fr: { singular: 'Maison' },
      es: { singular: 'Hogar' },
    },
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
    display: {
      en: { singular: 'Work' },
      tr: { singular: 'İş' },
      de: { singular: 'Arbeit' },
      fr: { singular: 'Travail' },
      es: { singular: 'Trabajo' },
    },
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
    display: {
      en: { singular: 'Finance' },
      tr: { singular: 'Finans' },
      de: { singular: 'Finanzen' },
      fr: { singular: 'Finances' },
      es: { singular: 'Finanzas' },
    },
    terms: [
      ['en', 'finance'], ['en', 'financial'], ['en', 'banking'], ['en', 'bank'],
      ['tr', 'finans'], ['tr', 'mali'], ['tr', 'banka'],
      ['de', 'finanzen'],
      ['fr', 'banque'], ['fr', 'finances'],
      ['es', 'finanzas'], ['es', 'banco'],
    ],
  },
  {
    key: 'legal',
    display: {
      en: { singular: 'Legal' },
      tr: { singular: 'Hukuk' },
      de: { singular: 'Recht' },
      fr: { singular: 'Juridique' },
      es: { singular: 'Legal' },
    },
    terms: [
      ['en', 'legal'], ['en', 'law'],
      ['tr', 'hukuk'], ['tr', 'yasal'],
      ['de', 'recht'],
      ['fr', 'juridique'],
      ['es', 'legal'],
    ],
  },
  {
    key: 'education',
    display: {
      en: { singular: 'Education' },
      tr: { singular: 'Eğitim' },
      de: { singular: 'Bildung' },
      fr: { singular: 'Éducation' },
      es: { singular: 'Educación' },
    },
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
    display: {
      en: { singular: 'Warranty', plural: 'Warranties' },
      tr: { singular: 'Garanti', plural: 'Garantiler' },
      de: { singular: 'Garantie', plural: 'Garantien' },
      fr: { singular: 'Garantie', plural: 'Garanties' },
      es: { singular: 'Garantía', plural: 'Garantías' },
    },
    terms: [
      ['en', 'warranty'], ['en', 'warranties', true], ['en', 'guarantee'],
      ['tr', 'garanti'], ['tr', 'garantiler', true],
      ['de', 'garantie'], ['de', 'garantien', true],
      ['fr', 'garantie'], ['fr', 'garanties', true],
      ['es', 'garantia'], ['es', 'garantias', true],
    ],
  },
  {
    key: 'paid',
    display: {
      en: { singular: 'Paid' },
      tr: { singular: 'Ödendi' },
      de: { singular: 'Bezahlt' },
      fr: { singular: 'Payé' },
      es: { singular: 'Pagado' },
    },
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
    display: {
      en: { singular: 'Rent' },
      tr: { singular: 'Kira' },
      de: { singular: 'Miete' },
      fr: { singular: 'Loyer' },
      es: { singular: 'Alquiler' },
    },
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
    display: {
      en: { singular: 'Groceries' },
      tr: { singular: 'Market' },
      de: { singular: 'Lebensmittel' },
      fr: { singular: 'Courses' },
      es: { singular: 'Supermercado' },
    },
    terms: [
      ['en', 'groceries'], ['en', 'grocery'], ['en', 'supermarket'],
      ['tr', 'market'], ['tr', 'supermarket'],
      ['de', 'lebensmittel'],
      ['fr', 'epicerie'], ['fr', 'courses'],
      ['es', 'supermercado'],
    ],
  },
  {
    key: 'utilities',
    display: {
      en: { singular: 'Utilities' },
      tr: { singular: 'Abonelikler' },
      de: { singular: 'Nebenkosten' },
      fr: { singular: 'Services' },
      es: { singular: 'Servicios' },
    },
    terms: [
      ['en', 'utility'], ['en', 'utilities', true],
      ['tr', 'abonelik'], ['tr', 'abonelikler', true],
      ['de', 'nebenkosten'],
      ['fr', 'services'],
      ['es', 'servicios'],
    ],
  },
  {
    key: 'architecture',
    display: {
      en: { singular: 'Architecture' },
      tr: { singular: 'Mimari' },
      de: { singular: 'Architektur' },
      fr: { singular: 'Architecture' },
      es: { singular: 'Arquitectura' },
    },
    terms: [
      ['en', 'architecture'],
      ['tr', 'mimari'],
      ['de', 'architektur'],
      ['fr', 'architecture'],
      ['es', 'arquitectura'],
    ],
  },
  {
    key: 'personal',
    display: {
      en: { singular: 'Personal' },
      tr: { singular: 'Kişisel' },
      de: { singular: 'Persönlich' },
      fr: { singular: 'Personnel' },
      es: { singular: 'Personal' },
    },
    terms: [
      ['en', 'personal'],
      ['tr', 'kisisel'],
      ['de', 'personlich'],
      ['fr', 'personnel'],
      ['es', 'personal'],
    ],
  },
  {
    key: 'vehicle',
    display: {
      en: { singular: 'Vehicle', plural: 'Vehicles' },
      tr: { singular: 'Araç', plural: 'Araçlar' },
      de: { singular: 'Fahrzeug', plural: 'Fahrzeuge' },
      fr: { singular: 'Véhicule', plural: 'Véhicules' },
      es: { singular: 'Vehículo', plural: 'Vehículos' },
    },
    terms: [
      ['en', 'vehicle'], ['en', 'vehicles', true], ['en', 'car'], ['en', 'cars', true],
      ['tr', 'arac'], ['tr', 'araclar', true], ['tr', 'araba'], ['tr', 'arabalar', true],
      ['de', 'fahrzeug'], ['de', 'fahrzeuge', true], ['de', 'auto'],
      ['fr', 'vehicule'], ['fr', 'vehicules', true], ['fr', 'voiture'],
      ['es', 'vehiculo'], ['es', 'vehiculos', true], ['es', 'coche'],
    ],
  },
  {
    key: 'identity',
    display: {
      en: { singular: 'Identity' },
      tr: { singular: 'Kimlik' },
      de: { singular: 'Ausweis' },
      fr: { singular: 'Identité' },
      es: { singular: 'Identidad' },
    },
    terms: [
      ['en', 'identity'], ['en', 'id card'],
      ['tr', 'kimlik'],
      ['de', 'ausweis'],
      ['fr', 'identite'],
      ['es', 'identidad'],
    ],
  },
  {
    key: 'visa',
    display: {
      en: { singular: 'Visa' },
      tr: { singular: 'Vize' },
      de: { singular: 'Visum' },
      fr: { singular: 'Visa' },
      es: { singular: 'Visado' },
    },
    terms: [
      ['en', 'visa'],
      ['tr', 'vize'],
      ['de', 'visum'],
      ['fr', 'visa'],
      ['es', 'visado'],
    ],
  },
  {
    key: 'shopping',
    display: {
      en: { singular: 'Shopping' },
      tr: { singular: 'Alışveriş' },
      de: { singular: 'Einkauf' },
      fr: { singular: 'Achats' },
      es: { singular: 'Compras' },
    },
    terms: [
      ['en', 'shopping'],
      ['tr', 'alisveris'],
      ['de', 'einkauf'],
      ['fr', 'achats'],
      ['es', 'compras'],
    ],
  },
  {
    key: 'salary',
    display: {
      en: { singular: 'Salary' },
      tr: { singular: 'Maaş' },
      de: { singular: 'Gehalt' },
      fr: { singular: 'Salaire' },
      es: { singular: 'Salario' },
    },
    terms: [
      ['en', 'salary'], ['en', 'payroll'], ['en', 'payslip'],
      ['tr', 'maas'], ['tr', 'bordro'],
      ['de', 'gehalt'],
      ['fr', 'salaire'],
      ['es', 'salario'],
    ],
  },
  {
    key: 'company',
    display: {
      en: { singular: 'Company', plural: 'Companies' },
      tr: { singular: 'Şirket', plural: 'Şirketler' },
      de: { singular: 'Firma', plural: 'Firmen' },
      fr: { singular: 'Entreprise', plural: 'Entreprises' },
      es: { singular: 'Empresa', plural: 'Empresas' },
    },
    terms: [
      ['en', 'company'], ['en', 'companies', true],
      ['tr', 'sirket'], ['tr', 'sirketler', true],
      ['de', 'firma'], ['de', 'firmen', true],
      ['fr', 'entreprise'], ['fr', 'entreprises', true],
      ['es', 'empresa'], ['es', 'empresas', true],
    ],
  },
  {
    key: 'signed',
    display: {
      en: { singular: 'Signed' },
      tr: { singular: 'İmzalı' },
      de: { singular: 'Unterschrieben' },
      fr: { singular: 'Signé' },
      es: { singular: 'Firmado' },
    },
    terms: [
      ['en', 'signed'],
      ['tr', 'imzali'],
      ['de', 'unterschrieben'],
      ['fr', 'signe'],
      ['es', 'firmado'],
    ],
  },
  {
    key: 'active',
    display: {
      en: { singular: 'Active' },
      tr: { singular: 'Aktif' },
      de: { singular: 'Aktiv' },
      fr: { singular: 'Actif' },
      es: { singular: 'Activo' },
    },
    terms: [
      ['en', 'active'],
      ['tr', 'aktif'],
      ['de', 'aktiv'],
      ['fr', 'actif'],
      ['es', 'activo'],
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

function findConcept(label: string): { group: SynonymGroup; lang: SupportedTranslationLang; isPlural: boolean } | null {
  const fk = foldKey(label);
  if (!fk) return null;
  for (const group of SYNONYMS) {
    for (const [lang, term, plural] of group.terms) {
      if (fk === term) {
        return { group, lang, isPlural: Boolean(plural) };
      }
    }
  }
  const vars = singularVariants(fk);
  for (const group of SYNONYMS) {
    for (const [lang, term] of group.terms) {
      if (vars.includes(term)) {
        return { group, lang, isPlural: true };
      }
    }
  }
  return null;
}

function asSupportedLang(code: string): SupportedTranslationLang | null {
  const norm = code.trim().toLowerCase();
  return (SUPPORTED_LANGS as readonly string[]).includes(norm) ? (norm as SupportedTranslationLang) : null;
}

function nameKey(s: string): string {
  return s.trim().split(/\s+/).filter(Boolean).join(' ').toLowerCase();
}

/**
 * Translates a single category, tag, or folder-segment label into `targetLang` when it is
 * a known concept in another language. Returns `null` if already in `targetLang`, unknown,
 * or identical after whitespace/case normalization.
 */
export function translateConceptLabel(
  name: string,
  kind: 'category' | 'tag' | 'folder',
  targetLangCode: string,
): string | null {
  const targetLang = asSupportedLang(targetLangCode);
  if (!targetLang) return null;
  const fk = foldKey(name);
  if (!fk) return null;

  const concept = findConcept(name);
  if (!concept) return null;

  const vars = singularVariants(fk);
  if (concept.group.terms.some(([lang, term]) => lang === targetLang && vars.includes(term))) {
    return null;
  }

  const form = concept.group.display[targetLang];
  let translated = concept.isPlural && form.plural ? form.plural : form.singular;

  if (kind === 'tag' && name === name.toLocaleLowerCase(concept.lang)) {
    translated = translated.toLocaleLowerCase(targetLang);
  }

  if (nameKey(translated) === nameKey(name)) {
    return null;
  }
  return translated;
}

function sharesConceptInTarget(a: string, b: string, targetLang: SupportedTranslationLang): boolean {
  const ca = findConcept(a);
  const cb = findConcept(b);
  if (!ca || !cb || ca.group.key !== cb.group.key) return false;
  const fb = foldKey(b);
  const varsB = singularVariants(fb);
  return cb.group.terms.some(([lang, term]) => lang === targetLang && varsB.includes(term));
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

function planFlatTranslation(
  kind: 'category' | 'tag',
  items: readonly { id: string; name: string; documentCount: number; color?: string | null }[],
  targetLang: SupportedTranslationLang,
): CatalogTranslationStep[] {
  type PlannedItem = {
    item: (typeof items)[number];
    targetName: string;
    targetKey: string;
  };
  const candidates: PlannedItem[] = [];
  const fixed: (typeof items)[number][] = [];

  for (const item of items) {
    const targetName = translateConceptLabel(item.name, kind, targetLang);
    if (targetName) {
      candidates.push({ item, targetName, targetKey: nameKey(targetName) });
    } else {
      fixed.push(item);
    }
  }

  const steps: CatalogTranslationStep[] = [];
  const unresolvedByKey = new Map<string, PlannedItem[]>();

  for (const c of candidates) {
    const existing =
      fixed.find((f) => nameKey(f.name) === c.targetKey) ??
      fixed.find((f) => sharesConceptInTarget(c.item.name, f.name, targetLang));
    if (existing) {
      steps.push({
        id: `${kind}:${c.item.id}`,
        kind,
        action: 'merge',
        source: {
          id: c.item.id,
          name: c.item.name,
          displayPath: c.item.name,
          documentCount: c.item.documentCount,
          parentId: null,
          color: c.item.color ?? null,
        },
        targetName: existing.name,
        targetDisplay: existing.name,
        targetId: existing.id,
        targetDocumentCount: existing.documentCount,
        depth: 0,
      });
    } else {
      const bucket = unresolvedByKey.get(c.targetKey) ?? [];
      bucket.push(c);
      unresolvedByKey.set(c.targetKey, bucket);
    }
  }

  for (const bucket of unresolvedByKey.values()) {
    bucket.sort((a, b) => b.item.documentCount - a.item.documentCount || a.item.id.localeCompare(b.item.id));
    const [survivor, ...rest] = bucket;
    steps.push({
      id: `${kind}:${survivor.item.id}`,
      kind,
      action: 'rename',
      source: {
        id: survivor.item.id,
        name: survivor.item.name,
        displayPath: survivor.item.name,
        documentCount: survivor.item.documentCount,
        parentId: null,
        color: survivor.item.color ?? null,
      },
      targetName: survivor.targetName,
      targetDisplay: survivor.targetName,
      depth: 0,
    });
    for (const dup of rest) {
      steps.push({
        id: `${kind}:${dup.item.id}`,
        kind,
        action: 'merge',
        source: {
          id: dup.item.id,
          name: dup.item.name,
          displayPath: dup.item.name,
          documentCount: dup.item.documentCount,
          parentId: null,
          color: dup.item.color ?? null,
        },
        targetName: survivor.targetName,
        targetDisplay: survivor.targetName,
        targetId: survivor.item.id,
        targetDocumentCount: survivor.item.documentCount,
        depth: 0,
      });
    }
  }

  return steps.sort((a, b) => a.source.displayPath.localeCompare(b.source.displayPath));
}

function planFolderTranslation(
  folders: readonly Folder[],
  targetLang: SupportedTranslationLang,
): CatalogTranslationStep[] {
  const byId = new Map(folders.map((f) => [f.id, f]));
  const infoById = new Map<string, { depth: number; displayPath: string }>();
  let maxDepth = 0;

  for (const f of folders) {
    const chain = folderChain(f, byId);
    const depth = chain.length - 1;
    maxDepth = Math.max(maxDepth, depth);
    infoById.set(f.id, { depth, displayPath: chain.map((c) => c.name).join(' / ') });
  }

  const mergedInto = new Map<string, string>();
  const steps: CatalogTranslationStep[] = [];

  for (let depth = 0; depth <= maxDepth; depth++) {
    const atDepth = folders.filter((f) => infoById.get(f.id)!.depth === depth);
    const byEffectiveParent = new Map<string, Folder[]>();
    for (const f of atDepth) {
      const effParent = f.parentId ? (mergedInto.get(f.parentId) ?? f.parentId) : '__root__';
      const group = byEffectiveParent.get(effParent) ?? [];
      group.push(f);
      byEffectiveParent.set(effParent, group);
    }

    for (const siblings of byEffectiveParent.values()) {
      const candidates: { folder: Folder; targetName: string; targetKey: string }[] = [];
      const fixed: Folder[] = [];
      for (const f of siblings) {
        const targetName = translateConceptLabel(f.name, 'folder', targetLang);
        if (targetName) {
          candidates.push({ folder: f, targetName, targetKey: nameKey(targetName) });
        } else {
          fixed.push(f);
        }
      }

      const unresolvedByKey = new Map<string, typeof candidates>();
      for (const c of candidates) {
        const info = infoById.get(c.folder.id)!;
        const existing =
          fixed.find((sib) => nameKey(sib.name) === c.targetKey) ??
          fixed.find((sib) => sharesConceptInTarget(c.folder.name, sib.name, targetLang));
        if (existing) {
          mergedInto.set(c.folder.id, existing.id);
          steps.push({
            id: `folder:${c.folder.id}`,
            kind: 'folder',
            action: 'merge',
            source: {
              id: c.folder.id,
              name: c.folder.name,
              displayPath: info.displayPath,
              documentCount: c.folder.documentCount,
              parentId: c.folder.parentId,
              color: null,
            },
            targetName: existing.name,
            targetDisplay: infoById.get(existing.id)!.displayPath,
            targetId: existing.id,
            targetDocumentCount: existing.documentCount,
            depth,
          });
        } else {
          const bucket = unresolvedByKey.get(c.targetKey) ?? [];
          bucket.push(c);
          unresolvedByKey.set(c.targetKey, bucket);
        }
      }

      for (const bucket of unresolvedByKey.values()) {
        bucket.sort((a, b) => b.folder.documentCount - a.folder.documentCount || a.folder.id.localeCompare(b.folder.id));
        const [survivor, ...rest] = bucket;
        const survInfo = infoById.get(survivor.folder.id)!;
        steps.push({
          id: `folder:${survivor.folder.id}`,
          kind: 'folder',
          action: 'rename',
          source: {
            id: survivor.folder.id,
            name: survivor.folder.name,
            displayPath: survInfo.displayPath,
            documentCount: survivor.folder.documentCount,
            parentId: survivor.folder.parentId,
            color: null,
          },
          targetName: survivor.targetName,
          targetDisplay: survivor.targetName,
          depth,
        });
        for (const dup of rest) {
          mergedInto.set(dup.folder.id, survivor.folder.id);
          const dupInfo = infoById.get(dup.folder.id)!;
          steps.push({
            id: `folder:${dup.folder.id}`,
            kind: 'folder',
            action: 'merge',
            source: {
              id: dup.folder.id,
              name: dup.folder.name,
              displayPath: dupInfo.displayPath,
              documentCount: dup.folder.documentCount,
              parentId: dup.folder.parentId,
              color: null,
            },
            targetName: survivor.targetName,
            targetDisplay: survivor.targetName,
            targetId: survivor.folder.id,
            targetDocumentCount: survivor.folder.documentCount,
            depth,
          });
        }
      }
    }
  }

  return steps.sort((a, b) => a.depth - b.depth || a.source.displayPath.localeCompare(b.source.displayPath));
}

/**
 * Plans 1-click translation of existing folders, categories, and tags into `taxonomyLanguage`.
 * Renames unique items in place and merges into existing target-language items when both exist.
 */
export function planCatalogTranslation(
  sidebar: SidebarSummary,
  taxonomyLanguage: string,
): CatalogTranslationStep[] {
  const targetLang = asSupportedLang(taxonomyLanguage);
  if (!targetLang) return [];
  const folders = planFolderTranslation(sidebar.folders, targetLang);
  const categories = planFlatTranslation('category', sidebar.categories, targetLang);
  const tags = planFlatTranslation('tag', sidebar.tags, targetLang);
  return [...folders, ...categories, ...tags];
}

/**
 * Orders translation steps safely for execution: deepest folders first, merges before renames
 * within each kind/depth so collisions vacate cleanly before survivors are renamed.
 */
export function orderTranslationStepsForExecution(
  steps: readonly CatalogTranslationStep[],
): CatalogTranslationStep[] {
  const kindOrder: Record<CatalogTranslationStep['kind'], number> = { folder: 0, category: 1, tag: 2 };
  return [...steps].sort((a, b) => {
    if (a.kind !== b.kind) return kindOrder[a.kind] - kindOrder[b.kind];
    if (a.kind === 'folder' && a.depth !== b.depth) return b.depth - a.depth;
    if (a.action !== b.action) return a.action === 'merge' ? -1 : 1;
    return a.source.displayPath.localeCompare(b.source.displayPath);
  });
}
