import type { ParsedReceipt } from '../client';

const esc = (s: string) =>
  s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');

/** Wrap a product label cleanly across at most `maxLines` lines of `maxChars` characters. */
function wrapText(text: string, maxChars: number, maxLines = 2): string[] {
  const words = text.trim().split(/\s+/).filter(Boolean);
  if (!words.length) return [''];
  const lines: string[] = [];
  let cur = '';
  for (const w of words) {
    const next = cur ? `${cur} ${w}` : w;
    if (next.length <= maxChars || !cur) {
      cur = next;
    } else {
      lines.push(cur);
      cur = w;
      if (lines.length === maxLines - 1) break;
    }
  }
  if (cur) lines.push(cur);
  // Append remaining words onto the last line with ellipsis if truncated.
  const consumed = lines.join(' ').split(/\s+/).length;
  if (consumed < words.length) {
    const last = `${lines[lines.length - 1]} ${words.slice(consumed).join(' ')}`;
    lines[lines.length - 1] = last.length > maxChars ? `${last.slice(0, maxChars - 1)}…` : last;
  } else if (lines[lines.length - 1].length > maxChars + 4) {
    lines[lines.length - 1] = `${lines[lines.length - 1].slice(0, maxChars + 3)}…`;
  }
  return lines;
}

/** Spaced letterpress wordmark like the mockup's "F O R M A" for short store names. */
function formatMerchant(name: string): { text: string; size: number; spacing: number } {
  const clean = (name || 'RECEIPT').trim().toUpperCase();
  if (clean.length <= 9) {
    return { text: clean.split('').join(' '), size: 24, spacing: 0.4 };
  }
  if (clean.length <= 18) {
    return { text: clean, size: 19, spacing: 0.8 };
  }
  return { text: clean.slice(0, 28), size: 15, spacing: 0.5 };
}

function formatMoney(currency: string, amount: string): string {
  const a = amount.trim();
  if (!a) return '';
  if (!currency) return a;
  if (currency === 'TL' || currency === 'TRY') return `${a} TL`;
  return `${currency}${a}`;
}

/** Deterministic barcode widths seeded from merchant + total + receipt number. */
function barcodeSvg(seed: string, y: number, w: number, ink: string): string {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) h = Math.imul(h ^ seed.charCodeAt(i), 16777619);
  const bars = 68;
  const x0 = 32;
  const step = (w - 64) / bars;
  let out = '';
  for (let i = 0; i < bars; i++) {
    h = Math.imul(h ^ (i + 17), 16777619);
    const bw = [1.1, 2.2, 1.3, 3.0, 1.1, 2.0][Math.abs(h) % 6];
    out += `<rect x="${(x0 + i * step).toFixed(1)}" y="${y}" width="${bw}" height="46" fill="${ink}"/>`;
  }
  return out;
}

/**
 * Renders a crisp mockup-style receipt SVG (matching Folio's Vellum/Slate receipt study)
 * with dynamic height for any number of supermarket products and full Unicode/Turkish support.
 */
