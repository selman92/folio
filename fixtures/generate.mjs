#!/usr/bin/env node
// Regenerates the Folio test corpus from fixtures/src/*.html.
//   node fixtures/generate.mjs           build every fixture
//   node fixtures/generate.mjs --verify  check the built files against manifest.json and known-answers.json
// Needs Microsoft Edge (EDGE env var to override the path). The password-protected PDF needs Python with pypdf
// and is skipped otherwise. --verify needs poppler (pdftotext, pdfinfo, pdftoppm) and tesseract with eng + tur.
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';

const here = dirname(fileURLToPath(import.meta.url));
const out = f => join(here, f);
const src = (f, hash = '') => pathToFileURL(join(here, 'src', f)).href + hash;
const tmp = mkdtempSync(join(tmpdir(), 'folio-fixtures-'));
const EDGE = process.env.EDGE ?? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const LOCKED_PASSWORD = 'folio-test'; // test value, also recorded in manifest.json

let runs = 0;
async function edge(args, file) {
  rmSync(file, { force: true });
  const profile = join(tmp, `profile-${runs++}`); // a fresh profile per run, so no call is handed to a previous browser
  spawnSync(EDGE, ['--headless', '--disable-gpu', '--no-first-run', '--hide-scrollbars', '--disable-extensions',
    '--disable-background-networking', '--disable-component-update', '--disable-sync', `--user-data-dir=${profile}`, ...args]);
  // msedge.exe hands the job to a child process and returns at once: wait for the file and the profile lock.
  let last = -1;
  for (let i = 0; i < 600; i++) {
    await sleep(100);
    if (!existsSync(file) || existsSync(join(profile, 'lockfile'))) continue;
    const size = statSync(file).size;
    if (size > 0 && size === last) return;
    last = size;
  }
  throw new Error(`Edge did not produce ${file}`);
}
const pdf = (html, file) => edge(['--no-pdf-header-footer', `--print-to-pdf=${file}`, html], file);
// A4 at 96 CSS px/in is 794 x 1123; scale 2 gives roughly 190 dpi page images.
const shot = (url, file, w = 794, h = 1123, scale = 2) =>
  edge([`--window-size=${w},${h}`, `--force-device-scale-factor=${scale}`, `--screenshot=${file}`, url], file);

function encodeCp1254(text) {
  const dec = new TextDecoder('windows-1254');
  const map = new Map();
  for (let b = 0x80; b <= 0xff; b++) map.set(dec.decode(Uint8Array.of(b)), b);
  return Buffer.from([...text].map(ch => {
    if (ch.codePointAt(0) < 0x80) return ch.codePointAt(0);
    if (!map.has(ch)) throw new Error(`"${ch}" has no Windows-1254 byte`);
    return map.get(ch);
  }));
}

