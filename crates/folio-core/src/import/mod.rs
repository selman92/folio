//! Import (track A): inspect selected paths, stream bytes into the library while hashing,
//! resolve exact duplicates, and commit document, revision, import source and queued jobs
//! in one transaction per file. Publishes documents before extraction finishes. Source
//! files are only ever opened for reading.

use std::collections::HashSet;
use std::fs::{self, File, Metadata};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use rusqlite::{Connection, OptionalExtension, Transaction};

use crate::contract::{
    DocumentStageEvent, DocumentStageState, DuplicateItem, DuplicatePolicy, FolioEvent, ImportBatchReceipt,
    ImportBatchRequest, ImportCandidate, ImportPreview, ImportPreviewRequest, JobProgress, JobStage, SkipReason,
    SkippedItem,
};
use crate::db::{Library, enum_to_sql, new_id, now_ms};
use crate::error::FolioError;
use crate::store::{self, Staged, Staging};
use crate::{jobs, search};

/// Larger files are skipped as `TooLarge`.
pub const MAX_FILE_BYTES: u64 = 2 * 1024 * 1024 * 1024;
const SNIFF_BYTES: usize = 1024;

/// Counts candidates, skipped items, duplicates and required space. Changes nothing.
/// `candidates` are the files that would become new documents; exact byte matches of
/// documents already in the library are listed under `duplicates` instead and need no space.
pub fn preview(lib: &Library, req: ImportPreviewRequest) -> Result<ImportPreview, FolioError> {
    let Found { candidates, mut skipped } = inspect(lib, &req.paths)?;
    let mut out = ImportPreview {
        candidates: Vec::new(),
        skipped: Vec::new(),
        duplicates: Vec::new(),
        required_bytes: 0,
        available_bytes: store::available_space(lib.root()),
    };
    for c in candidates {
        // Only a file whose size matches stored bytes can be a duplicate: hash just those.
        let maybe_dup: bool = lib.read(|r| {
            Ok(r.query_row("SELECT EXISTS (SELECT 1 FROM blob WHERE library_id = ?1 AND size = ?2)", (lib.id(), c.size as i64), |r| {
                r.get(0)
            })?)
        })?;
        if maybe_dup {
            let Ok((sha, _)) = store::hash_file(&c.path) else {
                skipped.push(skip(&c.path, SkipReason::Unreadable));
                continue;
            };
            let existing = lib.read(|r| {
                let blob: Option<String> = r
                    .query_row("SELECT id FROM blob WHERE library_id = ?1 AND sha256 = ?2", (lib.id(), &sha), |r| r.get(0))
                    .optional()?;
                blob.map_or(Ok(None), |b| existing_document(r, &b))
            })?;
            if let Some((doc, _)) = existing {
                out.duplicates.push(DuplicateItem { path: display(&c.path), existing_document_id: doc });
                continue;
            }
        }
        out.required_bytes += c.size;
        out.candidates.push(ImportCandidate {
            path: display(&c.path),
            relative_folder: c.relative_folder,
            size_bytes: c.size,
            format: format_label(c.media_type).into(),
        });
    }
    out.skipped = skipped;
    Ok(out)
}

