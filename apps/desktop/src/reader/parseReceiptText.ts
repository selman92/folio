import type { ParsedReceipt } from '../client';

export interface ParsedReceiptLine {
  name: string;
  quantity: string | null;
  price: string;
  /** Numeric price when parseable, used for live filtered subtotals. */
  amount: number | null;
}

export interface StructuredReceipt {
  merchant: string | null;
  subtitle: string | null;
  dateTime: string | null;
  receiptNumber: string | null;
  items: ParsedReceiptLine[];
  subtotal: string | null;
  discount: string | null;
  tax: string | null;
  total: string | null;
  paymentMethod: string | null;
  notes: string[];
  currency: string;
}

const DATE_LINE = /^\d{4}-\d{2}-\d{2}(?:\s+\d{1,2}:\d{2}(?::\d{2})?)?$/;
const SUMMARY_RE = /^(subtotal|discount|tax|total)\s*:\s*(.+)$/i;
// Matches `Item name (optional qty)  <currency?><price>` as written by scan/receipt.rs searchable_text(),
// as well as clean two-column OCR receipt lines ending in a decimal price.
const ITEM_DOUBLE_SPACE_RE = /^(.+?)\s{2,}([^\s]*\d[\d.,]*\s*(?:TL|TRY|EUR|USD|GBP|BGN|лв\.?)?)$/;
const ITEM_QTY_SUFFIX_RE = /^(.+?)\s+\(([^()]+)\)$/;
const PRICE_NUM_RE = /(-?\d+(?:[.,]\d{1,2})?)/;
const CURRENCY_PREFIX_RE = /^([₺$€£])/;
const CURRENCY_SUFFIX_RE = /\s*(TL|TRY|EUR|USD|GBP|BGN|лв\.?)$/i;

function parseAmount(price: string): number | null {
  const m = price.replace(/\s+/g, '').match(PRICE_NUM_RE);
  if (!m) return null;
  const raw = m[1];
  // Treat last comma/dot followed by 1-2 digits as decimal separator; strip earlier thousands separators.
  const normalized = raw.replace(/[.,](?=\d{3}(?:[.,]|$))/g, '').replace(',', '.');
  const n = Number(normalized);
  return Number.isFinite(n) ? n : null;
}

function detectCurrency(samples: string[]): string {
  for (const s of samples) {
    const pre = s.trim().match(CURRENCY_PREFIX_RE);
    if (pre) return pre[1];
    const suf = s.trim().match(CURRENCY_SUFFIX_RE);
    if (suf) return suf[1];
  }
  return '';
}

/**
 * Parses Folio's structured receipt text (`scan/receipt.rs::searchable_text`) back into
 * a clean merchant header, line-item table, and summary footer for the Reader's Items view.
 * Returns `null` when the text does not look like a structured receipt.
 */
