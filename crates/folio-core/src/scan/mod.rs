//! Scan assembly (track M): picked images become one multi-page document. The host only
//! sniffs and sizes the images; decoding and PDF writing happen in `folio-worker`
//! (`worker.rs`). The PDF is then stored like any import: staged while hashing, placed by
//! hash, and committed with its import sources and queued jobs in one transaction.

mod receipt;
pub(crate) mod worker;

pub use receipt::{
    auto_parse_document_receipt, finalize_receipt_render, get_document_receipt, import_receipt,
    import_receipt_to_inbox, list_pending_receipt_renders, looks_like_receipt, parse_document_receipt,
    parse_receipt, parse_receipt_auto,
};

use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, UNIX_EPOCH};

use rusqlite::{Connection, OptionalExtension, Transaction};

use crate::contract::{DuplicateItem, FolioEvent, ImportBatchReceipt, ImportScanRequest, JobStage};
use crate::db::{Library, new_id, now_ms};
use crate::error::FolioError;
use crate::store::{self, Staged, Staging};
use crate::{import, jobs, search};
use worker::{MAX_IMAGE_FILE_BYTES, MAX_PAGES, ScanReply, ScanRequest};

/// The worker reads at most 64 KiB of request.
const MAX_REQUEST_BYTES: usize = 60 << 10;
const MAX_REPLY_BYTES: u64 = 1 << 20;

/// `importScan`: one Inbox document whose pages are the images in `req.paths`, in order,
/// with `capture_source = 'scan'`. Idempotent per `idempotency_key`, like `import_batch`.
/// Anything but a readable JPEG, PNG or TIFF fails the whole request with `Invalid` and
/// imports nothing. The images are only ever read.
pub fn import_scan(lib: &Library, req: ImportScanRequest) -> Result<ImportBatchReceipt, FolioError> {
    // A finished request answers again, even if its images are gone by now.
    if let Some(receipt) = lib.read(|c| stored_receipt(c, lib.id(), &req.idempotency_key))? {
        return Ok(receipt);
    }
    let images = inspect(lib, &req.paths)?;
    if let Some(folder) = &req.target_folder_id {
        let exists = lib.read(|c| {
            Ok(c.query_row("SELECT 1 FROM folder WHERE id = ?1 AND library_id = ?2", (folder, lib.id()), |_| Ok(()))
                .optional()?
                .is_some())
        })?;
        if !exists {
            return Err(FolioError::Invalid(format!("folder {folder} does not exist")));
        }
    }
    // Room for the PDF (about the size of its images) plus the safety margin.
    let needed = images.iter().map(|i| i.size).sum::<u64>() * 2 + store::SAFETY_MARGIN_BYTES;
    if let Some(free) = store::available_space(lib.root()).filter(|&free| free < needed) {
        return Err(FolioError::OutOfSpace(format!("{free} bytes free, {needed} needed for the scan plus the safety margin")));
    }

    let staged = assemble(lib, &images)?;
    let sha = staged.sha256.clone();
    let size = staged.size;
    let lock = store::blob_lock();
    store::place(lib, staged)?;
    let out = lib.write(|tx| commit(tx, lib.id(), &req, &images, &sha, size))?;
    drop(lock);
    let (receipt, seq) = out;
    if let Some(seq) = seq {
        lib.emit(FolioEvent::DocumentsChanged { seq, document_ids: receipt.document_ids.clone() });
    }
    Ok(receipt)
}

pub(super) struct Image {
    pub(super) path: PathBuf,
    pub(super) name: String,
    pub(super) size: u64,
    pub(super) modified_ms: Option<i64>,
}