/// Imports `req.paths` into the Inbox. Idempotent per `idempotency_key`: a finished batch
/// returns its stored receipt; an interrupted one resumes and never imports a path twice.
/// Each file is committed (and announced with `DocumentsChanged`) as soon as its bytes are
/// durable, so an error part-way keeps what was already imported. Fails with `OutOfSpace`
/// before a file that would eat into the safety margin.
pub fn import_batch(lib: &Library, req: ImportBatchRequest) -> Result<ImportBatchReceipt, FolioError> {
    let (batch_id, stored) = lib.write(|tx| open_batch(tx, lib.id(), &req))?;
    if let Some(receipt) = stored {
        return Ok(serde_json::from_str(&receipt)?);
    }

    let Found { candidates, mut skipped } = inspect(lib, &req.paths)?;
    let mut duplicates = Vec::new();
    let total = candidates.len() as u32;
    for (i, c) in candidates.iter().enumerate() {
        let path = display(&c.path);
        if lib.read(|r| is_cancelled(r, &batch_id))? {
            break; // cancel_batch: files already imported stay
        }
        let seen: bool = lib.read(|r| already_imported(r, &batch_id, &path))?;
        if !seen {
            let needed = c.size + store::SAFETY_MARGIN_BYTES;
            if let Some(free) = store::available_space(lib.root()).filter(|&free| free < needed) {
                return Err(FolioError::OutOfSpace(format!(
                    "{free} bytes free, {needed} needed for the next file plus the safety margin"
                )));
            }
            match stage_source(lib, &c.path)? {
                None => skipped.push(skip(&c.path, SkipReason::Unreadable)),
                Some(staged) => {
                    let (sha, size) = (staged.sha256.clone(), staged.size);
                    let _lock = store::blob_lock();
                    store::place(lib, staged)?;
                    let out = lib.write(|tx| commit_file(tx, lib.id(), &batch_id, &req, c, &path, &sha, size))?;
                    drop(_lock);
                    duplicates.extend(out.duplicate);
                    if let Some((doc, seq)) = out.document {
                        if out.folders_created {
                            lib.emit(FolioEvent::CatalogChanged { seq });
                        }
                        let remaining_jobs = initial_jobs(c.media_type).len() as u32;
                        lib.emit(FolioEvent::DocumentStage(DocumentStageEvent {
                            document_id: doc.clone(),
                            stage: JobStage::Import,
                            state: DocumentStageState::Done,
                            detail: None,
                            elapsed_ms: None,
                            remaining_jobs,
                        }));
                        lib.emit(FolioEvent::DocumentsChanged { seq, document_ids: vec![doc] });
                    }
                }
            }
        }
        let done = i as u32 + 1;
        let progress =
            JobProgress { batch_id: Some(batch_id.clone()), stage: JobStage::Import, done, total, failed: 0 };
        jobs::emit_progress(lib, progress, done == total);
    }

    lib.write(|tx| {
        let mut q = tx.prepare("SELECT document_id FROM revision WHERE import_batch_id = ?1 ORDER BY rowid")?;
        let document_ids = q.query_map([&batch_id], |r| r.get(0))?.collect::<Result<_, _>>()?;
        let receipt = ImportBatchReceipt { batch_id: batch_id.clone(), document_ids, duplicates, skipped };
        tx.execute(
            "UPDATE import_batch SET state = iif(state = 'cancelled', 'cancelled', 'done'), receipt_json = ?2 WHERE id = ?1",
            (&batch_id, serde_json::to_string(&receipt)?),
        )?;
        if is_cancelled(tx, &batch_id)? {
            cancel_queued_jobs(tx, &batch_id)?; // jobs of a file committed while cancelling
        }
        Ok(receipt)
    })
}

/// `cancelImport`: stops a running batch before its next file and cancels its jobs still
/// queued. Files already imported stay; finished work is never undone.
pub fn cancel_batch(lib: &Library, batch_id: &str) -> Result<(), FolioError> {
    let found = lib.write(|tx| {
        let found = tx.execute(
            "UPDATE import_batch SET state = iif(state = 'done', 'done', 'cancelled') WHERE id = ?1 AND library_id = ?2",
            (batch_id, lib.id()),
        )?;
        cancel_queued_jobs(tx, batch_id)?;
        Ok(found)
    })?;
    if found == 0 {
        return Err(FolioError::NotFound(format!("import batch {batch_id}")));
    }
    jobs::emit_progress(lib, jobs::progress(lib, Some(batch_id))?, true);
    Ok(())
}

fn cancel_queued_jobs(tx: &Connection, batch_id: &str) -> Result<(), FolioError> {
    tx.execute(
        "UPDATE job SET state = 'cancelled', updated_at = ?2 WHERE batch_id = ?1 AND state = 'queued'",
        (batch_id, now_ms()),
    )?;
    Ok(())
}