export function parseStructuredReceipt(text: string): StructuredReceipt | null {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length < 2) return null;

  const headerLines: string[] = [];
  const items: ParsedReceiptLine[] = [];
  let subtotal: string | null = null;
  let discount: string | null = null;
  let tax: string | null = null;
  let total: string | null = null;
  const footerLines: string[] = [];

  let phase: 'header' | 'items' | 'footer' = 'header';

  for (const line of lines) {
    const sum = line.match(SUMMARY_RE);
    if (sum) {
      phase = 'footer';
      const key = sum[1].toLowerCase();
      const val = sum[2].trim();
      if (key === 'subtotal') subtotal = val;
      else if (key === 'discount') discount = val;
      else if (key === 'tax') tax = val;
      else if (key === 'total') total = val;
      continue;
    }

    if (phase !== 'footer') {
      const itemMatch = line.match(ITEM_DOUBLE_SPACE_RE);
      if (itemMatch) {
        const left = itemMatch[1].trim();
        const price = itemMatch[2].trim();
        const amount = parseAmount(price);
        if (amount !== null) {
          phase = 'items';
          const qtyMatch = left.match(ITEM_QTY_SUFFIX_RE);
          items.push({
            name: qtyMatch ? qtyMatch[1].trim() : left,
            quantity: qtyMatch ? qtyMatch[2].trim() : null,
            price,
            amount,
          });
          continue;
        }
      }
    }

    if (phase === 'header') {
      headerLines.push(line);
    } else if (phase === 'footer') {
      footerLines.push(line);
    } else {
      // Unpriced note/continuation inside items: keep as item with empty price only if short, else footer note.
      footerLines.push(line);
    }
  }

  // Require at least 1 priced item plus a total, or at least 2 priced items.
  if (items.length === 0 || (items.length === 1 && !total)) {
    return parseEArsivReceipt(text);
  }

  let dateTime: string | null = null;
  let receiptNumber: string | null = null;
  const remainingHeader: string[] = [];
  for (const h of headerLines) {
    if (!dateTime && DATE_LINE.test(h)) {
      dateTime = h;
    } else if (!receiptNumber && /(?:^#|no\.?\s*[:#]?|fiş\s*no|receipt\s*#)/i.test(h)) {
      receiptNumber = h;
    } else {
      remainingHeader.push(h);
    }
  }

  const merchant = remainingHeader[0] ?? null;
  const subtitle = remainingHeader.slice(1).join(' · ') || null;
  const paymentMethod = footerLines[0] ?? null;
  const notes = footerLines.slice(1);
  const currency = detectCurrency([total ?? '', subtotal ?? '', ...items.map((i) => i.price)]);

  return {
    merchant,
    subtitle,
    dateTime,
    receiptNumber,
    items,
    subtotal,
    discount,
    tax,
    total,
    paymentMethod,
    notes,
    currency,
  };
}

export function formatCurrencyAmount(currency: string, amount: number): string {
  const fixed = amount.toFixed(2);
  if (!currency) return fixed;
  if (/^[₺$€£]$/.test(currency)) return `${currency}${fixed}`;
  return `${fixed} ${currency}`;
}