export function buildReceiptSvg(r: ParsedReceipt): { svg: string; width: number; height: number } {
  const W = 340;
  const PAD = 30;
  const RIGHT = W - PAD;
  const PAPER = '#fcfbf8';
  const INK = '#171b20';
  const MUTED = '#6b7075';
  const RULE = '#c7c4bc';
  const SANS = "'DM Sans Variable', 'DM Sans', 'Segoe UI', -apple-system, sans-serif";
  const MONO = "'JetBrains Mono Variable', 'JetBrains Mono', ui-monospace, Consolas, monospace";

  const parts: string[] = [];
  let y = 52;

  // Store wordmark
  const m = formatMerchant(r.merchant);
  parts.push(
    `<text x="${PAD}" y="${y}" font-family="${SANS}" font-size="${m.size}" font-weight="650" fill="${INK}" letter-spacing="${m.spacing}">${esc(m.text)}</text>`,
  );
  y += 22;

  // Branch / subtitle
  if (r.subtitle?.trim()) {
    parts.push(
      `<text x="${PAD}" y="${y}" font-family="${SANS}" font-size="10.5" font-weight="500" fill="${MUTED}" letter-spacing="0.4">${esc(r.subtitle.trim().toUpperCase())}</text>`,
    );
    y += 17;
  }

  // Date · Time · Receipt #
  const metaBits = [r.date?.trim(), r.time?.trim(), r.receiptNumber?.trim()].filter(Boolean) as string[];
  if (metaBits.length) {
    parts.push(
      `<text x="${PAD}" y="${y}" font-family="${MONO}" font-size="10" font-weight="450" fill="${MUTED}">${esc(metaBits.join('  ·  '))}</text>`,
    );
    y += 16;
  }

  const dashedRule = (atY: number) =>
    `<line x1="${PAD}" y1="${atY}" x2="${RIGHT}" y2="${atY}" stroke="${RULE}" stroke-width="1" stroke-dasharray="4 3.5"/>`;

  y += 8;
  parts.push(dashedRule(y));
  y += 22;

  // Column heading
  parts.push(
    `<text x="${PAD}" y="${y}" font-family="${SANS}" font-size="9.5" font-weight="600" fill="${MUTED}" letter-spacing="0.6">ITEM</text>` +
    `<text x="${RIGHT}" y="${y}" font-family="${SANS}" font-size="9.5" font-weight="600" fill="${MUTED}" letter-spacing="0.6" text-anchor="end">PRICE</text>`,
  );
  y += 18;

  // Line items
  if (r.items.length === 0) {
    parts.push(`<text x="${PAD}" y="${y}" font-family="${SANS}" font-size="12" fill="${MUTED}">No items listed</text>`);
    y += 24;
  } else {
    for (const item of r.items) {
      const wrapped = wrapText(item.name || 'Item', 24, 2);
      const priceStr = item.price.trim();
      for (let li = 0; li < wrapped.length; li++) {
        parts.push(
          `<text x="${PAD}" y="${y}" font-family="${SANS}" font-size="12.5" font-weight="500" fill="${INK}">${esc(wrapped[li])}</text>`,
        );
        if (li === 0 && priceStr) {
          parts.push(
            `<text x="${RIGHT}" y="${y}" font-family="${MONO}" font-size="12" font-weight="500" fill="${INK}" text-anchor="end">${esc(priceStr)}</text>`,
          );
        }
        y += 16.5;
      }
      // Translation under the original name, muted like the quantity.
      if (item.translation?.trim()) {
        for (const line of wrapText(item.translation, 30, 2)) {
          parts.push(
            `<text x="${PAD}" y="${y - 2}" font-family="${SANS}" font-size="10.5" fill="${MUTED}">${esc(line)}</text>`,
          );
          y += 13;
        }
      }
      if (item.quantity?.trim()) {
        parts.push(
          `<text x="${PAD}" y="${y - 2}" font-family="${MONO}" font-size="10" fill="${MUTED}">${esc(item.quantity.trim())}</text>`,
        );
        y += 13;
      }
      y += 6;
    }
  }

  y += 4;
  parts.push(dashedRule(y));
  y += 20;

  // Subtotal / Discount / Tax
  const subRow = (label: string, val?: string | null) => {
    if (!val?.trim()) return;
    parts.push(
      `<text x="${PAD}" y="${y}" font-family="${SANS}" font-size="11.5" font-weight="450" fill="${MUTED}">${esc(label)}</text>` +
      `<text x="${RIGHT}" y="${y}" font-family="${MONO}" font-size="11.5" font-weight="500" fill="${MUTED}" text-anchor="end">${esc(formatMoney(r.currency, val))}</text>`,
    );
    y += 18;
  };
  subRow('Subtotal', r.subtotal);
  subRow('Discount', r.discount);
  subRow('Tax / KDV', r.tax);
  if (r.subtotal?.trim() || r.discount?.trim() || r.tax?.trim()) y += 6;

  // Grand total
  parts.push(
    `<text x="${PAD}" y="${y + 4}" font-family="${SANS}" font-size="16" font-weight="650" fill="${INK}" letter-spacing="0.4">TOTAL</text>` +
    `<text x="${RIGHT}" y="${y + 5}" font-family="${MONO}" font-size="20" font-weight="650" fill="${INK}" text-anchor="end">${esc(formatMoney(r.currency, r.total || '0.00'))}</text>`,
  );
  y += 30;

  if (r.paymentMethod?.trim()) {
    parts.push(
      `<text x="${PAD}" y="${y}" font-family="${SANS}" font-size="11" font-weight="600" fill="${INK}" letter-spacing="0.4">${esc(r.paymentMethod.trim().toUpperCase())}</text>`,
    );
    y += 18;
  }

  if (r.notes?.trim()) {
    for (const line of wrapText(r.notes.trim(), 38, 2)) {
      parts.push(`<text x="${PAD}" y="${y}" font-family="${SANS}" font-size="11" fill="${MUTED}">${esc(line)}</text>`);
      y += 15;
    }
  }

  // Barcode footer
  y += 14;
  const seed = `${r.merchant}|${r.date ?? ''}|${r.total}|${r.receiptNumber ?? ''}|${r.items.length}`;
  parts.push(barcodeSvg(seed, y, W, INK));
  y += 64;

  const codeLabel = (r.receiptNumber?.trim() || `${r.date ?? '2026'}  ·  ${r.items.length} ITEMS`).slice(0, 28);
  parts.push(
    `<text x="${W / 2}" y="${y}" font-family="${MONO}" font-size="10" fill="${MUTED}" text-anchor="middle" letter-spacing="1.4">${esc(codeLabel)}</text>`,
  );
  const height = Math.max(460, Math.ceil(y + 34));

  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${height}" viewBox="0 0 ${W} ${height}">` +
    `<rect x="0" y="0" width="${W}" height="${height}" fill="${PAPER}"/>` +
    parts.join('') +
    `</svg>`;
  return { svg, width: W, height };
}

/**
 * Rasterizes the generated receipt SVG to a high-DPI (3×) PNG base64 string for saving into
 * Folio's content-addressed blob store.
 */
export async function renderReceiptPngBase64(r: ParsedReceipt): Promise<string> {
  const { svg, width, height } = buildReceiptSvg(r);
  const scale = 3;
  const canvas = document.createElement('canvas');
  canvas.width = width * scale;
  canvas.height = height * scale;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    // Fallback for headless test environments without a 2D canvas backend (tiny valid 1x1 PNG).
    return 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=';
  }
  const blob = new Blob([svg], { type: 'image/svg+xml;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Could not render receipt preview'));
      el.src = url;
    });
    ctx.fillStyle = '#fcfbf8';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.scale(scale, scale);
    ctx.drawImage(img, 0, 0, width, height);
    const dataUrl = canvas.toDataURL('image/png');
    return dataUrl.split(',')[1] ?? '';
  } finally {
    URL.revokeObjectURL(url);
  }
}
