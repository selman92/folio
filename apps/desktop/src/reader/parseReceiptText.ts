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
  if (items.length === 0 || (items.length === 1 && !total)) return null;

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