export function receiptToCsv(r: StructuredReceipt): string {
  const cell = (v: string) => (/[",\n]/.test(v) ? `"${v.replaceAll('"', '""')}"` : v);
  const rows = [['Item', 'Quantity', 'Price'].join(',')];
  for (const it of r.items) {
    rows.push([cell(it.name), cell(it.quantity ?? ''), cell(it.price)].join(','));
  }
  if (r.total) {
    rows.push(['TOTAL', '', cell(r.total)].join(','));
  }
  return rows.join('\n');
}

const E_ARSIV_MARKER_RE = /(?:e-ar[sş]iv|earsivfatura|[üu]r[üu]n\s+ad[ıi]|fatura\s+toplam[ıi]|ara\s+toplam|mal\s+hizmet)/i;
const UNIT_SET = new Set(['adet', 'ad', 'kg', 'gr', 'g', 'lt', 'l', 'ml', 'paket', 'pkt', 'kutu', 'pcs']);
const KDV_RATES = new Set(['0', '1', '8', '10', '18', '20', '%0', '%1', '%8', '%10', '%18', '%20']);
const EXACT_PRICE_RE = /^-?\d+(?:[.,]\d{3})*[.,]\d{2}$/;
const DMY_DATE_RE = /\b(\d{2})[-./](\d{2})[-./](20\d{2})\b/;
const HMS_TIME_RE = /\b(\d{2}:\d{2})(?::\d{2})?\b/;

function normDecimal(tok: string): string | null {
  const clean = tok.trim().replace(/[₺$€£*]/g, '').replace(/\s*(?:TL|TRY)$/i, '');
  if (!EXACT_PRICE_RE.test(clean)) return null;
  const normalized = clean.replace(/[.,](?=\d{3}(?:[.,]|$))/g, '').replace(',', '.');
  const n = Number(normalized);
  return Number.isFinite(n) ? n.toFixed(2) : null;
}

function foldAscii(s: string): string {
  return s
    .replaceAll('İ', 'i')
    .replaceAll('I', 'i')
    .replaceAll('ı', 'i')
    .toLowerCase()
    .normalize('NFD')
    .replace(/\p{M}/gu, '');
}

function parseEArsivLine(line: string, currency: string): ParsedReceiptLine | null {
  const tokens = line.split(/\s+/).filter(Boolean);
  if (tokens.length < 6) return null;

  let end = tokens.length;
  if (KDV_RATES.has(tokens[end - 1])) end -= 1;

  const prices: string[] = [];
  while (end > 0) {
    const p = normDecimal(tokens[end - 1]);
    if (p !== null) {
      prices.unshift(p);
      end -= 1;
    } else {
      break;
    }
  }
  if (prices.length < 2 || end < 3) return null;

  const unitTok = tokens[end - 1];
  const unitKey = foldAscii(unitTok);
  if (!UNIT_SET.has(unitKey)) return null;

  const qtyTok = tokens[end - 2];
  const qtyNum = Number(qtyTok.replace(',', '.'));
  if (!Number.isFinite(qtyNum) || qtyNum <= 0) return null;
  end -= 2;

  let start = 0;
  if (start < end && /^\d{4,14}$/.test(tokens[start])) start += 1;
  if (start < end && /^\d{8,14}$/.test(tokens[start])) start += 1;
  if (start >= end) return null;

  const name = tokens.slice(start, end).join(' ').trim();
  if (!/[a-zA-Z\p{L}]/u.test(name)) return null;

  const unitPrice = prices[0];
  const finalPrice = prices[prices.length - 1];
  const amount = Number(finalPrice);
  const quantity =
    Math.abs(qtyNum - 1) > 0.001
      ? `${qtyTok} ${unitTok} × ${unitPrice}`
      : unitKey !== 'adet' && unitKey !== 'ad'
        ? `${qtyTok} ${unitTok}`
        : null;

  return {
    name,
    quantity,
    price: formatCurrencyAmount(currency, amount),
    amount,
  };
}

function cleanMerchantName(raw: string): string {
  const stripped = raw
    .replace(/\bT[İI]CARET\.?\s*A\.?[ŞS]\.?$/i, '')
    .replace(/\bA\.?[ŞS]\.?$/i, '')
    .replace(/\bLTD\.?\s*[ŞS]T[İI]\.?$/i, '')
    .trim();
  return stripped || raw.trim();
}

/**
 * Parses Turkish e-Arşiv Fatura / retail supermarket invoice PDF text (such as Migros Sanal Market)
 * into a clean StructuredReceipt for instant Receipt + Items viewing.
 */
function parseEArsivReceipt(text: string): StructuredReceipt | null {
  if (!E_ARSIV_MARKER_RE.test(text)) return null;
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length < 4) return null;

  const currency = /₺|\b(?:TL|TRY|KDV)\b|e-ar[sş]iv/i.test(text) ? '₺' : detectCurrency(lines);
  const items: ParsedReceiptLine[] = [];

  let merchant: string | null = null;
  let subtitle: string | null = null;
  let datePart: string | null = null;
  let timePart: string | null = null;
  let receiptNumber: string | null = null;
  let subtotal: string | null = null;
  let discount: string | null = null;
  let tax: string | null = null;
  let total: string | null = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const folded = foldAscii(line);

    if (!merchant && i < 8 && /[a-zA-Z\p{L}]/u.test(line) && !/^(e-arsiv|mersis|vergi|web|ozellestirme|senaryo)/i.test(folded) && line.length <= 56) {
      merchant = cleanMerchantName(line);
    }

    const colonIdx = line.indexOf(':');
    if (colonIdx > 0) {
      const key = foldAscii(line.slice(0, colonIdx)).trim();
      const val = line.slice(colonIdx + 1).trim();
      const nextVal = val || (lines[i + 1] ?? '').trim();
      if ((key === 'magaza' || key === 'sube') && nextVal && !subtitle) {
        subtitle = nextVal;
      } else if ((key === 'fatura tarihi' || key === 'tarih') && nextVal && !datePart) {
        const dm = nextVal.match(DMY_DATE_RE);
        if (dm) datePart = `${dm[3]}-${dm[2]}-${dm[1]}`;
        else if (/^\d{4}-\d{2}-\d{2}/.test(nextVal)) datePart = nextVal.slice(0, 10);
      } else if ((key === 'duzenleme saati' || key === 'saat') && nextVal && !timePart) {
        const tm = nextVal.match(HMS_TIME_RE);
        if (tm) timePart = tm[1];
      } else if ((key === 'siparis no' || key === 'fatura no') && nextVal && !receiptNumber) {
        receiptNumber = nextVal;
      } else if (key === 'ara toplam' && nextVal) {
        const n = normDecimal(nextVal);
        if (n) subtotal = formatCurrencyAmount(currency, Number(n));
      } else if ((key === 'tutar indirimleri' || key === 'toplam iskonto' || key === 'indirim') && nextVal) {
        const n = normDecimal(nextVal);
        if (n && Number(n) > 0) discount = formatCurrencyAmount(currency, Number(n));
      } else if ((key === 'toplam kdv' || key === 'hesaplanan kdv') && nextVal) {
        const n = normDecimal(nextVal);
        if (n) tax = formatCurrencyAmount(currency, Number(n));
      } else if ((key === 'fatura toplami' || key === 'odenecek tutar' || key === 'genel toplam') && nextVal) {
        const n = normDecimal(nextVal);
        if (n) total = formatCurrencyAmount(currency, Number(n));
      }
    }

    const parsedRow = parseEArsivLine(line, currency);
    if (parsedRow) {
      items.push(parsedRow);
    }
  }

  // Fallback for multi-line pdfium cell dumps: reconstruct row when a line is a product code + next is barcode.
  if (items.length === 0) {
    for (let i = 0; i + 5 < lines.length; i++) {
      if (/^\d{4,12}$/.test(lines[i]) && /^\d{8,14}$/.test(lines[i + 1])) {
        let stop = Math.min(lines.length, i + 12);
        for (let j = i + 2; j < stop; j++) {
          const fj = foldAscii(lines[j]);
          if (
            (j + 1 < lines.length && /^\d{4,12}$/.test(lines[j]) && /^\d{8,14}$/.test(lines[j + 1])) ||
            fj.startsWith('ara toplam') ||
            fj.startsWith('fatura toplami') ||
            fj.startsWith('tutar indirimleri') ||
            fj.startsWith('toplam kdv')
          ) {
            stop = j;
            break;
          }
        }
        const joined = lines.slice(i, stop).join(' ');
        const parsedRow = parseEArsivLine(joined, currency);
        if (parsedRow) {
          items.push(parsedRow);
          i = stop - 1;
        }
      }
    }
  }

  if (items.length === 0 || (items.length === 1 && !total)) return null;

  return {
    merchant,
    subtitle,
    dateTime: [datePart, timePart].filter(Boolean).join(' ') || null,
    receiptNumber,
    items,
    subtotal,
    discount,
    tax,
    total,
    paymentMethod: null,
    notes: [],
    currency,
  };
}

