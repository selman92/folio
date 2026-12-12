// Downloads the pinned PDFium build (bblanchon/pdfium-binaries, no V8/XFA: no active
// content) into vendor/pdfium/ and verifies it against the SHA-256 recorded here.
//
//   node scripts/fetch-pdfium.mjs
//
// The release must match the pdfium-render feature in crates/folio-core/Cargo.toml
// (pdfium_8179). PDFium is BSD-3-Clause (plus bundled third-party notices in LICENSE).

import { createHash } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const RELEASE = 'chromium/8179';
const SHA256 = {
  'win-x64': '836a77c9053f624839c66010cddea7b675628a36b8831d2330178bb169d241b6',
  'win-arm64': '9c659bf0cd9bdefcbf7ec0e4b1675c2961e0fdfd4ce097b411efd9742832fe06',
  'mac-x64': 'b29bbfe37efcad5b443fa3556c0485ec96fc1992d5b19d84df49d48fbed1d0d2',
  'mac-arm64': '44b7c6f55dd33454d0909728bd0adf6c86a8e141b36f07a6b6f50e228e1dfb46',
  'linux-x64': 'b4766a6bf2856efbcc6c3cc7d6ae9022bdc6bb36ddc1acdd92d1f1873f773f4b',
};

const os = { win32: 'win', darwin: 'mac', linux: 'linux' }[process.platform];
const platform = `${os}-${process.arch}`;
const expected = SHA256[platform];
if (!expected) {
  console.error(`No pinned PDFium build for ${platform}`);
  process.exit(1);
}

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dest = join(root, 'vendor', 'pdfium');
const stamp = join(dest, '.folio-release');
if (existsSync(stamp) && readFileSync(stamp, 'utf8') === `${RELEASE} ${expected}`) {
  console.log(`PDFium ${RELEASE} (${platform}) already in ${dest}`);
  process.exit(0);
}

const url = `https://github.com/bblanchon/pdfium-binaries/releases/download/${RELEASE}/pdfium-${platform}.tgz`;
console.log(`Downloading ${url}`);
const res = await fetch(url);
if (!res.ok) throw new Error(`download failed: HTTP ${res.status}`);
const bytes = Buffer.from(await res.arrayBuffer());
const actual = createHash('sha256').update(bytes).digest('hex');
if (actual !== expected) {
  console.error(`SHA-256 mismatch for pdfium-${platform}.tgz\n  expected ${expected}\n  actual   ${actual}`);
  process.exit(1);
}

rmSync(dest, { recursive: true, force: true });
mkdirSync(dest, { recursive: true });
const archive = join(dest, 'pdfium.tgz');
writeFileSync(archive, bytes);
// tar ships with Windows 10+, macOS and Linux. Verified bytes only.
execFileSync('tar', ['-xzf', 'pdfium.tgz'], { cwd: dest, stdio: 'inherit' });
rmSync(archive);
writeFileSync(stamp, `${RELEASE} ${expected}`);
console.log(`PDFium ${RELEASE} (${platform}) verified and extracted to ${dest}`);