fn is_cancelled(c: &Connection, batch_id: &str) -> Result<bool, FolioError> {
    Ok(c.query_row("SELECT state = 'cancelled' FROM import_batch WHERE id = ?1", [batch_id], |r| r.get(0))?)
}

/// The batch for this idempotency key, created if new, with its receipt if it finished.
fn open_batch(tx: &Transaction, lib_id: &str, req: &ImportBatchRequest) -> Result<(String, Option<String>), FolioError> {
    let existing = tx
        .query_row(
            "SELECT id, receipt_json FROM import_batch WHERE library_id = ?1 AND idempotency_key = ?2",
            (lib_id, &req.idempotency_key),
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    if let Some(found) = existing {
        return Ok(found);
    }
    if let Some(folder) = &req.target_folder_id {
        tx.query_row("SELECT 1 FROM folder WHERE id = ?1 AND library_id = ?2", (folder, lib_id), |_| Ok(()))
            .optional()?
            .ok_or_else(|| FolioError::Invalid(format!("folder {folder} does not exist")))?;
    }
    let id = new_id("ib");
    tx.execute(
        "INSERT INTO import_batch (id, library_id, idempotency_key, keep_subfolders, target_folder_id, on_duplicate, state, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'running', ?7)",
        (
            &id,
            lib_id,
            &req.idempotency_key,
            req.keep_subfolders,
            &req.target_folder_id,
            enum_to_sql(&req.on_duplicate)?,
            now_ms(),
        ),
    )?;
    Ok((id, None))
}

fn already_imported(c: &Connection, batch_id: &str, path: &str) -> Result<bool, FolioError> {
    Ok(c.query_row(
        "SELECT EXISTS (SELECT 1 FROM import_source WHERE batch_id = ?1 AND original_path = ?2)",
        (batch_id, path),
        |r| r.get(0),
    )?)
}

/// Copies a source into staging while hashing. `None` when the source cannot be read or
/// changed size while being copied; the partial copy is removed.
fn stage_source(lib: &Library, path: &Path) -> Result<Option<Staged>, FolioError> {
    let Ok(mut src) = File::open(path) else { return Ok(None) };
    let Ok(expected) = src.metadata().map(|m| m.len()) else { return Ok(None) };
    let mut staging = Staging::create(lib)?;
    let mut buf = vec![0; 256 * 1024];
    loop {
        let n = match src.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => n,
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(_) => return Ok(None),
        };
        staging.write(&buf[..n])?; // destination errors (disk full) abort the batch
    }
    let staged = staging.finish()?;
    Ok((staged.size == expected).then_some(staged))
}

struct FileOutcome {
    /// New document and the change-log sequence of its creation.
    document: Option<(String, u64)>,
    duplicate: Option<DuplicateItem>,
    folders_created: bool,
}