function stripCurrency(val: string | null | undefined): string | null {
  if (!val?.trim()) return null;
  const cleaned = val
    .trim()
    .replace(/^[₺$€£]\s*/, '')
    .replace(/\s*(?:TL|TRY|EUR|USD|GBP|BGN|лв\.?)$/i, '')
    .trim();
  return cleaned || null;
}

/** Converts a backend/AI `ParsedReceipt` into the Reader's `StructuredReceipt` model. */
export function parsedReceiptToStructured(r: ParsedReceipt): StructuredReceipt {
  const cur = r.currency || '';
  const fmt = (v: string | null | undefined): string | null => {
    if (!v?.trim()) return null;
    const amt = parseAmount(v);
    return amt !== null ? formatCurrencyAmount(cur, amt) : v.trim();
  };
  const items: ParsedReceiptLine[] = r.items.map((it) => {
    const amount = parseAmount(it.price);
    const label = it.translation?.trim() ? `${it.name} / ${it.translation.trim()}` : it.name;
    return {
      name: label,
      quantity: it.quantity?.trim() || null,
      price: amount !== null ? formatCurrencyAmount(cur, amount) : it.price,
      amount,
    };
  });
  return {
    merchant: r.merchant?.trim() || null,
    subtitle: r.subtitle?.trim() || null,
    dateTime: [r.date?.trim(), r.time?.trim()].filter(Boolean).join(' ') || null,
    receiptNumber: r.receiptNumber?.trim() || null,
    items,
    subtotal: fmt(r.subtotal),
    discount: fmt(r.discount),
    tax: fmt(r.tax),
    total: fmt(r.total),
    paymentMethod: r.paymentMethod?.trim() || null,
    notes: r.notes?.trim() ? [r.notes.trim()] : [],
    currency: cur,
  };
}

