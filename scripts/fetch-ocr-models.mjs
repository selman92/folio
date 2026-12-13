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
//   Apache-2.0. Its inference.yml carries the character dictionary. Required.
// - Optional recognisers for other scripts, used by receipt scanning (SCRIPTS in
//   crates/folio-core/src/extract/ocr/mod.rs): cyrillic_, eslav_, el_, arabic_, korean_,
//   devanagari_, th_, ta_, te_PP-OCRv5_mobile_rec and PP-OCRv5_mobile_rec (Chinese/Japanese),
//   ONNX exports published by PaddlePaddle on Hugging Face (huggingface.co/PaddlePaddle/<name>_onnx),
//   each model card licensed Apache-2.0. Pinned to the repository commits below; their
//   SHA-256 were recorded on first download from the same publisher (trust on first use, as
//   for the Latin model). The cards carry no language list: coverage was read from each
//   inference.yml's dictionary (see SCRIPTS).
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
  // Optional script recognisers: [model name, repository commit, inference.onnx SHA-256, inference.yml SHA-256].
  ...[
    ['cyrillic_PP-OCRv5_mobile_rec', '2cef88145434beb8afa9dd82d77d799eb1ad7b29', '5371ee1ddaa7983cc62d0818d99e982b6804638c85e4f960d59a574094e172e5', '5c76cc91fa98410178a09f498db10050d0ec1634a660053d3005ab7be581f501'],
    ['eslav_PP-OCRv5_mobile_rec', '9a32171fc5718746875e1a261818884517975013', 'b3018ef2b09a0250b6e0c8e871c927098363e5fd4df890cc68e8358eb0aaf1bd', '025039bac23eb4a308efcefa4d58eab3af440767815c6ba6938468bf6353ee5a'],
    ['el_PP-OCRv5_mobile_rec', '8152b89d2ee0e1d4c92decab75fe75e5e3d836b6', '2acf17fcaea2bc81b878e311e6263b8885f48bb03796f75f9f30ed3242bbaa6d', '17d85b2fe2d2f24cd4ab07bcbc33e0c126859b956ced36e281dc65e2d0c1f0bf'],
    ['arabic_PP-OCRv5_mobile_rec', '14aaedcd75825982689ecf5cd64ab33ee083215a', '799113ebf267fbe742deb99eb36e8d42c9ddc5291ceacf92add41b4d52a59110', '21368419e6c016c31db55d316d59e11c128e1913e6e6fe10287084710043d3a6'],
    ['korean_PP-OCRv5_mobile_rec', '5c6f574b8e2230adf4287b33e736d71b9fabd28e', '92f0b7785e64fc9090106a241cf4c1eb97472824558272751b88a2a4476d3a08', 'f757fa1c40e99edcf27e9cce879b93eb2a51fa46f5ef39095689b8c37dd75998'],
    ['devanagari_PP-OCRv5_mobile_rec', '251aec19e36739540d35e2cc943f6aa7503b98e5', 'cb789212ce96c69d3e74728ae4309d179281d68cb3945d0616b67cafab41c986', '9bd172dd26440c8ce94d1cde5d5baea6aefdc7cf3c5c8492e0beedef656d4e54'],
    ['th_PP-OCRv5_mobile_rec', '1d4adbbafb1034a2fd6618498575b81ea7b69f69', '27618be66018f8598ac0a526a593f9f1cebf794e7eded93428e8fb016e537f5f', 'f6ba7fefc38ca1ff398ddafa75d67d16e0b3757c4e6c833adffee98a981766c9'],
    ['ta_PP-OCRv5_mobile_rec', '0db89798af0d5218fad9ea7ace0557526e9077f1', 'c6d2b682d2a0ea4cb1fccdba295976f93fd439964d16cdc666cadef531accbee', '88a28f5a1bb30cabe38a0985cb5e6619fa4f0c7c78e57a08274674228c5219a6'],
    ['te_PP-OCRv5_mobile_rec', 'f1197c83430241c58c64b0952b3a80366d04eeba', '8238bfc46d4cffe720ed6706e3842802467343497428693ff2bfb4e6b3caa36b', 'acebbe53f1831bf28ddfed75aedf58225d7aa5d09100c1d5a9140a2a53b137ce'],
    ['PP-OCRv5_mobile_rec', 'ed152b8b495f84de93cda5709d768548a9127622', 'da72dc72ca4dc220df0dfde68c1dedc31c58d3e76a25871122e5056227d50092', '5dfeb2777f6d0db8177d8128a8acfcf6e6276dc4ac73ea3bf0dc06d6a5e85d8e'],
  ].flatMap(([model, rev, onnx, yml]) => [
    { name: `${model}.onnx`, url: `${HF}/${model}_onnx/resolve/${rev}/inference.onnx`, sha256: onnx },
    { name: `${model}.yml`, url: `${HF}/${model}_onnx/resolve/${rev}/inference.yml`, sha256: yml },
  ]),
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