/// Every path must be a regular, non-empty JPEG, PNG or TIFF file outside the library.
pub(super) fn inspect(lib: &Library, paths: &[String]) -> Result<Vec<Image>, FolioError> {
    if paths.is_empty() {
        return Err(FolioError::Invalid("pick at least one image".into()));
    }
    if paths.len() > MAX_PAGES {
        return Err(FolioError::Invalid(format!("a scan holds at most {MAX_PAGES} pages")));
    }
    let root = fs::canonicalize(lib.root())?;
    let mut out = Vec::new();
    for p in paths {
        let path = std::path::absolute(p)?;
        let name = path.file_name().map_or_else(|| p.clone(), |n| n.to_string_lossy().into_owned());
        let bad = |why: &str| FolioError::Invalid(format!("{name} {why}"));
        let meta = fs::symlink_metadata(&path).map_err(|_| bad("cannot be read"))?;
        if meta.file_type().is_symlink() || !meta.is_file() {
            return Err(bad("is not a regular file"));
        }
        if meta.len() == 0 {
            return Err(bad("is empty"));
        }
        if meta.len() > MAX_IMAGE_FILE_BYTES {
            return Err(bad(&format!("is larger than {} MiB", MAX_IMAGE_FILE_BYTES >> 20)));
        }
        if fs::canonicalize(&path).map_err(|_| bad("cannot be read"))?.starts_with(&root) {
            return Err(bad("is inside the library"));
        }
        let mut head = Vec::new();
        File::open(&path).and_then(|f| f.take(64).read_to_end(&mut head)).map_err(|_| bad("cannot be read"))?;
        if !matches!(import::sniff(&head, &path), "image/jpeg" | "image/png" | "image/tiff") {
            return Err(bad("is not a JPEG, PNG or TIFF image"));
        }
        let modified_ms = meta.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map(|d| d.as_millis() as i64);
        out.push(Image { path, name, size: meta.len(), modified_ms });
    }
    Ok(out)
}

/// Has the worker write the PDF into staging, then stages a hashed copy of it.
// ponytail: the PDF is written twice (worker, then the hashing copy); let `store` adopt an
// existing file if large scans make that cost visible.
pub(super) fn assemble(lib: &Library, images: &[Image]) -> Result<Staged, FolioError> {
    let dir = store::staging_dir(lib);
    fs::create_dir_all(&dir)?;
    let tmp = dir.join(format!("{}-{}.scan.pdf", std::process::id(), new_id("s")));
    let req = ScanRequest::AssembleScan { images: images.iter().map(|i| i.path.clone()).collect(), out: tmp.clone() };
    let result = (|| {
        let request = serde_json::to_vec(&req)?;
        if request.len() > MAX_REQUEST_BYTES {
            return Err(FolioError::Invalid("too many images (or too long paths) for one scan".into()));
        }
        // ponytail: TIFF frames share their file's budget plus a second per MiB; have the
        // worker report progress if huge multi-page TIFFs time out.
        let mib = images.iter().map(|i| i.size).sum::<u64>() >> 20;
        let timeout = Duration::from_secs(30 + 15 * images.len() as u64 + mib);
        match run_worker(&request, timeout)? {
            ScanReply::Done { pages } if (images.len()..=MAX_PAGES).contains(&pages.len()) => {}
            ScanReply::Done { .. } => return Err(FolioError::Internal("scan worker wrote the wrong number of pages".into())),
            ScanReply::Rejected { index, message } => {
                let name = images.get(index).map_or("an image", |i| i.name.as_str());
                return Err(FolioError::Invalid(format!("{name} is not a usable image: {message}")));
            }
        }
        let mut src = File::open(&tmp)?;
        if src.metadata()?.len() > import::MAX_FILE_BYTES {
            return Err(FolioError::Invalid("the assembled scan is too large".into()));
        }
        let mut staging = Staging::create(lib)?;
        let mut buf = vec![0; 256 * 1024];
        let mut first = true;
        loop {
            let n = src.read(&mut buf)?;
            if n == 0 {
                break;
            }
            if std::mem::take(&mut first) && !buf[..n].starts_with(b"%PDF-") {
                return Err(FolioError::Internal("scan worker wrote something other than a PDF".into()));
            }
            staging.write(&buf[..n])?;
        }
        staging.finish()
    })();
    let _ = fs::remove_file(&tmp);
    result
}