/** Converts a `StructuredReceipt` into a `ParsedReceipt` suitable for `buildReceiptSvg`. */
export function structuredReceiptToParsed(r: StructuredReceipt, fallbackTitle: string, rawText: string): ParsedReceipt {
  const [date, time] = r.dateTime ? r.dateTime.split(/\s+/, 2) : [undefined, undefined];
  const sum = r.items.reduce((acc, it) => acc + (it.amount ?? 0), 0);
  return {
    title: fallbackTitle,
    merchant: r.merchant || fallbackTitle,
    subtitle: r.subtitle ?? undefined,
    date: date && /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : undefined,
    time: time ?? undefined,
    receiptNumber: r.receiptNumber ?? undefined,
    currency: r.currency || '',
    items: r.items.map((it) => ({
      name: it.name,
      quantity: it.quantity ?? undefined,
      price: stripCurrency(it.price) ?? it.price,
    })),
    subtotal: stripCurrency(r.subtotal) ?? undefined,
    tax: stripCurrency(r.tax) ?? undefined,
    discount: stripCurrency(r.discount) ?? undefined,
    total: stripCurrency(r.total) ?? sum.toFixed(2),
    paymentMethod: r.paymentMethod ?? undefined,
    notes: r.notes.length ? r.notes.join(' · ') : undefined,
    rawText,
    parser: 'local',
  };
}

const RECEIPT_CATEGORY_RE = /^(?:receipts?|fi[sş](?:ler)?|makbuz(?:lar)?|invoices?|fatura(?:lar)?)$/i;
const RECEIPT_HINT_RE =
  /(?:e-ar[sş]iv|earsivfatura|fi[sş]\s*no|ara\s+toplam|fatura\s+toplam[ıi]|genel\s+toplam|[üu]r[üu]n\s+ad[ıi]|sepetteki|nakliye|kasiyer|\bkdv\b|subtotal|receipt|cashier|kredi\s+kart|credit\s+card)/i;

/** Whether an extracted page looks enough like a receipt/retail invoice to offer "Parse receipt". */
export function looksLikeParsableReceipt(text: string | null, categoryName?: string | null): boolean {
  if (!text || text.trim().length < 20) return false;
  const priceMatches = text.match(/\b\d[\d.,]*[.,]\d{2}\b/g);
  if (!priceMatches || priceMatches.length < 2) return false;
  if (categoryName && RECEIPT_CATEGORY_RE.test(categoryName.trim())) return true;
  return RECEIPT_HINT_RE.test(text);
}
