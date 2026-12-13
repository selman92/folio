// Installs the built NSIS installer into a scratch directory, proves the installed layout
// works with no FOLIO_* path variables, then uninstalls and checks the library survived.
//
//   node packaging/windows/smoke-test.mjs [installer.exe]
//
// 1. silent per-user install: setup.exe /S /D=<scratch>\app
// 2. installed folio.exe imports fixtures/lease_scanned.pdf into <scratch>\library, runs the
//    jobs (folio-worker.exe, PDFium, PaddleOCR from the install dir) and finds
//    "security deposit" on page 2
// 3. installed app on that library (FOLIO_LIBRARY_DIR only; WebView2 profile in scratch),
//    inspected over CDP: embedded UI, real backend (library_status, search, rendered pages),
//    time to first contentful paint and idle memory
// 4. silent uninstall: install dir gone, library byte-for-byte unchanged
//
// Leaves nothing installed; the scratch directory is removed unless the test fails.

import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const nsisDir = join(root, 'target', 'release', 'bundle', 'nsis');
const installer = process.argv[2] ?? join(nsisDir, readdirSync(nsisDir).find((f) => f.endsWith('-setup.exe')));
const scratch = mkdtempSync(join(tmpdir(), 'folio-smoke-'));
const appDir = join(scratch, 'app');
const library = join(scratch, 'library');
const port = 9300 + (process.pid % 500);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const step = (msg) => console.log(`\n== ${msg}`);
const check = (ok, msg) => {
  if (!ok) throw new Error(`FAILED: ${msg}`);
  console.log(`ok   ${msg}`);
};
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^FOLIO_/i.test(k)));
const dirSize = (d) => readdirSync(d, { recursive: true }).reduce((n, f) => n + (statSync(join(d, f)).isFile() ? statSync(join(d, f)).size : 0), 0);
const MiB = (n) => `${(n / 2 ** 20).toFixed(1)} MiB`;
const fingerprint = (d) =>
  readdirSync(d, { recursive: true })
    .filter((f) => statSync(join(d, f)).isFile())
    .sort()
    .map((f) => `${f} ${createHash('sha256').update(readFileSync(join(d, f))).digest('hex')}`)
    .join('\n');

