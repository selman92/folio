// Downloads the pinned OCR models and ONNX Runtime into vendor/ocr-models/ and verifies
// every file against the SHA-256 recorded here.
//
//   node scripts/fetch-ocr-models.mjs
//
// Provenance and licences:
// - Text detection: PP-OCRv5_mobile_det, ONNX export published by PaddlePaddle on Hugging Face
//   (huggingface.co/PaddlePaddle/PP-OCRv5_mobile_det_onnx), Apache-2.0.
// - Text recognition: latin_PP-OCRv5_mobile_rec (Latin script incl. Turkish İ ı ş ğ ü ö ç),
//   ONNX export published by PaddlePaddle (huggingface.co/PaddlePaddle/latin_PP-OCRv5_mobile_rec_onnx),
//   Apache-2.0. Its inference.yml carries the character dictionary.
// - ONNX Runtime 1.31.1 (CPU), official Microsoft release (github.com/microsoft/onnxruntime),
//   MIT; ThirdPartyNotices.txt is kept next to the library. The version must satisfy the
//   `api-31` feature of the `ort` crate in crates/folio-core/Cargo.toml.

import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const HF = 'https://huggingface.co/PaddlePaddle';
const MODELS = [
  {
    name: 'PP-OCRv5_mobile_det.onnx',
    url: `${HF}/PP-OCRv5_mobile_det_onnx/resolve/e6f4fa85f00e168c862bc462aebca69eef9b3d3d/inference.onnx`,
    sha256: 'a431985659dc921974177a95adcfbb90fd9e51989a5e04d70d0b75f597b6e61d',
  },
  {
    name: 'latin_PP-OCRv5_mobile_rec.onnx',
    url: `${HF}/latin_PP-OCRv5_mobile_rec_onnx/resolve/89d3a50e2c27e2e7cceeab0e944c25c807d5db4f/inference.onnx`,
    sha256: '7888113072263cb471b93f66dd5e2ad70548dc526fa1ace760d0d973dd121498',
  },
  {
    name: 'latin_PP-OCRv5_mobile_rec.yml',
    url: `${HF}/latin_PP-OCRv5_mobile_rec_onnx/resolve/89d3a50e2c27e2e7cceeab0e944c25c807d5db4f/inference.yml`,
    sha256: '0bbe984570f597af3638e50bdf2e8276f3ab26a61966096538b3b0d1849f5c84',
  },
];

const ORT_VERSION = '1.31.1';
const ORT = {
  'win-x64': ['onnxruntime-win-x64-1.31.1.zip', '5869e26bb25314375f2d5ef1877e3ea06b1543d6c710e6e4a1ec2f7177ab4b2c'],
  'win-arm64': ['onnxruntime-win-arm64-1.31.1.zip', '817f4129073f84f81cde3ff92b1a4e06d007691e7208deed08a8b6d6df143f7f'],
  'darwin-arm64': ['onnxruntime-osx-arm64-1.31.1.tgz', '2e1344a1926ee50eb25b38153cb6992c3567515aef0e677a1a520a1798896d6f'],
  'linux-x64': ['onnxruntime-linux-x64-1.31.1.tgz', 'c849e36a1ef3e22d4ff217b9d1ce4a3cf5b9467b975610913ae959ad5b16bdc9'],
  'linux-arm64': ['onnxruntime-linux-aarch64-1.31.1.tgz', '5317505e2da99be65f8e2775ba3c2afd6d2961fd78aba1bd8f56159f48820c78'],
};

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dest = join(root, 'vendor', 'ocr-models');
mkdirSync(dest, { recursive: true });

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

async function fetchVerified(url, expected) {
  console.log(`Downloading ${url}`);
  const res = await fetch(url);
  if (!res.ok) throw new Error(`download failed: HTTP ${res.status}`);
  const bytes = Buffer.from(await res.arrayBuffer());
  const actual = sha256(bytes);
  if (actual !== expected) throw new Error(`SHA-256 mismatch for ${url}\n  expected ${expected}\n  actual   ${actual}`);
  return bytes;
}

const isCurrent = (path, expected) => existsSync(path) && sha256(readFileSync(path)) === expected;

for (const m of MODELS) {
  const path = join(dest, m.name);
  if (isCurrent(path, m.sha256)) continue;
  writeFileSync(path, await fetchVerified(m.url, m.sha256));
}

// ONNX Runtime: keep only the CPU runtime library and its notices.
const platform = `${process.platform === 'win32' ? 'win' : process.platform}-${process.arch}`;
const ort = ORT[platform];
if (!ort) {
  console.error(`No pinned ONNX Runtime build for ${platform}`);
  process.exit(1);
}
const stamp = join(dest, '.onnxruntime-release');
if (!(existsSync(stamp) && readFileSync(stamp, 'utf8') === `${ORT_VERSION} ${ort[1]}`)) {
  const [file, hash] = ort;
  const bytes = await fetchVerified(`https://github.com/microsoft/onnxruntime/releases/download/v${ORT_VERSION}/${file}`, hash);
  const work = mkdtempSync(join(tmpdir(), 'folio-ort-'));
  try {
    writeFileSync(join(work, file), bytes);
    // tar (Windows 10+, macOS, Linux) reads both .zip and .tgz. Verified bytes only.
    execFileSync('tar', ['-xf', file], { cwd: work, stdio: 'inherit' });
    const top = join(work, file.replace(/\.(zip|tgz)$/, ''));
    const lib = join(top, 'lib');
    const wanted = readdirSync(lib).filter((f) => /^(lib)?onnxruntime\.(dll|dylib|so)$/.test(f));
    if (wanted.length !== 1) throw new Error(`unexpected ONNX Runtime layout: ${readdirSync(lib).join(', ')}`);
    copyFileSync(join(lib, wanted[0]), join(dest, wanted[0])); // follows the versioned symlink
    for (const notice of ['LICENSE', 'ThirdPartyNotices.txt']) {
      copyFileSync(join(top, notice), join(dest, `onnxruntime-${notice}`));
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  writeFileSync(stamp, `${ORT_VERSION} ${ort[1]}`);
}
console.log(`OCR models and ONNX Runtime ${ORT_VERSION} (${platform}) verified in ${dest}`);
