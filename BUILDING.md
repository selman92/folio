# Building Folio

## Prerequisites (Windows x64)

- Rust (MSVC toolchain) with Visual Studio Build Tools, including the C++ workload. The
  Visual C++ runtime DLLs shipped in the installer are copied from its `VC\Redist` folder.
- Node.js 22+ and pnpm 10 (`corepack enable`), then `pnpm install`.

## Develop

```sh
node scripts/fetch-pdfium.mjs        # vendor/pdfium, pinned and SHA-256 verified
node scripts/fetch-ocr-models.mjs    # vendor/ocr-models (PaddleOCR models + ONNX Runtime), verified
pnpm dev                             # UI only, mock client, http://localhost:1420
pnpm tauri dev                       # desktop app against the dev server
pnpm build:app                       # debug app with the UI embedded (target/debug)
pnpm check                           # UI tests + cargo tests
```

`build.rs` copies `pdfium.dll` and `ocr-models/` next to the debug executable; the worker
finds `folio-worker.exe`, PDFium and the models next to the running executable first.

Only the detector and the Latin recogniser are required. The fetch script also gets ten
recognisers for other scripts (Cyrillic, East Slavic, Greek, Arabic, Korean, Devanagari, Thai, Tamil,
Telugu, Chinese/Japanese; about 89 MiB), which receipt scanning picks by language or detects;
a missing one is skipped, and the page reads as Latin.

## Package the Windows installer

```sh
pnpm package:win
```

`scripts/package-win.mjs` fetches and verifies the vendored binaries, builds `folio-worker.exe`
and `folio.exe` in release, stages them with `pdfium.dll`, `ocr-models/` and a generated
`THIRD-PARTY-NOTICES.txt` in `target/folio-package/`, and runs `tauri build` with
`packaging/windows/tauri.package.json` (which adds that folder as bundle resources). Output:
`target/release/bundle/nsis/Folio_<version>_x64-setup.exe`.

The installer is per-user (no admin rights), installs to `%LOCALAPPDATA%\Folio` by default and
puts everything in one folder: the app, `folio-worker.exe`, `folio.exe` (CLI), `pdfium.dll`,
`ocr-models\` (models and `onnxruntime.dll`), the Visual C++ runtime DLLs and the notices.
It embeds the WebView2 offline installer, run only if WebView2 is missing, so installing never
needs the network. Uninstalling never deletes the library in `%APPDATA%\app.folio.desktop`
(see `packaging/windows/installer-hooks.nsh`).

Smoke test the built installer (installs into a scratch folder, imports and searches with the
installed binaries, inspects the installed app over CDP, uninstalls, checks the library):

```sh
node packaging/windows/smoke-test.mjs
```

The version comes from `[workspace.package] version` in the root `Cargo.toml` only.

### Build-time downloads

- PDFium, PaddleOCR models, ONNX Runtime: `scripts/fetch-*.mjs`, pinned URLs, SHA-256 verified.
- The Tauri CLI downloads into `%LOCALAPPDATA%\tauri` on first use: NSIS 3.13
  (github.com/tauri-apps/binary-releases, SHA-1 verified), the `nsis_tauri_utils` plugin
  (github.com/tauri-apps/nsis-tauri-utils, SHA-256 verified) and the WebView2 offline
  installer (go.microsoft.com fwlink, not pinned: Microsoft's evergreen build, Authenticode-signed).

### Code signing

Unsigned: Windows SmartScreen warns on first run. To sign, set in
`apps/desktop/src-tauri/tauri.conf.json` under `bundle.windows`:

- `certificateThumbprint`: SHA-1 thumbprint of a code-signing certificate in the user's store,
- `timestampUrl`: the CA's RFC 3161 timestamp server (e.g. `http://timestamp.digicert.com`).

(`digestAlgorithm` is already `sha256`; `signCommand` replaces both for cloud/HSM signing.)
The bundler then signs the app, the not-yet-signed executables and DLLs among the resources
(`folio-worker.exe`, `folio.exe`, `pdfium.dll`), the uninstaller and the installer.

### Deferred

- Auto-update: not configured (no updater plugin, no update artefacts).
- MSI: NSIS only.
- Windows ARM64: not packaged; the fetch scripts already pin win-arm64 builds.
- macOS: not packaged (needs signing and notarisation).