/// One file's catalog rows, in one transaction: blob (unless the bytes are known),
/// document in the Inbox, revision, import source, queued jobs, search row, change row.
#[allow(clippy::too_many_arguments)]
fn commit_file(
    tx: &Transaction,
    lib_id: &str,
    batch_id: &str,
    req: &ImportBatchRequest,
    c: &Candidate,
    path: &str,
    sha: &str,
    size: u64,
) -> Result<FileOutcome, FolioError> {
    let none = FileOutcome { document: None, duplicate: None, folders_created: false };
    if already_imported(tx, batch_id, path)? {
        return Ok(none); // a concurrent retry of this batch got here first
    }
    let now = now_ms();
    let filename = c.path.file_name().map_or_else(|| path.to_owned(), |n| n.to_string_lossy().into_owned());
    let modified = c.modified_ms;

    let blob: Option<String> = tx
        .query_row("SELECT id FROM blob WHERE library_id = ?1 AND sha256 = ?2", (lib_id, sha), |r| r.get(0))
        .optional()?;
    let mut duplicate = None;
    if let Some(blob) = &blob {
        // The bytes were just placed, so a copy marked missing is whole again.
        tx.execute("UPDATE blob SET missing_at = NULL WHERE id = ?1", [blob])?;
        if let Some((doc, rev)) = existing_document(tx, blob)? {
            let item = DuplicateItem { path: path.to_owned(), existing_document_id: doc };
            match req.on_duplicate {
                DuplicatePolicy::Skip => return Ok(FileOutcome { duplicate: Some(item), ..none }),
                DuplicatePolicy::AddSource => {
                    insert_source(tx, lib_id, &rev, batch_id, &filename, path, modified, now)?;
                    return Ok(FileOutcome { duplicate: Some(item), ..none });
                }
                DuplicatePolicy::KeepSeparate => duplicate = Some(item),
            }
        }
    }
    let blob_id = match blob {
        Some(b) => b,
        None => {
            let id = new_id("b");
            tx.execute(
                "INSERT INTO blob (id, library_id, sha256, size, media_type, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                (&id, lib_id, sha, size as i64, c.media_type, now),
            )?;
            id
        }
    };

    let (folder_id, folders_created) = match (&c.relative_folder, req.keep_subfolders) {
        (Some(rel), true) => ensure_folders(tx, lib_id, req.target_folder_id.clone(), rel)?,
        _ => (req.target_folder_id.clone(), false),
    };
    let title = c.path.file_stem().map_or_else(|| filename.clone(), |s| s.to_string_lossy().into_owned());
    let (doc, rev) = (new_id("d"), new_id("r"));
    tx.execute(
        "INSERT INTO document (id, library_id, title, added_at, folder_id, current_revision_id)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        (&doc, lib_id, &title, now, &folder_id, &rev),
    )?;
    tx.execute(
        "INSERT INTO revision (id, library_id, document_id, blob_id, original_filename, capture_source, import_batch_id, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, 'import', ?6, ?7)",
        (&rev, lib_id, &doc, &blob_id, &filename, batch_id, now),
    )?;
    insert_source(tx, lib_id, &rev, batch_id, &filename, path, modified, now)?;

    let media_type: String = tx.query_row("SELECT media_type FROM blob WHERE id = ?1", [&blob_id], |r| r.get(0))?;
    for (stage, ordinal) in initial_jobs(&media_type) {
        jobs::enqueue(tx, stage, &rev, ordinal, crate::extract::ENGINE_VERSION)?;
    }
    search::index_metadata(tx, std::slice::from_ref(&doc))?;
    tx.execute(
        "INSERT INTO change (library_id, group_id, mutation_id, entity_kind, entity_id, new_json, created_at)
         VALUES (?1, ?2, ?3, 'document', ?4, '{\"op\":\"import\"}', ?5)",
        (lib_id, batch_id, &req.idempotency_key, &doc, now),
    )?;
    let seq = tx.last_insert_rowid() as u64;
    Ok(FileOutcome { document: Some((doc, seq)), duplicate, folders_created })
}

#[allow(clippy::too_many_arguments)]
fn insert_source(
    tx: &Transaction,
    lib_id: &str,
    revision_id: &str,
    batch_id: &str,
    filename: &str,
    path: &str,
    modified: Option<i64>,
    now: i64,
) -> Result<(), FolioError> {
    tx.execute(
        "INSERT INTO import_source (id, library_id, revision_id, batch_id, original_filename, original_path, source_modified_at, imported_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
        (new_id("s"), lib_id, revision_id, batch_id, filename, path, modified, now),
    )?;
    Ok(())
}

/// The document an exact byte match points to: active before trashed, then oldest.
fn existing_document(c: &Connection, blob_id: &str) -> Result<Option<(String, String)>, FolioError> {
    Ok(c.query_row(
        "SELECT d.id, r.id FROM revision r JOIN document d ON d.id = r.document_id
         WHERE r.blob_id = ?1 ORDER BY d.trashed_at IS NOT NULL, d.added_at, d.id LIMIT 1",
        [blob_id],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )
    .optional()?)
}