/// Runs `folio-worker` with one scan request and returns its reply. A crash, hang or
/// malformed reply is an `Internal` error; the worker is killed on timeout.
fn run_worker(request: &[u8], timeout: Duration) -> Result<ScanReply, FolioError> {
    let mut child = crate::extract::spawn_child(&mut crate::extract::worker_command()?)
        .map_err(|e| FolioError::Internal(format!("cannot start scan worker: {e}")))?;
    let stdout = child.stdout.take().expect("piped");
    let reader = std::thread::spawn(move || {
        let mut out = Vec::new();
        let _ = stdout.take(MAX_REPLY_BYTES).read_to_end(&mut out);
        out
    });
    // The request fits in the pipe buffer; closing stdin starts the work.
    let wrote = child.stdin.take().expect("piped").write_all(request);
    let deadline = Instant::now() + timeout;
    let status = loop {
        if let Some(status) = child.try_wait()? {
            break status;
        }
        if Instant::now() > deadline {
            let _ = child.kill();
            let _ = child.wait();
            return Err(FolioError::Internal(format!("scan worker timed out after {}s", timeout.as_secs())));
        }
        std::thread::sleep(Duration::from_millis(20));
    };
    let out = reader.join().unwrap_or_default();
    wrote.map_err(|e| FolioError::Internal(format!("scan worker did not take its request: {e}")))?;
    if !status.success() {
        return Err(FolioError::Internal(format!("scan worker failed ({status})")));
    }
    serde_json::from_slice(out.trim_ascii()).map_err(|e| FolioError::Internal(format!("scan worker sent malformed output: {e}")))
}


pub(super) fn stored_receipt(c: &Connection, lib_id: &str, key: &str) -> Result<Option<ImportBatchReceipt>, FolioError> {
    let json: Option<Option<String>> = c
        .query_row("SELECT receipt_json FROM import_batch WHERE library_id = ?1 AND idempotency_key = ?2", (lib_id, key), |r| {
            r.get(0)
        })
        .optional()?;
    match json {
        None => Ok(None),
        Some(Some(json)) => Ok(Some(serde_json::from_str(&json)?)),
        Some(None) => Err(FolioError::Conflict(format!("idempotency key {key} belongs to an unfinished import"))),
    }
}

