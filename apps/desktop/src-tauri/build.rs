use std::path::{Path, PathBuf};

fn main() {
    copy_runtime_files();
    tauri_build::build()
}

/// Puts what the extraction worker loads next to the executable (`target/<profile>/`),
/// where it looks first: `pdfium.dll` (from `FOLIO_PDFIUM_PATH`, a file or directory) and
/// `ocr-models/` (from `FOLIO_OCR_MODELS`), each else from `vendor/` in an ancestor of this
/// crate. `folio-worker.exe` lands in the same directory when folio-core's binaries are
/// built (`pnpm build:app`).
fn copy_runtime_files() {
    // OUT_DIR is target/<profile>/build/<pkg>-<hash>/out.
    let out = PathBuf::from(std::env::var("OUT_DIR").unwrap());
    let Some(profile_dir) = out.ancestors().nth(3) else { return };

    let pdfium = match std::env::var_os("FOLIO_PDFIUM_PATH").map(PathBuf::from) {
        Some(p) if p.is_dir() => Some(p.join("pdfium.dll")),
        Some(p) => Some(p),
        None => vendor("pdfium/bin/pdfium.dll"),
    };
    match pdfium.filter(|p| p.is_file()) {
        Some(src) => copy(&src, &profile_dir.join("pdfium.dll")),
        None => println!("cargo:warning=PDFium not found: set FOLIO_PDFIUM_PATH; extraction will fail"),
    }

    let models = std::env::var_os("FOLIO_OCR_MODELS").map(PathBuf::from).or_else(|| vendor("ocr-models"));
    match models.filter(|p| p.is_dir()) {
        Some(src) => {
            // The directory too, so models fetched later (the optional script ones) are copied.
            println!("cargo:rerun-if-changed={}", src.display());
            let dest = profile_dir.join("ocr-models");
            let _ = std::fs::create_dir_all(&dest);
            for entry in std::fs::read_dir(&src).into_iter().flatten().flatten() {
                if entry.file_type().is_ok_and(|t| t.is_file()) {
                    copy(&entry.path(), &dest.join(entry.file_name()));
                }
            }
        }
        None => println!("cargo:warning=OCR models not found: set FOLIO_OCR_MODELS or run scripts/fetch-ocr-models.mjs"),
    }
    println!("cargo:rerun-if-env-changed=FOLIO_PDFIUM_PATH");
    println!("cargo:rerun-if-env-changed=FOLIO_OCR_MODELS");
}

fn vendor(rel: &str) -> Option<PathBuf> {
    let manifest = PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").unwrap());
    manifest.ancestors().map(|a| a.join("vendor").join(rel)).find(|p| p.exists())
}

/// Copies unless the destination already has the same size.
fn copy(src: &Path, dest: &Path) {
    let same = matches!((src.metadata(), dest.metadata()), (Ok(a), Ok(b)) if a.len() == b.len());
    if !same {
        if let Err(e) = std::fs::copy(src, dest) {
            println!("cargo:warning=copying {} next to the executable failed: {e}", src.display());
        }
    }
    println!("cargo:rerun-if-changed={}", src.display());
}