/// Folder rows for `a/b/c` under `parent`, reusing same-named siblings (case-insensitive).
fn ensure_folders(
    tx: &Transaction,
    lib_id: &str,
    mut parent: Option<String>,
    rel: &str,
) -> Result<(Option<String>, bool), FolioError> {
    let mut created = false;
    for name in rel.split('/').filter(|n| !n.trim().is_empty()) {
        let found: Option<String> = tx
            .query_row(
                "SELECT id FROM folder WHERE library_id = ?1 AND coalesce(parent_id, '') = coalesce(?2, '')
                   AND name = ?3 COLLATE NOCASE",
                (lib_id, &parent, name),
                |r| r.get(0),
            )
            .optional()?;
        parent = Some(match found {
            Some(id) => id,
            None => {
                let id = new_id("f");
                tx.execute(
                    "INSERT INTO folder (id, library_id, parent_id, name, created_at) VALUES (?1, ?2, ?3, ?4, ?5)",
                    (&id, lib_id, &parent, name, now_ms()),
                )?;
                created = true;
                id
            }
        });
    }
    Ok((parent, created))
}

/// Work queued with a new revision. Unknown formats get none: stored, findable by metadata.
pub(crate) fn initial_jobs(media_type: &str) -> Vec<(JobStage, u32)> {
    if media_type == "application/pdf" || (media_type.starts_with("image/") && media_type != "image/heic") {
        vec![(JobStage::Thumbnail, 1), (JobStage::Extract, 0)]
    } else if media_type.starts_with("text/") {
        vec![(JobStage::Extract, 0)]
    } else {
        Vec::new() // HEIC and office adapters come later (plan §05)
    }
}

// ---------------------------------------------------------------------------
// Inspection
// ---------------------------------------------------------------------------

struct Candidate {
    path: PathBuf,
    relative_folder: Option<String>,
    size: u64,
    media_type: &'static str,
    modified_ms: Option<i64>,
}

#[derive(Default)]
struct Found {
    candidates: Vec<Candidate>,
    skipped: Vec<SkippedItem>,
}

/// Resolves selected files and folders into candidates, in a stable order. Links and
/// junctions are rejected (so walks cannot cycle), hidden items found inside a folder are
/// skipped, a path selected twice is seen once, and the library itself is never walked.
/// A folder's files get `relative_folder` starting with that folder's own name.
fn inspect(lib: &Library, paths: &[String]) -> Result<Found, FolioError> {
    let mut walk = Walk { root: fs::canonicalize(lib.root())?, seen: HashSet::new(), found: Found::default() };
    for p in paths {
        let path = std::path::absolute(p)?;
        walk.visit(&path, None, false);
    }
    Ok(walk.found)
}

struct Walk {
    root: PathBuf,
    seen: HashSet<PathBuf>,
    found: Found,
}

impl Walk {
    fn visit(&mut self, path: &Path, parent_rel: Option<&str>, inside_folder: bool) {
        let Ok(meta) = fs::symlink_metadata(path) else { return self.skip(path, SkipReason::Unreadable) };
        if meta.file_type().is_symlink() {
            return self.skip(path, SkipReason::Link); // symlinks and junctions alike
        }
        if inside_folder && is_hidden(path, &meta) {
            return self.skip(path, SkipReason::Hidden);
        }
        let Ok(canonical) = fs::canonicalize(path) else { return self.skip(path, SkipReason::Unreadable) };
        if canonical.starts_with(&self.root) || !self.seen.insert(canonical) {
            return; // the library's own files, or already visited
        }

        if meta.is_dir() {
            let rel = match (parent_rel, path.file_name()) {
                (Some(p), Some(n)) => Some(format!("{p}/{}", n.to_string_lossy())),
                (None, Some(n)) => Some(n.to_string_lossy().into_owned()),
                (p, None) => p.map(str::to_owned), // a drive root has no name
            };
            let Ok(entries) = fs::read_dir(path) else { return self.skip(path, SkipReason::Unreadable) };
            let mut children: Vec<PathBuf> = entries.filter_map(|e| e.ok().map(|e| e.path())).collect();
            children.sort();
            for child in children {
                self.visit(&child, rel.as_deref(), true);
            }
        } else if !meta.is_file() {
            self.skip(path, SkipReason::Unreadable); // devices, pipes
        } else if meta.len() == 0 {
            self.skip(path, SkipReason::Empty);
        } else if meta.len() > MAX_FILE_BYTES {
            self.skip(path, SkipReason::TooLarge);
        } else {
            let mut head = Vec::with_capacity(SNIFF_BYTES);
            let readable = File::open(path).and_then(|f| f.take(SNIFF_BYTES as u64).read_to_end(&mut head));
            if readable.is_err() {
                return self.skip(path, SkipReason::Unreadable);
            }
            let modified_ms = meta.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map(|d| d.as_millis() as i64);
            self.found.candidates.push(Candidate {
                path: path.to_owned(),
                relative_folder: parent_rel.map(str::to_owned),
                size: meta.len(),
                media_type: sniff(&head, path),
                modified_ms,
            });
        }
    }
}