let app;
let installed = false;
try {
  step(`install ${installer} (${MiB(statSync(installer).size)})`);
  execFileSync(installer, ['/S', `/D=${appDir}`], { env, stdio: 'inherit' }); // /D must be last, unquoted
  installed = true;
  const appExe = join(appDir, readdirSync(appDir).find((f) => f.endsWith('.exe') && !/^(folio|folio-worker|uninstall)\.exe$/i.test(f)));
  for (const f of ['folio-worker.exe', 'folio.exe', 'pdfium.dll', 'ocr-models/onnxruntime.dll', 'ocr-models/cyrillic_PP-OCRv5_mobile_rec.onnx', 'vcruntime140.dll', 'THIRD-PARTY-NOTICES.txt']) {
    check(existsSync(join(appDir, f)), `installed ${f}`);
  }
  console.log(`installed size ${MiB(dirSize(appDir))} in ${appDir}`);

  step('installed folio.exe: import, OCR, search (no FOLIO_* variables)');
  const folio = (...args) => JSON.parse(execFileSync(join(appDir, 'folio.exe'), args, { env, encoding: 'utf8', maxBuffer: 64 << 20 }));
  const receipt = folio('import', library, join(root, 'fixtures', 'lease_scanned.pdf'));
  console.log(JSON.stringify(receipt).slice(0, 300));
  folio('work', library);
  const res = folio('search', library, 'security', 'deposit');
  const hit = res.hits.find((h) => h.page === 2);
  check(hit, `"security deposit" found on page 2 (${res.hits.length} hits; excerpt: ${hit?.excerpt.slice(0, 80)})`);

  step('installed app over CDP');
  const t0 = Date.now();
  app = spawn(appExe, [], {
    env: {
      ...env,
      FOLIO_LIBRARY_DIR: library,
      WEBVIEW2_USER_DATA_FOLDER: join(scratch, 'webview'), // keep the user's WebView2 profile out of it
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port}`,
    },
    stdio: 'ignore',
  });
  let target;
  for (let i = 0; i < 100 && !target; i++) {
    await sleep(200);
    target = await fetch(`http://127.0.0.1:${port}/json`).then((r) => r.json()).then((ts) => ts.find((t) => t.type === 'page')).catch(() => undefined);
  }
  check(target, `page target ${target?.url}`);
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r, e) => ((ws.onopen = r), (ws.onerror = e)));
  let id = 0;
  const pending = new Map();
  ws.onmessage = (m) => {
    const msg = JSON.parse(m.data);
    pending.get(msg.id)?.(msg);
  };
  const evaluate = (expression) =>
    new Promise((resolve, reject) => {
      const n = ++id;
      pending.set(n, (msg) => (msg.result?.exceptionDetails ? reject(new Error(JSON.stringify(msg.result.exceptionDetails))) : resolve(msg.result?.result?.value)));
      ws.send(JSON.stringify({ id: n, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } }));
    });
  let fcp;
  for (let i = 0; i < 50 && !fcp; i++) {
    fcp = await evaluate(`(() => { const p = performance.getEntriesByName('first-contentful-paint')[0]; return p && performance.timeOrigin + p.startTime; })()`);
    if (!fcp) await sleep(200);
  }
  check(fcp, `cold start to first contentful paint ${Math.round(fcp - t0)} ms (process spawn to FCP)`);
  const href = await evaluate('location.href');
  check(/^http:\/\/tauri\.localhost\//.test(href), `UI served by the embedded custom protocol (${href}), not a dev server`);
  // connect-src has no 'self' and no remote hosts: a blocked fetch proves the strict CSP is live.
  const fetched = await evaluate(`fetch(location.href).then(() => 'allowed', () => 'blocked')`);
  check(fetched === 'blocked', `production CSP enforced (fetch from the page: ${fetched})`);
  const status = await evaluate(`window.__TAURI_INTERNALS__.invoke('library_status')`);
  check(status.documentCount === 1 && status.libraryDir.startsWith(library), `library_status from the real backend: ${status.documentCount} document in ${status.libraryDir}`);
  const search = await evaluate(
    `window.__TAURI_INTERNALS__.invoke('search', { req: { requestId: 'smoke', text: 'security deposit', scope: { kind: 'library' }, filters: { folderIds: [], categoryIds: [], tagIds: [], personIds: [], matchAllTags: false, matchAllPeople: false, dateFrom: null, dateTo: null }, sort: 'relevance', limit: 10 } })`,
  );
  check(search.hits.some((h) => h.page === 2), `app search finds "security deposit" on page 2`);
  let images = [];
  for (let i = 0; i < 50; i++) {
    images = await evaluate(`[...document.images].filter((i) => /folio/.test(i.src)).map((i) => [i.src, i.complete && i.naturalWidth])`);
    if (images.some(([, w]) => w > 0)) break;
    await sleep(200);
  }
  check(images.some(([, w]) => w > 0), `app rendered a page image through its own worker and PDFium (${images.length} folio images)`);
  ws.close();

  await sleep(10_000);
  const mem = JSON.parse(
    execFileSync('powershell', ['-NoProfile', '-Command', `
      $all = Get-CimInstance Win32_Process; $ids = @(${app.pid}); $i = 0
      while ($i -lt $ids.Count) { $ids += @($all | ? ParentProcessId -eq $ids[$i] | % ProcessId); $i++ }
      $p = Get-Process -Id $ids -ErrorAction SilentlyContinue
      @{ host = (Get-Process -Id ${app.pid}).PrivateMemorySize64; total = ($p | Measure-Object PrivateMemorySize64 -Sum).Sum; ws = ($p | Measure-Object WorkingSet64 -Sum).Sum; count = $p.Count } | ConvertTo-Json`], { encoding: 'utf8' }),
  );
  console.log(`idle memory after 10 s: host ${MiB(mem.host)} private; host + ${mem.count - 1} WebView2 processes ${MiB(mem.total)} private, ${MiB(mem.ws)} working set`);

  step('quit and uninstall');
  execFileSync('taskkill', ['/PID', String(app.pid)], { stdio: 'ignore' }); // WM_CLOSE: a normal quit
  for (let i = 0; i < 50 && app.exitCode === null; i++) await sleep(200);
  if (app.exitCode === null) execFileSync('taskkill', ['/F', '/T', '/PID', String(app.pid)], { stdio: 'ignore' });
  app = undefined;
  const before = fingerprint(library);
  execFileSync(join(appDir, 'uninstall.exe'), ['/S'], { env, stdio: 'inherit' });
  for (let i = 0; i < 150 && existsSync(join(appDir, 'uninstall.exe')); i++) await sleep(200); // the uninstaller re-launches itself from %TEMP%
  installed = existsSync(join(appDir, 'uninstall.exe'));
  check(!installed && !existsSync(join(appDir, 'folio-worker.exe')), 'uninstaller removed the installed files');
  check(fingerprint(library) === before, 'library untouched by uninstall');
  rmSync(scratch, { recursive: true, force: true });
  console.log('\nSMOKE TEST PASSED');
} catch (e) {
  console.error(e);
  if (app) execFileSync('taskkill', ['/F', '/T', '/PID', String(app.pid)], { stdio: 'ignore' });
  if (installed && existsSync(join(appDir, 'uninstall.exe'))) execFileSync(join(appDir, 'uninstall.exe'), ['/S'], { stdio: 'inherit' });
  console.error(`\nSMOKE TEST FAILED; scratch kept at ${scratch}`);
  process.exit(1);
}