async function build() {
  // Searchable PDFs
  await pdf(src('lease.html'), out('lease_scan_final_v2.pdf'));
  await pdf(src('invoice.html'), out('INV-2026-0031.pdf'));
  await pdf(src('kira.html'), out('kira_sozlesmesi.pdf'));
  await pdf(src('statement.html'), out('SignalBank_2026_12.pdf'));
  await pdf(src('boarding.html'), out('LX1805_BoardingPass.pdf'));
  await pdf(src('policy.html'), out('Policy_2026_Family.pdf'));
  await pdf(src('report.html'), out('Forma_FY2026_Report.pdf'));

  // Image-only lease: screenshot each page as a skewed grey scan, then print a page of nothing but <img>.
  await shot(src('lease.html', '#scan=1&rot=-1.2'), join(tmp, 'lease_p1.jpg'));
  await shot(src('lease.html', '#scan=2&rot=1.4'), join(tmp, 'lease_p2.jpg'));
  writeFileSync(join(tmp, 'scanned.html'), '<!doctype html><style>@page{size:A4;margin:0}body{margin:0}'
    + 'img{display:block;width:210mm;height:297mm;break-after:page}</style><img src="lease_p1.jpg"><img src="lease_p2.jpg">');
  await pdf(pathToFileURL(join(tmp, 'scanned.html')).href, out('lease_scanned.pdf'));

  // Turkish scan as a PNG and the receipt as a phone photo
  await shot(src('kira.html', '#scan=1&rot=-0.8&noise=0'), out('kira_sozlesmesi_tarama.png'), 794, 1123, 1.6);
  await shot(src('receipt.html'), out('IMG_4821.jpg'), 480, 780, 2);

  // Text encodings
  writeFileSync(out('notes_cp1254.txt'), encodeCp1254(readFileSync(out('notes.txt'), 'utf8')));

  // Failure cases
  copyFileSync(out('lease_scan_final_v2.pdf'), out('lease_copy_renamed.pdf'));
  const policy = readFileSync(out('Policy_2026_Family.pdf'));
  writeFileSync(out('broken.pdf'), policy.subarray(0, Math.floor(policy.length / 2)));
  writeFileSync(out('empty.pdf'), '');
  let block = createHash('sha256').update('folio unknown.xyz').digest();
  const chunks = [];
  for (let i = 0; i < 16; i++) chunks.push(block = createHash('sha256').update(block).digest());
  // The ASCII lead-in keeps content sniffers (libmagic said "OpenPGP key" without it) from guessing a format.
  writeFileSync(out('unknown.xyz'), Buffer.concat([Buffer.from('FOLIOXYZ'), ...chunks]).subarray(0, 512));

  const py = spawnSync('python', ['-c', [
    'import sys; from pypdf import PdfReader, PdfWriter',
    'w = PdfWriter(clone_from=PdfReader(sys.argv[1]))',
    'w.encrypt(user_password=sys.argv[3], owner_password=sys.argv[3] + "-owner", algorithm="AES-256")',
    'w.write(sys.argv[2])',
  ].join('\n'), out('SignalBank_2026_12.pdf'), out('statement_locked.pdf'), LOCKED_PASSWORD], { encoding: 'utf8' });
  if (py.status !== 0) console.warn(`skipped statement_locked.pdf (python + pypdf needed): ${py.stderr || py.error}`);
}

// ---------------------------------------------------------------- verification
const run = (cmd, args, opts = {}) => {
  const r = spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 1 << 26, ...opts });
  if (r.error) throw r.error;
  return r;
};
const TESSERACT = existsSync('C:/Program Files/Tesseract-OCR/tesseract.exe') ? 'C:/Program Files/Tesseract-OCR/tesseract.exe' : 'tesseract';
const ocr = (img, lang) => run(TESSERACT, [img, 'stdout', '-l', lang === 'tr' ? 'tur' : 'eng'], { stdio: ['ignore', 'pipe', 'ignore'] }).stdout;
// Search-style folding: Turkish-aware lower case, then dotless i and accents folded away.
const fold = s => s.normalize('NFC').toLocaleLowerCase('tr').normalize('NFD').replace(/\p{M}/gu, '').replace(/ı/g, 'i');
const tokens = s => fold(s).split(/[^\p{L}\p{N}]+/u).filter(Boolean);
const flat = s => tokens(s).join(' ');
const compact = s => tokens(s).join('');
const count = (hay, needle) => hay.split(needle).length - 1;
// Occurrences of a query on token boundaries: prefix queries leave the last token open, identifiers ignore separators.
const occurrences = (t, query, kind) => kind === 'identifier'
  ? count(compact(t), compact(query))
  : count(` ${flat(t)} `, ` ${flat(query)}${kind === 'prefix' ? '' : ' '}`);