/// The batch (finished, with its receipt), blob, document in the Inbox, revision, one
/// import source per image, queued jobs, search row and change row, in one transaction.
/// Returns the receipt and the change sequence (`None` when a retry got here first).
fn commit(
    tx: &Transaction,
    lib_id: &str,
    req: &ImportScanRequest,
    images: &[Image],
    sha: &str,
    size: u64,
) -> Result<(ImportBatchReceipt, Option<u64>), FolioError> {
    if let Some(receipt) = stored_receipt(tx, lib_id, &req.idempotency_key)? {
        return Ok((receipt, None));
    }
    let now = now_ms();
    let (batch, doc, rev) = (new_id("ib"), new_id("d"), new_id("r"));
    let blob: Option<String> =
        tx.query_row("SELECT id FROM blob WHERE library_id = ?1 AND sha256 = ?2", (lib_id, sha), |r| r.get(0)).optional()?;
    // Identical bytes from an earlier scan: a separate record sharing them, reported.
    let existing: Option<String> = match &blob {
        None => None,
        Some(b) => tx
            .query_row(
                "SELECT d.id FROM revision r JOIN document d ON d.id = r.document_id
                 WHERE r.blob_id = ?1 ORDER BY d.trashed_at IS NOT NULL, d.added_at, d.id LIMIT 1",
                [b],
                |r| r.get(0),
            )
            .optional()?,
    };
    let first = &images[0];
    let receipt = ImportBatchReceipt {
        batch_id: batch.clone(),
        document_ids: vec![doc.clone()],
        duplicates: existing
            .map(|d| DuplicateItem { path: first.path.to_string_lossy().into_owned(), existing_document_id: d })
            .into_iter()
            .collect(),
        skipped: Vec::new(),
    };
    tx.execute(
        "INSERT INTO import_batch (id, library_id, idempotency_key, keep_subfolders, target_folder_id, on_duplicate, state, created_at, receipt_json)
         VALUES (?1, ?2, ?3, 0, ?4, 'keepSeparate', 'done', ?5, ?6)",
        (&batch, lib_id, &req.idempotency_key, &req.target_folder_id, now, serde_json::to_string(&receipt)?),
    )?;
    let blob_id = match blob {
        Some(b) => {
            tx.execute("UPDATE blob SET missing_at = NULL WHERE id = ?1", [&b])?; // just placed
            b
        }
        None => {
            let id = new_id("b");
            tx.execute(
                "INSERT INTO blob (id, library_id, sha256, size, media_type, created_at) VALUES (?1, ?2, ?3, ?4, 'application/pdf', ?5)",
                (&id, lib_id, sha, size as i64, now),
            )?;
            id
        }
    };
    let title = Path::new(&first.name).file_stem().map_or_else(|| first.name.clone(), |s| s.to_string_lossy().into_owned());
    tx.execute(
        "INSERT INTO document (id, library_id, title, added_at, folder_id, current_revision_id) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        (&doc, lib_id, &title, now, &req.target_folder_id, &rev),
    )?;
    tx.execute(
        "INSERT INTO revision (id, library_id, document_id, blob_id, original_filename, capture_source, import_batch_id, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, 'scan', ?6, ?7)",
        (&rev, lib_id, &doc, &blob_id, format!("{title}.pdf"), &batch, now),
    )?;
    for img in images {
        tx.execute(
            "INSERT INTO import_source (id, library_id, revision_id, batch_id, original_filename, original_path, source_modified_at, imported_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            (new_id("s"), lib_id, &rev, &batch, &img.name, img.path.to_string_lossy(), img.modified_ms, now),
        )?;
    }
    // What `import` queues for a PDF.
    jobs::enqueue(tx, JobStage::Thumbnail, &rev, 1, "")?;
    jobs::enqueue(tx, JobStage::Extract, &rev, 0, "")?;
    search::index_metadata(tx, std::slice::from_ref(&doc))?;
    tx.execute(
        "INSERT INTO change (library_id, group_id, mutation_id, entity_kind, entity_id, new_json, created_at)
         VALUES (?1, ?2, ?3, 'document', ?4, '{\"op\":\"scan\"}', ?5)",
        (lib_id, &batch, &req.idempotency_key, &doc, now),
    )?;
    Ok((receipt, Some(tx.last_insert_rowid() as u64)))
}

const MAX_CLIPBOARD_IMAGE_BYTES: usize = 50 << 20;

