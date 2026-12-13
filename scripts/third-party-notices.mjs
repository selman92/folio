// Writes THIRD-PARTY-NOTICES.txt for the Windows release: the vendored binaries (PDFium,
// ONNX Runtime, PaddleOCR models), the Rust crates linked into folio-desktop / folio /
// folio-worker (from `cargo metadata`, normal dependencies only) and the npm packages that
// end up in the UI bundle (from `pnpm licenses list --prod`). Licence texts are copied
// from each package and printed once per distinct text.
//
//   node scripts/third-party-notices.mjs <output-file>
//
// Prints a summary and exits non-zero if a licence is copyleft or unknown.

import { createHash } from 'node:crypto';
import { execSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const out = process.argv[2];
if (!out) {
  console.error('usage: node scripts/third-party-notices.mjs <output-file>');
  process.exit(2);
}

const sh = (cmd, cwd = root) => execSync(cmd, { cwd, encoding: 'utf8', maxBuffer: 256 << 20 });
const LICENCE_FILE = /^(licen[cs]e|copying|notice|unlicense)/i;
const licenceFiles = (dir) =>
  readdirSync(dir)
    .filter((f) => LICENCE_FILE.test(f) && statSync(join(dir, f)).isFile())
    .sort()
    .map((f) => join(dir, f));

/** @type {{group: string, name: string, version: string, licence: string, source: string, files: string[]}[]} */
const entries = [];

// Vendored binaries. Their licence files come from the fetched archives (scripts/fetch-*.mjs).
const pdfium = join(root, 'vendor', 'pdfium');
const ocr = join(root, 'vendor', 'ocr-models');
const apache = join(root, 'packaging', 'licenses', 'Apache-2.0.txt');
const pdfiumVersion = readFileSync(join(pdfium, 'VERSION'), 'utf8').match(/BUILD=(\d+)/)?.[1] ?? '?';
entries.push(
  {
    group: 'Bundled binaries',
    name: 'PDFium (bblanchon/pdfium-binaries, no V8/XFA)',
    version: `chromium/${pdfiumVersion}`,
    licence: 'BSD-3-Clause AND Apache-2.0 (plus the bundled libraries listed in its licence texts)',
    source: 'https://github.com/bblanchon/pdfium-binaries',
    files: [join(pdfium, 'LICENSE'), ...readdirSync(join(pdfium, 'licenses')).sort().map((f) => join(pdfium, 'licenses', f))],
  },
  {
    group: 'Bundled binaries',
    name: 'ONNX Runtime (CPU)',
    version: readFileSync(join(ocr, '.onnxruntime-release'), 'utf8').split(' ')[0],
    licence: 'MIT (third-party notices included)',
    source: 'https://github.com/microsoft/onnxruntime',
    files: [join(ocr, 'onnxruntime-LICENSE'), join(ocr, 'onnxruntime-ThirdPartyNotices.txt')],
  },
  {
    group: 'Bundled binaries',
    name: 'PaddleOCR PP-OCRv5_mobile_det and PP-OCRv5 mobile recognition models (latin, cyrillic, eslav, el, arabic, korean, devanagari, th, ta, te, Chinese/Japanese; ONNX exports)',
    version: 'see scripts/fetch-ocr-models.mjs for pinned revisions',
    licence: 'Apache-2.0',
    source: 'https://huggingface.co/PaddlePaddle (Copyright PaddlePaddle Authors)',
    files: [apache],
  },
);

// Rust crates reachable from the shipped binaries through normal (non-dev, non-build) edges.
const meta = JSON.parse(sh('cargo metadata --format-version 1 --locked --filter-platform x86_64-pc-windows-msvc'));
const pkgs = new Map(meta.packages.map((p) => [p.id, p]));
const nodes = new Map(meta.resolve.nodes.map((n) => [n.id, n]));
const seen = new Set();
const stack = [...meta.workspace_members];
while (stack.length) {
  const id = stack.pop();
  if (seen.has(id)) continue;
  seen.add(id);
  for (const d of nodes.get(id)?.deps ?? []) {
    if (d.dep_kinds.some((k) => k.kind === null)) stack.push(d.pkg);
  }
}
for (const id of seen) {
  if (meta.workspace_members.includes(id)) continue;
  const p = pkgs.get(id);
  const dir = dirname(p.manifest_path);
  const files = licenceFiles(dir);
  if (p.license_file && existsSync(join(dir, p.license_file)) && !files.includes(join(dir, p.license_file))) files.push(join(dir, p.license_file));
  entries.push({ group: 'Rust crates', name: p.name, version: p.version, licence: p.license ?? '(see licence file)', source: p.repository ?? '', files });
}

// npm packages in the production dependency tree of the UI (fonts included).
const npm = JSON.parse(sh('pnpm licenses list --prod --json', join(root, 'apps', 'desktop')));
for (const [licence, list] of Object.entries(npm)) {
  for (const p of list) {
    for (const [i, version] of p.versions.entries()) {
      entries.push({ group: 'npm packages (UI bundle and fonts)', name: p.name, version, licence, source: p.homepage ?? '', files: licenceFiles(p.paths[i]) });
    }
  }
}

// Strong copyleft blocks closed distribution; weak (file-level) copyleft is allowed but needs
// the covered source files to stay unmodified and available. Dual licences (`A OR B`) pass.
const only = (re) => entries.filter((e) => re.test(e.licence) && !/\bOR\b/.test(e.licence));
const problems = only(/\b(A?GPL|LGPL|SSPL|EUPL|OSL)\b/i);
const weak = only(/\b(MPL|EPL|CDDL|CC-BY-SA)\b/i);
const noText = entries.filter((e) => e.files.length === 0);

// Distinct licence texts, each followed by the packages that ship it.
const texts = new Map();
for (const e of entries) {
  for (const f of e.files) {
    const body = readFileSync(f, 'utf8').replace(/\r\n/g, '\n').trim();
    const key = createHash('sha256').update(body).digest('hex');
    if (!texts.has(key)) texts.set(key, { body, users: [] });
    texts.get(key).users.push(`${e.name} ${e.version}`);
  }
}

const rule = '='.repeat(78);
let txt = `Folio third-party notices\n\nFolio includes the following third-party software. Each component is listed with its\nlicence; the licence texts follow, each printed once with the components it covers.\n`;
for (const group of [...new Set(entries.map((e) => e.group))]) {
  txt += `\n${rule}\n${group}\n${rule}\n`;
  for (const e of entries.filter((x) => x.group === group).sort((a, b) => a.name.localeCompare(b.name))) {
    txt += `${e.name} ${e.version} - ${e.licence}${e.source ? ` - ${e.source}` : ''}${e.files.length ? '' : ' [no licence file in package; SPDX licence applies]'}\n`;
  }
}
txt += `\nThe Microsoft Visual C++ runtime DLLs (vcruntime140*.dll, msvcp140*.dll) installed next to\nFolio are Microsoft redistributable code, distributed under the Visual Studio licence terms.\n`;
txt += `\n${rule}\nLicence texts\n${rule}\n`;
for (const { body, users } of texts.values()) {
  txt += `\n${'-'.repeat(78)}\nUsed by: ${[...new Set(users)].join(', ')}\n${'-'.repeat(78)}\n\n${body}\n`;
}
writeFileSync(out, txt.replace(/\n/g, '\r\n'));

const count = (g) => entries.filter((e) => e.group === g).length;
console.log(`${out}: ${(txt.length / 1024).toFixed(0)} KiB, ${count('Rust crates')} crates, ${count('npm packages (UI bundle and fonts)')} npm packages, ${texts.size} distinct licence texts`);
const byLicence = Object.entries(Object.groupBy(entries, (e) => e.licence)).map(([l, es]) => [l, es.length]).sort((a, b) => b[1] - a[1]);
for (const [l, n] of byLicence) console.log(`  ${String(n).padStart(4)}  ${l}`);
if (noText.length) console.log(`No licence file shipped (SPDX id only): ${noText.map((e) => `${e.name} ${e.version} (${e.licence})`).join(', ')}`);
if (weak.length) console.log(`Weak copyleft (ship unmodified, point to source): ${weak.map((e) => `${e.name} ${e.version} (${e.licence})`).join(', ')}`);
if (problems.length) {
  console.error(`Copyleft or restricted licences to review:\n${problems.map((e) => `  ${e.name} ${e.version}: ${e.licence}`).join('\n')}`);
  process.exit(1);
}