function pagesOf(m) {
  const f = out(m.file);
  if (m.kind === 'text') {
    const bytes = readFileSync(f);
    return [new TextDecoder(m.encoding === 'windows-1254' ? 'windows-1254' : 'utf-8').decode(bytes)];
  }
  if (m.kind === 'image') return [ocr(f, m.language)];
  return Array.from({ length: m.pages }, (_, i) => {
    const p = String(i + 1);
    if (m.textLayer) return run('pdftotext', ['-enc', 'UTF-8', '-f', p, '-l', p, f, '-']).stdout;
    const base = join(tmp, `${m.file}-${p}`);
    run('pdftoppm', ['-r', '300', '-f', p, '-l', p, '-singlefile', '-png', f, base]);
    return ocr(`${base}.png`, m.language);
  });
}

function verify() {
  const manifest = JSON.parse(readFileSync(out('manifest.json'), 'utf8'));
  const answers = JSON.parse(readFileSync(out('known-answers.json'), 'utf8')).queries;
  let failures = 0;
  const check = (ok, msg) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); if (!ok) failures++; };
  const text = {};

  for (const m of manifest.files) {
    const f = out(m.file);
    if (!existsSync(f)) { check(m.optional, `${m.file} missing${m.optional ? ' (optional)' : ''}`); continue; }
    if (m.kind === 'pdf' && !m.failure) {
      const info = run('pdfinfo', [f]).stdout;
      check(Number(/Pages:\s+(\d+)/.exec(info)?.[1]) === m.pages, `${m.file} has ${m.pages} page(s)`);
      if (!m.textLayer) check(run('pdftotext', [f, '-']).stdout.trim() === '', `${m.file} has no text layer`);
    }
    if (m.password) {
      check(run('pdfinfo', [f]).status !== 0, `${m.file} refuses to open without a password`);
      check(run('pdfinfo', ['-upw', m.password, f]).status === 0, `${m.file} opens with its password`);
    }
    if (m.sameBytesAs) check(readFileSync(f).equals(readFileSync(out(m.sameBytesAs))), `${m.file} is byte-identical to ${m.sameBytesAs}`);
    if (m.encoding === 'windows-1254') {
      let utf8 = true;
      try { new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(f)); } catch { utf8 = false; }
      check(!utf8, `${m.file} is not valid UTF-8`);
    }
    if (m.failure) continue;
    const pages = text[m.file] = pagesOf(m);
    if (m.sameTextAs) check(pages[0] === readFileSync(out(m.sameTextAs), 'utf8'), `${m.file} decodes to the text of ${m.sameTextAs}`);
    for (const s of m.snippets ?? []) {
      const page = pages[s.page - 1] ?? '';
      const ok = m.textLayer === false || m.kind === 'image'
        ? occurrences(page, s.text) > 0 // OCR: compare folded tokens
        : page.replace(/\s+/g, ' ').includes(s.text);
      check(ok, `${m.file} p${s.page} contains "${s.text}"`);
    }
  }

  for (const q of answers) {
    const label = `query ${JSON.stringify(q.query)}`;
    const hit = t => occurrences(t, q.query, q.kind) > 0;
    if (q.expectFile === null) {
      const found = Object.entries(text).flatMap(([f, ps]) => [f, ...ps].some(hit) ? [f] : []);
      check(found.length === 0, `${label} matches nothing${found.length ? ` (found in ${found})` : ''}`);
      continue;
    }
    if (q.kind === 'filename' || q.expectPage === null) {
      check(hit(q.expectFile), `${label} matches the filename ${q.expectFile}`);
      continue;
    }
    const pages = text[q.expectFile];
    if (!pages) { check(false, `${label}: no text for ${q.expectFile}`); continue; }
    const counts = pages.map(p => occurrences(p, q.query, q.kind));
    const best = counts[q.expectPage - 1];
    check(best > 0 && counts.every((c, i) => i === q.expectPage - 1 || c < best),
      `${label} -> ${q.expectFile} p${q.expectPage} (occurrences per page: ${counts})`);
    for (const f of q.alsoMatch ?? []) check((text[f] ?? []).some(hit) || hit(f), `${label} also matches ${f}`);
  }
  console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
  return failures;
}

try {
  if (process.argv.includes('--verify')) process.exitCode = verify() ? 1 : 0;
  else await build();
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