/// Decodes a clipboard image pasted from the webview into a temporary file ready to be granted
/// and imported through the standard `importBatch` pipeline (thumbnail, OCR, and AI suggestions).
pub fn stage_clipboard_image(
    data_base64: &str,
    media_type: &str,
    filename: Option<&str>,
) -> Result<PathBuf, FolioError> {
    use base64::Engine;

    let raw_b64 = data_base64.split_once(',').map_or(data_base64, |(_, rest)| rest).trim();
    if raw_b64.is_empty() {
        return Err(FolioError::Invalid("clipboard image is empty".into()));
    }
    let decoded = base64::engine::general_purpose::STANDARD
        .decode(raw_b64.as_bytes())
        .map_err(|_| FolioError::Invalid("clipboard image is not valid base64".into()))?;
    if decoded.is_empty() || decoded.len() > MAX_CLIPBOARD_IMAGE_BYTES {
        return Err(FolioError::Invalid("clipboard image size is out of bounds".into()));
    }

    let mime = media_type.split(';').next().unwrap_or("").trim().to_ascii_lowercase();
    let (ext, bytes): (&str, Vec<u8>) = match mime.as_str() {
        "image/png" => ("png", decoded),
        "image/jpeg" | "image/jpg" => ("jpg", decoded),
        "image/webp" => ("webp", decoded),
        "image/tiff" => ("tif", decoded),
        "image/bmp" | "image/x-ms-bmp" | "image/gif" => {
            let img = image::load_from_memory(&decoded)
                .map_err(|e| FolioError::Invalid(format!("clipboard image could not be decoded: {e}")))?;
            let mut out = Vec::new();
            img.write_to(&mut std::io::Cursor::new(&mut out), image::ImageFormat::Png)
                .map_err(|e| FolioError::Io(format!("could not encode pasted image: {e}")))?;
            ("png", out)
        }
        _ => return Err(FolioError::Invalid(format!("unsupported clipboard image type {mime}"))),
    };

    let stem = filename
        .and_then(|n| Path::new(n).file_stem()?.to_str())
        .map(str::trim)
        .filter(|s| !s.is_empty() && !matches!(s.to_ascii_lowercase().as_str(), "image" | "blob" | "clipboard"))
        .map(|s| {
            s.chars()
                .map(|c| if c.is_alphanumeric() || matches!(c, ' ' | '-' | '_') { c } else { ' ' })
                .collect::<String>()
                .split_whitespace()
                .collect::<Vec<_>>()
                .join(" ")
                .chars()
                .take(48)
                .collect::<String>()
        })
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| {
            let secs = std::time::SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_secs());
            let (y, m, d, hh, mm, ss) = utc_ymd_hms(secs);
            format!("Pasted image {y:04}-{m:02}-{d:02} {hh:02}-{mm:02}-{ss:02}")
        });

    let dir = std::env::temp_dir().join("folio-clipboard").join(new_id("cb"));
    fs::create_dir_all(&dir)?;
    let path = dir.join(format!("{stem}.{ext}"));
    fs::write(&path, &bytes)?;
    Ok(path)
}

fn utc_ymd_hms(secs: u64) -> (i64, u32, u32, u32, u32, u32) {
    let days = (secs / 86_400) as i64;
    let rem = secs % 86_400;
    let hh = (rem / 3600) as u32;
    let mm = ((rem % 3600) / 60) as u32;
    let ss = (rem % 60) as u32;
    // Howard Hinnant's civil_from_days algorithm.
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u32;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };
    (y, m, d, hh, mm, ss)
}

#[cfg(test)]
mod clipboard_tests {
    use super::*;

    #[test]
    fn stage_clipboard_image_writes_png_with_clean_name_and_rejects_non_images() {
        use base64::Engine;

        let mut png = Vec::new();
        image::RgbaImage::new(8, 8)
            .write_to(&mut std::io::Cursor::new(&mut png), image::ImageFormat::Png)
            .unwrap();
        let b64 = format!("data:image/png;base64,{}", base64::engine::general_purpose::STANDARD.encode(&png));

        let path = stage_clipboard_image(&b64, "image/png", Some("image.png")).unwrap();
        assert!(path.exists());
        assert_eq!(path.extension().and_then(|e| e.to_str()), Some("png"));
        assert!(path.file_name().unwrap().to_string_lossy().starts_with("Pasted image "));
        let _ = fs::remove_dir_all(path.parent().unwrap());

        let named = stage_clipboard_image(&b64, "image/png", Some("grocery_bill.png")).unwrap();
        assert_eq!(named.file_name().and_then(|n| n.to_str()), Some("grocery_bill.png"));
        let _ = fs::remove_dir_all(named.parent().unwrap());

        assert!(stage_clipboard_image(&b64, "text/plain", None).is_err());
        assert!(stage_clipboard_image("", "image/png", None).is_err());
    }
}
