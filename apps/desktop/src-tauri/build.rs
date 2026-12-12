use std::path::{Path, PathBuf};

fn main() {
    copy_pdfium();
    tauri_build::build()
}

/// Puts `pdfium.dll` next to the executable (`target/<profile>/`), where the extraction
/// worker looks first. Source: `FOLIO_PDFIUM_PATH` (file or directory), else
/// `vendor/pdfium/bin` in an ancestor of this crate. `folio-worker.exe` lands in the same
/// directory when folio-core's binaries are built (`pnpm build:app`).
fn copy_pdfium() {
    println!("cargo:rerun-if-env-changed=FOLIO_PDFIUM_PATH");
    let name = "pdfium.dll";
    let manifest = PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").unwrap());
    let source = match std::env::var_os("FOLIO_PDFIUM_PATH").map(PathBuf::from) {
        Some(p) if p.is_dir() => Some(p.join(name)),
        Some(p) => Some(p),
        None => manifest.ancestors().map(|a| a.join("vendor/pdfium/bin").join(name)).find(|p| p.is_file()),
    };
    let Some(source) = source.filter(|p| p.is_file()) else {
        println!("cargo:warning=PDFium not found: set FOLIO_PDFIUM_PATH; page rendering will fail");
        return;
    };
    // OUT_DIR is target/<profile>/build/<pkg>-<hash>/out.
    let out = PathBuf::from(std::env::var("OUT_DIR").unwrap());
    let Some(profile_dir) = out.ancestors().nth(3) else { return };
    let dest = profile_dir.join(name);
    if !same_size(&source, &dest) {
        if let Err(e) = std::fs::copy(&source, &dest) {
            println!("cargo:warning=copying PDFium next to the executable failed: {e}");
        }
    }
    println!("cargo:rerun-if-changed={}", source.display());
}

fn same_size(a: &Path, b: &Path) -> bool {
    matches!((a.metadata(), b.metadata()), (Ok(x), Ok(y)) if x.len() == y.len())
}
