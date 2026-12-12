/**
 * The mockup's vector document pages, used for mock thumbnails and pages. The real backend
 * serves rendered images instead; views only ever see `thumbnailUrl` / `imageUrl`.
 */

export interface ArtSpec {
  /** Which mockup page design: 0 lease, 1 receipt, 2 residence, 3 invoice, 4 report,
   *  5 travel guide, 6 bank statement, 7 boarding pass, 8 policy, 9 tax summary;
   *  anything else draws a generic text page. */
  art: number;
  title: string;
  excerpt: string;
  /** Tint the receipt's customer line, as evidence while the document is in review. */
  marked?: boolean;
}

const esc = (s: string) =>
  s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
const rep = (n: number, f: (i: number) => string) => Array.from({ length: n }, (_, i) => f(i)).join('');
const tx = (x: number, y: number, v: string, s = 11, w = 450, c = '#171b20', a = 'start') =>
  `<text x="${x}" y="${y}" font-family="DM Sans, sans-serif" font-size="${s}" font-weight="${w}" fill="${c}" letter-spacing="${(-s * 0.03).toFixed(2)}" text-anchor="${a}">${esc(v)}</text>`;
const rect = (x: number, y: number, w: number, h: number, c: string, rx = 0) =>
  `<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="${c}"${rx ? ` rx="${rx}"` : ''}/>`;
const rule = (y: number, c = '#d5d8dc') => rect(28, y, 344, 0.9, c);
const bars = (x: number, y: number, w: number, n: number) =>
  rep(n, (i) => rect(x, y + i * 9, w * [0.96, 0.88, 1, 0.92, 0.68, 0.9][i % 6], 2.5, '#c5c9ce', 1));

/** Page width in the 552-unit-tall art coordinate space. */
export function artWidth(spec: ArtSpec): number {
  return spec.art === 1 ? 294 : 400;
}