impl Walk {
    fn skip(&mut self, path: &Path, reason: SkipReason) {
        self.found.skipped.push(skip(path, reason));
    }
}

fn is_hidden(path: &Path, meta: &Metadata) -> bool {
    let dotted = path.file_name().is_some_and(|n| n.to_string_lossy().starts_with('.'));
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const HIDDEN: u32 = 0x2;
        const SYSTEM: u32 = 0x4;
        dotted || meta.file_attributes() & (HIDDEN | SYSTEM) != 0
    }
    #[cfg(not(windows))]
    {
        let _ = meta;
        dotted
    }
}

/// Media type from the first bytes; the extension only picks between formats that share a
/// container (ZIP-based office files, Markdown vs plain text).
pub fn sniff(head: &[u8], path: &Path) -> &'static str {
    let ext = path.extension().map(|e| e.to_string_lossy().to_lowercase()).unwrap_or_default();
    if head.windows(5).any(|w| w == b"%PDF-") {
        "application/pdf" // the header may follow a little junk
    } else if head.starts_with(&[0xFF, 0xD8, 0xFF]) {
        "image/jpeg"
    } else if head.starts_with(b"\x89PNG\r\n\x1a\n") {
        "image/png"
    } else if head.starts_with(b"II*\0") || head.starts_with(b"MM\0*") {
        "image/tiff"
    } else if head.len() >= 12 && &head[4..8] == b"ftyp" && matches!(&head[8..12], b"heic" | b"heix" | b"mif1" | b"msf1") {
        "image/heic"
    } else if head.starts_with(b"PK\x03\x04") {
        match ext.as_str() {
            "docx" => "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
            "xlsx" => "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            "pptx" => "application/vnd.openxmlformats-officedocument.presentationml.presentation",
            _ => "application/zip",
        }
    } else if head.iter().all(|&b| b >= 0x20 || matches!(b, b'\t' | b'\n' | b'\r' | 0x0C)) {
        // No control bytes: UTF-8 or a legacy 8-bit encoding; extraction detects which.
        if matches!(ext.as_str(), "md" | "markdown") { "text/markdown" } else { "text/plain" }
    } else {
        "application/octet-stream"
    }
}

fn format_label(media_type: &str) -> &'static str {
    match media_type {
        "application/pdf" => "PDF",
        "image/jpeg" => "JPG",
        "image/png" => "PNG",
        "image/tiff" => "TIFF",
        "image/heic" => "HEIC",
        "text/markdown" => "MD",
        "text/plain" => "TXT",
        "application/zip" => "ZIP",
        m if m.ends_with(".document") => "DOCX",
        m if m.ends_with(".sheet") => "XLSX",
        m if m.ends_with(".presentation") => "PPTX",
        _ => "FILE",
    }
}

fn display(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

fn skip(path: &Path, reason: SkipReason) -> SkippedItem {
    SkippedItem { path: display(path), reason }
}
