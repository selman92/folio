// Builds the Windows release and its per-user NSIS installer:
//
//   pnpm package:win
//
// 1. fetches and verifies the vendored PDFium, OCR models and ONNX Runtime,
// 2. builds folio-worker.exe and folio.exe in release,
// 3. stages them with pdfium.dll, ocr-models/ and THIRD-PARTY-NOTICES.txt in
//    target/folio-package/, which packaging/windows/tauri.package.json adds as bundle
//    resources (installed next to the app executable, where the runtime lookups look first),
// 4. runs `tauri build` (UI build via beforeBuildCommand, embedded UI, NSIS bundle).
//
// The resources live in a --config overlay rather than tauri.conf.json because tauri-build
// copies resources on every cargo build, and dev/test builds have no staged release binaries.

import { execSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

if (process.platform !== 'win32' || process.arch !== 'x64') {
  console.error('package:win builds the Windows x64 installer and runs on Windows x64 only');
  process.exit(1);
}

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const run = (cmd, cwd = root) => {
  console.log(`\n> ${cmd}`);
  execSync(cmd, { cwd, stdio: 'inherit' });
};

run('node scripts/fetch-pdfium.mjs');
run('node scripts/fetch-ocr-models.mjs');
run('cargo build --release --locked -p folio-core --bins');

const stage = join(root, 'target', 'folio-package');
rmSync(stage, { recursive: true, force: true });
mkdirSync(join(stage, 'ocr-models'), { recursive: true });
const release = join(root, 'target', 'release');
for (const exe of ['folio-worker.exe', 'folio.exe']) copyFileSync(join(release, exe), join(stage, exe));
copyFileSync(join(root, 'vendor', 'pdfium', 'bin', 'pdfium.dll'), join(stage, 'pdfium.dll'));
const ocr = join(root, 'vendor', 'ocr-models');
for (const f of readdirSync(ocr)) {
  // Release stamps and ONNX Runtime's notices stay behind; the notices go into THIRD-PARTY-NOTICES.
  if (!f.startsWith('.') && !f.startsWith('onnxruntime-')) copyFileSync(join(ocr, f), join(stage, 'ocr-models', f));
}
run(`node scripts/third-party-notices.mjs "${join(stage, 'THIRD-PARTY-NOTICES.txt')}"`);

run(
  `pnpm tauri build --bundles nsis --features custom-protocol --config "${join(root, 'packaging', 'windows', 'tauri.package.json')}"`,
  join(root, 'apps', 'desktop'),
);

const out = join(release, 'bundle', 'nsis');
for (const f of readdirSync(out).filter((f) => f.endsWith('.exe'))) {
  console.log(`\nInstaller: ${join(out, f)} (${(statSync(join(out, f)).size / 2 ** 20).toFixed(1)} MiB, unsigned)`);
}