export function documentArtSvg(spec: ArtSpec, page = 1): string {
  const ink = '#171b20', gray = '#6b7075', white = '#ffffff';
  const { art, title, excerpt } = spec;
  const w = artWidth(spec);
  let v = '';

  if (art === 0 && page === 2) {
    v = tx(28, 46, 'NORTH  /  PROPERTY', 11, 600, gray) + tx(372, 46, 'Page 02 of 02', 10, 500, gray, 'end') + rule(62)
      + tx(28, 108, '03   Financial Terms', 20, 600)
      + bars(28, 128, 344, 4)
      + tx(28, 192, '3.2  Security Deposit', 13.5, 620)
      + tx(28, 218, 'The security deposit equals one month of rent. The landlord', 11.5, 450, ink)
      + tx(28, 236, 'will return it within 14 days of handover after inspection.', 11.5, 450, ink)
      + bars(28, 266, 344, 6)
      + tx(28, 344, '04   Signatures', 14, 620)
      + rule(360)
      + tx(28, 390, 'Tenant 1:  Selman Kaya', 11, 550) + tx(220, 390, 'Tenant 2:  Ada Kaya', 11, 550)
      + `<path d="M34 434 Q55 398 62 422 T94 418 T136 420" fill="none" stroke="#243b55" stroke-width="1.6"/>`
      + `<path d="M226 432 Q248 402 256 426 T292 414 T332 422" fill="none" stroke="#243b55" stroke-width="1.6"/>`
      + rule(452) + tx(28, 524, '24 Garden Street · Residential Lease', 9.5, 450, gray) + tx(372, 524, '02', 9.5, 550, gray, 'end');
  } else if (page > 1) {
    v = tx(28, 48, title, 15, 600) + rule(66)
      + tx(28, 118, '02   Details', 24, 550)
      + tx(28, 154, excerpt.slice(0, 62), 11, 450, gray)
      + bars(28, 184, 344, 9) + bars(28, 290, 344, 8)
      + tx(28, 524, 'Folio  /  Personal archive', 9.5, 450, gray) + tx(372, 524, '0' + page, 9.5, 550, gray, 'end');
  } else if (art === 1) {
    v = rect(0, 0, w, 552, '#fcfbf8')
      + tx(32, 68, 'F O R M A', 28, 650)
      + tx(32, 94, 'ISTANBUL STORE 02', 11, 500, gray)
      + tx(32, 128, '----------------------------------', 13, 400, gray)
      + (spec.marked ? rect(28, 142, 238, 24, '#FBECE6', 4) : '')
      + tx(32, 158, 'CUSTOMER / ADA KAYA', 12, 600, ink)
      + tx(32, 198, 'Oak desk 120 cm', 13, 480) + tx(262, 198, '620.00', 13, 500, ink, 'end')
      + tx(32, 226, 'Delivery', 13, 480) + tx(262, 226, '30.00', 13, 500, ink, 'end')
      + tx(32, 260, '----------------------------------', 13, 400, gray)
      + tx(32, 304, 'TOTAL', 18, 620) + tx(262, 304, '$650.00', 22, 650, ink, 'end')
      + tx(32, 338, 'PAID IN FULL', 12, 620)
      + tx(32, 364, 'Keep for warranty', 12, 450, gray)
      + rep(62, (i) => rect(32 + i * 3.7, 408, [2, 1, 3, 1, 1][i % 5], 56, ink))
      + tx(147, 494, '8  0  0  2  0  3  4  3  2  0', 11.5, 450, gray, 'middle');
  } else if (art === 2) {
    v = rect(0, 0, 400, 552, '#f8f8f5') + tx(26, 41, 'A—N', 16, 660) + tx(370, 40, 'Atelier Nord  /  Architecture', 10, 520, ink, 'end') + rule(58)
      + tx(24, 126, 'Residence 04', 48, 520) + tx(28, 152, 'Private residence · Concept study', 12, 450, gray)
      + `<defs><linearGradient id="sky" x2=".1" y2="1"><stop stop-color="#b4bfc4"/><stop offset="1" stop-color="#f6f6f4"/></linearGradient><linearGradient id="wall" x2=".85" y2=".2"><stop stop-color="#9a9c9a"/><stop offset="1" stop-color="#dbd9d3"/></linearGradient></defs>`
      + rect(0, 188, 400, 302, 'url(#sky)')
      + `<path fill="#525450" d="M0 310L264 209L400 264V490H0Z"/><path fill="url(#wall)" d="M0 310L264 209V490H0Z"/><path fill="#777973" d="M264 209L400 264V490H264Z"/>`
      + `<path fill="#1f2526" d="M0 333L224 270V378L0 416Z"/><path fill="#e5e2da" d="M0 377L291 321L400 345V373L291 356L0 400Z"/><path fill="#272c2a" d="M0 430L207 410V490H0Z"/>`
      + rect(0, 490, 400, 62, '#f8f8f5') + tx(27, 525, 'Project portfolio', 11, 520) + tx(372, 525, '2026 / 01', 10, 500, ink, 'end');
  } else if (art === 3) {
    v = tx(28, 57, 'Invoice', 34, 600) + `<path fill="${ink}" d="M322 30h10l18 22V30h11v35h-10l-18-22v22h-11z"/>`
      + tx(28, 82, 'INV-2026 / 0031', 10.5, 530, gray) + rule(100)
      + tx(28, 132, 'From', 10, 500, gray) + tx(215, 132, 'Billed to', 10, 500, gray)
      + tx(28, 152, 'Nord Studio', 15, 560) + tx(215, 152, 'Selman Kaya', 15, 560)
      + bars(28, 168, 102, 2) + bars(215, 168, 125, 2)
      + rect(28, 218, 344, 30, '#f3f4f6', 3) + tx(38, 237, 'Description', 11, 550) + tx(360, 237, 'Amount', 11, 550, ink, 'end')
      + ['Design services', 'Licensing', 'Materials'].map((t, i) =>
          tx(38, 274 + i * 34, t, 11.5) + tx(360, 274 + i * 34, ['$1,250.00', '$360.00', '$240.00'][i], 11.5, 500, ink, 'end') + rule(286 + i * 34),
        ).join('')
      + tx(38, 392, 'Total', 16, 600) + tx(360, 392, '$1,850.00', 18, 630, ink, 'end')
      + rule(456) + tx(28, 484, 'Paid in full', 12, 600) + tx(28, 502, 'Thank you for your business.', 10, 440, gray);
  } else if (art === 4) {
    v = rect(0, 0, 400, 552, '#14191e') + tx(24, 45, '∕∕  Forma', 17, 620, white) + tx(374, 44, 'FY 2026', 11, 450, white, 'end')
      + tx(22, 124, 'Annual report', 46, 500, white) + tx(26, 154, 'Performance and outlook', 13, 400, '#9fa9b3')
      + rep(72, (i) => `<path d="M -15 ${225 + i * 5} C 120 ${148 + i * 4.8} ${210 - i * 1.4} ${640 - i * 2} 421 ${183 + i * 4.2}" stroke="hsl(205 14% ${42 + 30 * Math.sin(i / 22)}%)" stroke-width="1.2" fill="none"/>`)
      + tx(26, 525, '01 — 12', 10, 450, white);
  } else if (art === 5) {
    v = rect(0, 0, 400, 552, '#e2e6e6') + tx(22, 52, 'CH  /  Travel guide', 12.5, 560) + tx(372, 52, '2026', 12.5, 530, ink, 'end')
      + tx(20, 136, 'Swiss Alps', 64, 540) + tx(25, 168, 'Zürich · Lucerne · Interlaken', 13, 470)
      + rep(6, (j) => {
          const y = 264 + j * 48, k = 205 - j * 29;
          const pts = rep(81, (i) => {
            const x = i * 5, t = x + j * 94;
            const h = Math.sin(t / 61) * 34 + Math.sin(t / 22) * 12 + Math.cos(t / 10) * 5;
            return `L${x} ${Math.round(y + h)}`;
          });
          return `<path fill="rgb(${k - 8},${k},${k + 4})" d="M0 560${pts}L400 560Z"/>`;
        })
      + tx(28, 523, '8 days · Alpine route', 12, 470, white);
  } else if (art === 6 || art === 9) {
    const sub = art === 9 ? 'Annual tax summary' : 'Account summary';
    const amt = art === 9 ? '€ 4,210.40' : '€ 18,420.00';
    const pts = rep(41, (i) => `L${(28 + i * 8.6).toFixed(1)} ${(256 - 1.8 * i + Math.sin(i / 2) * 9 + Math.cos(i * 3) * 4).toFixed(1)}`);
    v = tx(26, 54, '◩  Signal Bank', 20, 630) + tx(372, 53, '12 / 2026', 10, 500, gray, 'end') + rule(72)
      + tx(28, 116, sub, 19, 550) + tx(28, 156, amt, 30, 610)
      + `<path fill="#dce8ee" d="M28 286${pts}V286Z"/><path d="M28 262${pts}" stroke="#446b87" stroke-width="2" fill="none"/>`
      + tx(28, 330, art === 9 ? 'Withholding breakdown' : 'Transactions', 14.5, 550)
      + rep(5, (i) => rule(345 + 29 * i) + bars(28, 358 + 29 * i, 98, 1) + bars(167, 358 + 29 * i, 63, 1) + bars(318, 358 + 29 * i, 49, 1))
      + tx(28, 524, 'Signal Bank AG · Zurich', 9.5, 450, gray) + tx(372, 524, '01', 9.5, 550, gray, 'end');
  } else if (art === 7) {
    v = rect(0, 0, 400, 92, '#22303f') + tx(24, 55, '✈  Alpine Air', 22, 620, white) + tx(370, 54, 'Boarding pass', 12.5, 450, white, 'end')
      + tx(26, 186, 'IST', 46, 630) + tx(372, 186, 'ZRH', 46, 630, ink, 'end') + tx(200, 176, '— ✈ —', 16, 450, gray, 'middle')
      + tx(27, 212, 'Istanbul', 13.5, 450, gray) + tx(372, 212, 'Zürich', 13.5, 450, gray, 'end') + rule(242)
      + tx(28, 286, 'Selman Kaya', 19, 560)
      + tx(28, 328, 'FLIGHT                 GATE               SEAT', 11.5, 550, gray)
      + tx(28, 362, 'LX 1805        B07        12A', 21, 610)
      + rep(88, (i) => rect(28 + i * 3.9, 412, [1, 2, 1, 3, 2, 3, 1][i % 7], 68, ink))
      + tx(28, 512, 'LX 1805   027 108390', 10.5, 480, gray);
  } else {
    v = tx(28, 48, art === 8 ? 'SANA  /  HEALTH' : 'NORTH  /  PROPERTY', 11.5, 620, gray) + rule(66)
      + tx(27, 122, title, 32, 600)
      + tx(28, 150, art === 0 ? 'Agreement for 24 Garden Street · Selman & Ada Kaya' : art === 8 ? 'Annual Household Policy · 2026' : 'Personal record', 12.5, 460, gray)
      + tx(28, 202, '01   Overview', 13.5, 620)
      + tx(28, 224, excerpt.slice(0, 58), 11, 450, ink)
      + bars(28, 244, 340, 6)
      + tx(28, 328, '02   Terms & Coverage', 13.5, 620)
      + bars(28, 350, 344, 8)
      + rule(442)
      + `<path d="M38 494 Q62 436 66 464 T110 472 T168 468" fill="none" stroke="#243b55" stroke-width="1.6"/>`
      + tx(28, 524, 'Folio  /  Personal archive', 9.5, 450, gray) + tx(372, 524, '01', 9.5, 550, gray, 'end');
  }
  return `<svg viewBox="0 0 ${w} 552" xmlns="http://www.w3.org/2000/svg">${rect(0, 0, w, 552, white)}${v}</svg>`;
}

/** The page as an image URL, interchangeable with a rendered page from the backend. */
export function documentArtUrl(spec: ArtSpec, page = 1): string {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(documentArtSvg(spec, page))}`;
}

/** Inline vector page (crisp at any size). */
export function DocumentArt({ spec, page = 1 }: { spec: ArtSpec; page?: number }) {
  return <span className="doc-art" role="img" aria-label={spec.title} dangerouslySetInnerHTML={{ __html: documentArtSvg(spec, page) }} />;
}
