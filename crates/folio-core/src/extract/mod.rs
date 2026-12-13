//! Extraction (track B): page count and sizes, native text with positions, OCR only where
//! usable text is missing, and page rendering. Parsing runs in isolated worker processes
//! (`folio-worker`, see `worker.rs`); their output is validated here before it is written.
//!
//! Outcomes that retrying cannot fix (locked, broken, unreadable scan, OCR engine missing)
//! are recorded as failed `job` rows with `engine_version = FLAG_ENGINE`, which
//! `db::load_documents` surfaces as document flags; the extraction itself returns `Ok`.
//! Transient trouble (worker crash, timeout, database) returns `Err` so the job retries.

mod ocr;
mod worker;

use std::io::{BufRead, BufReader, Read, Write};
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::time::{Duration, Instant};

use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};

use crate::contract::{DocumentRecord, FolioEvent, GetPageRequest, PageView, Rect, ScaleBucket, TextBox, UnlockRequest};
use crate::db::{Library, enum_to_sql, load_documents, new_id, now_ms};
use crate::error::FolioError;
use crate::{settings, store};

#[doc(hidden)]
pub use worker::worker_main;
pub(crate) use ocr::{AUTO as OCR_AUTO, LATIN as OCR_LATIN, script_for_language};

/// Keys page rows and cached renders; bump when output changes.
pub const ENGINE_VERSION: &str = "b2-pdfium8179-ppocrv5";
/// `job.engine_version` of the rows that carry extraction outcomes as document flags.
// ponytail: flags ride on failed job rows because the schema routes flags through
// `job.error_class`; a dedicated flag column would stop them counting as failed jobs.
pub const FLAG_ENGINE: &str = "extract-flag";
/// Flag-row class kept after a password-protected PDF was extracted with its password, so
/// the revision stays known as locked. Not a document flag by itself: the host shows
/// `NeedsPassword` for it whenever it holds no session password.
pub const ENCRYPTED: &str = "encrypted";

// Caps on untrusted input and on what the worker may send back.
const MAX_INPUT_BYTES: u64 = 512 << 20;
const MAX_TEXT_INPUT_BYTES: u64 = 32 << 20;
const MAX_PAGES: usize = 10_000;
const MAX_PAGE_PT: f64 = 100_000.0;
const MAX_ASPECT: f64 = 200.0;
const MAX_WORDS: usize = 50_000;
const MAX_WORD_BYTES: usize = 512;
const MAX_PAGE_TEXT_BYTES: usize = 1 << 20;
const MAX_MESSAGE_BYTES: u64 = 16 << 20;
const MAX_PNG_BYTES: u64 = 64 << 20;
/// Render height cap as a multiple of the bucket width (very tall supermarket receipts).
const MAX_RENDER_ASPECT: u32 = 25;
/// Longest the worker may stay silent: one OCR page, or one render.
const PAGE_TIMEOUT: Duration = Duration::from_secs(120);
const RENDER_TIMEOUT: Duration = Duration::from_secs(60);

// ---------------------------------------------------------------------------
// Worker protocol: one JSON request on stdin, JSON lines on stdout.
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
enum Kind {
    Pdf,
    Image,
    Text,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", rename_all_fields = "camelCase")]
enum Request {
    /// `script`: the Paddle OCR script (`ocr::SCRIPTS` name, or `ocr::AUTO` to detect it);
    /// absent reads Latin.
    Extract {
        path: PathBuf,
        kind: Kind,
        password: Option<Secret>,
        ocr_langs: Vec<String>,
        #[serde(default)]
        script: Option<String>,
    },
    Render { path: PathBuf, kind: Kind, password: Option<Secret>, page: u32, width: u32, max_height: u32, out: PathBuf },
}

/// A document password on its way to the worker: a plain string on the wire, redacted in
/// `Debug`, never written to disk, logs or errors.
#[derive(Serialize, Deserialize)]
#[serde(transparent)]
struct Secret(String);

impl std::fmt::Debug for Secret {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("<redacted>")
    }
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase", rename_all_fields = "camelCase")]
enum Msg {
    /// Page sizes in points; `[0, 0]` for text without geometry.
    Doc { sizes: Vec<[f64; 2]> },
    Page(PageOut),
    Rendered { width: u32, height: u32 },
    Fail { class: Fail, message: String },
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
enum Fail {
    NeedsPassword,
    PreviewUnavailable,
}

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PageOut {
    n: u32,
    /// Words came from OCR rather than the text layer.
    ocr: bool,
    /// OCR was needed but no engine could be run.
    ocr_missing: bool,
    words: Vec<Word>,
    /// Plain text without positions (TXT and Markdown).
    text: Option<String>,
    /// The Paddle script model that read an OCR page.
    #[serde(default)]
    script: Option<String>,
}

/// One word in reading order. `r` is x, y, w, h as fractions of the page, origin top-left;
/// `c` is OCR confidence 0..1; `nl` starts a new line.
#[derive(Debug, Serialize, Deserialize)]
struct Word {
    t: String,
    r: [f64; 4],
    c: Option<f64>,
    nl: bool,
}

/// Page sizes the worker reports and the host accepts.
fn page_size_ok(w: f64, h: f64) -> bool {
    (1.0..=MAX_PAGE_PT).contains(&w) && (1.0..=MAX_PAGE_PT).contains(&h) && w.max(h) / w.min(h) <= MAX_ASPECT
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/// Job handler: writes `page` and `text_span` rows and `revision.page_count`, one page per
/// transaction as the worker delivers them. `page_fts` follows through triggers. Keeps rows
/// from `text_correction`, and never replaces a page's text with an empty result.
pub fn extract_revision(lib: &Library, revision_id: &str) -> Result<(), FolioError> {
    extract(lib, revision_id, None)
}

/// `extract_revision` for an encrypted PDF. The password goes to the worker over a pipe
/// and is never stored.
pub fn extract_revision_with_password(lib: &Library, revision_id: &str, password: &str) -> Result<(), FolioError> {
    extract(lib, revision_id, Some(password))
}

/// `unlockDocument`: extracts the document's current revision with `req.password` and
/// returns the record, whose flags show whether it worked (`NeedsPassword` stays on a wrong
/// password). The password is never stored or logged.
pub fn unlock_document(lib: &Library, req: UnlockRequest) -> Result<DocumentRecord, FolioError> {
    let revision: String = lib.read(|c| {
        c.query_row("SELECT current_revision_id FROM document WHERE id = ?1", [&req.document_id], |r| r.get(0))
            .optional()?
            .ok_or_else(|| FolioError::NotFound(format!("document {}", req.document_id)))
    })?;
    extract_revision_with_password(lib, &revision, &req.password)?;
    let (mut docs, seq) = lib.read(|c| {
        let seq: i64 = c.query_row("SELECT coalesce(max(seq), 0) FROM change", [], |r| r.get(0))?;
        Ok((load_documents(c, std::slice::from_ref(&req.document_id))?, seq))
    })?;
    // Flags, page count and text just changed: open views of this document must reload.
    lib.emit(FolioEvent::DocumentsChanged { seq: seq as u64, document_ids: vec![req.document_id] });
    Ok(docs.remove(0))
}

/// Page size, text boxes and highlight rectangles for `req.highlight`. `image_url` is
/// filled by the host, which serves `render_page` output.
pub fn get_page(lib: &Library, req: GetPageRequest) -> Result<PageView, FolioError> {
    lib.read(|c| {
        let row = c
            .query_row(
                "SELECT id, width_pt, height_pt, text FROM page WHERE revision_id = ?1 AND ordinal = ?2",
                params![req.revision_id, req.page],
                |r| Ok((r.get::<_, i64>(0)?, r.get::<_, Option<f64>>(1)?, r.get::<_, Option<f64>>(2)?, r.get::<_, String>(3)?)),
            )
            .optional()?;
        let Some((page_id, width, height, text)) = row else {
            return Err(FolioError::NotFound(format!("page {} of {} is not extracted", req.page, req.revision_id)));
        };
        let (media, filename): (String, String) = c.query_row(
            "SELECT b.media_type, r.original_filename FROM revision r JOIN blob b ON b.id = r.blob_id WHERE r.id = ?1",
            [&req.revision_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        let plain = matches!(kind_of(&media, &filename), Some(Kind::Text));
        let mut stmt = c.prepare_cached(
            "SELECT start_offset, end_offset, x, y, w, h FROM text_span
             WHERE page_id = ?1 AND x IS NOT NULL ORDER BY start_offset",
        )?;
        let spans: Vec<(usize, usize, Rect)> = stmt
            .query_map([page_id], |r| {
                Ok((
                    r.get::<_, i64>(0)? as usize,
                    r.get::<_, i64>(1)? as usize,
                    Rect { x: r.get(2)?, y: r.get(3)?, w: r.get(4)?, h: r.get(5)? },
                ))
            })?
            .collect::<Result<_, _>>()?;
        let highlights = req.highlight.as_deref().map_or_else(Vec::new, |q| highlight_rects(&text, &spans, q));
        let text_boxes = spans
            .into_iter()
            .filter_map(|(s, e, rect)| Some(TextBox { text: text.get(s..e)?.to_owned(), rect }))
            .collect();
        let extracted_text = (!plain && !text.trim().is_empty()).then_some(text.clone());
        Ok(PageView {
            revision_id: req.revision_id,
            page: req.page,
            image_url: None,
            width: width.unwrap_or(0.0),
            height: height.unwrap_or(0.0),
            text_boxes,
            highlights,
            text: plain.then_some(text),
            extracted_text,
        })
    })
}

/// PNG bytes of one page at a scale bucket, cached as an `artifact` under
/// `<library>/cache/`. Formats without a page image fail with `Unsupported`.
pub fn render_page(lib: &Library, revision_id: &str, page: u32, scale: ScaleBucket) -> Result<Vec<u8>, FolioError> {
    render(lib, revision_id, page, scale, None)
}

/// `render_page` for a password-protected PDF. Renders through the worker every time and
/// caches nothing, so no page image of a locked file outlives the session that holds its
/// password; a wrong password is `NeedsPassword`.
// ponytail: one worker start per page view of an unlocked PDF; cache in memory per session
// if that is noticeably slow.
pub fn render_page_with_password(
    lib: &Library,
    revision_id: &str,
    page: u32,
    scale: ScaleBucket,
    password: &str,
) -> Result<Vec<u8>, FolioError> {
    render(lib, revision_id, page, scale, Some(password))
}

fn render(lib: &Library, revision_id: &str, page: u32, scale: ScaleBucket, password: Option<&str>) -> Result<Vec<u8>, FolioError> {
    if page == 0 {
        return Err(FolioError::Invalid("pages are one-based".into()));
    }
    let src = source(lib, revision_id)?;
    // The ID becomes a path component below.
    if !store::valid_id(revision_id, "r") {
        return Err(FolioError::Invalid("malformed revision id".into()));
    }
    let kind = match src.kind {
        Some(k @ (Kind::Pdf | Kind::Image)) => k,
        _ => return Err(FolioError::Unsupported("this format has no page image".into())),
    };
    if src.page_count.is_some_and(|n| page > n) {
        return Err(FolioError::NotFound(format!("page {page} of {revision_id}")));
    }
    let scale_name = enum_to_sql(&scale)?;
    let width = match scale {
        ScaleBucket::Thumb => 200,
        ScaleBucket::X1 => 1000,
        ScaleBucket::X2 => 2000,
    };
    let max_height = width * MAX_RENDER_ASPECT;
    let cache = lib.root().join("cache");

    // The cache path is always computed here, never read from `artifact.path` (stored data).
    let rel = format!("pages/{revision_id}/{page}-{scale_name}-{ENGINE_VERSION}-r2.png");
    let path = cache.join(&rel);
    // Renders with a password never come from (or go to) the cache. A missing or damaged
    // cache file is simply rendered again.
    if password.is_none()
        && let Ok(bytes) = std::fs::read(&path)
        && png_size(&bytes).is_some()
    {
        return Ok(bytes);
    }
    std::fs::create_dir_all(path.parent().expect("has a parent"))?;
    let tmp = path.with_extension(format!("{}.tmp", new_id("w")));
    let (blob, _) = blob_file(lib, revision_id)?;
    let req = Request::Render { path: blob, kind, password: password.map(|p| Secret(p.into())), page, width, max_height, out: tmp.clone() };
    let mut outcome = None;
    let ran = run_worker(&req, RENDER_TIMEOUT, |msg| {
        match msg {
            Msg::Rendered { width, height } if outcome.is_none() => outcome = Some(Ok((width, height))),
            Msg::Fail { class, message } if outcome.is_none() => outcome = Some(Err((class, message))),
            other => return Err(unexpected(&other)),
        }
        Ok(())
    });
    let result = ran.and_then(|()| match outcome {
        Some(Ok(dims)) => accept_png(&tmp, dims, width, max_height),
        Some(Err((Fail::NeedsPassword, m))) => Err(FolioError::NeedsPassword(m)),
        Some(Err((Fail::PreviewUnavailable, m))) => Err(FolioError::Unsupported(format!("preview unavailable: {m}"))),
        None => Err(FolioError::Internal("worker finished without a result".into())),
    });
    let bytes = match result {
        Ok(bytes) => bytes,
        Err(e) => {
            let _ = std::fs::remove_file(&tmp);
            return Err(e);
        }
    };
    if password.is_some() {
        std::fs::remove_file(&tmp)?;
        return Ok(bytes);
    }
    std::fs::rename(&tmp, &path)?;
    lib.write(|tx| {
        tx.execute(
            "INSERT INTO artifact (revision_id, ordinal, kind, scale, engine_version, path, created_at)
             VALUES (?1, ?2, 'page', ?3, ?4, ?5, ?6)
             ON CONFLICT (revision_id, ordinal, kind, scale, engine_version)
             DO UPDATE SET path = excluded.path, created_at = excluded.created_at",
            params![revision_id, page, scale_name, ENGINE_VERSION, rel, now_ms()],
        )?;
        Ok(())
    })?;
    Ok(bytes)
}

// ---------------------------------------------------------------------------
// Extraction
// ---------------------------------------------------------------------------

struct Source {
    kind: Option<Kind>,
    page_count: Option<u32>,
}

fn source(lib: &Library, revision_id: &str) -> Result<Source, FolioError> {
    let row = lib.read(|c| {
        Ok(c.query_row(
            "SELECT b.media_type, r.original_filename, r.page_count
             FROM revision r JOIN blob b ON b.id = r.blob_id WHERE r.id = ?1",
            [revision_id],
            |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get(2)?)),
        )
        .optional()?)
    })?;
    let Some((media_type, filename, page_count)) = row else {
        return Err(FolioError::NotFound(format!("revision {revision_id}")));
    };
    Ok(Source { kind: kind_of(&media_type, &filename), page_count })
}

/// Path and size of the managed bytes; `NotFound` when they are missing.
fn blob_file(lib: &Library, revision_id: &str) -> Result<(PathBuf, u64), FolioError> {
    let path = store::blob_path(lib, revision_id)?;
    let size = std::fs::metadata(&path)
        .map_err(|e| FolioError::NotFound(format!("original bytes of {revision_id}: {e}")))?
        .len();
    Ok((path, size))
}

fn kind_of(media_type: &str, filename: &str) -> Option<Kind> {
    let ext = filename.rsplit_once('.').map(|(_, e)| e.to_ascii_lowercase()).unwrap_or_default();
    match (media_type, ext.as_str()) {
        ("application/pdf", _) | (_, "pdf") => Some(Kind::Pdf),
        ("image/jpeg" | "image/png" | "image/tiff", _) | (_, "jpg" | "jpeg" | "png" | "tif" | "tiff") => Some(Kind::Image),
        ("text/plain" | "text/markdown", _) | (_, "txt" | "md" | "markdown") => Some(Kind::Text),
        _ => None,
    }
}

/// A flag row: stage, page ordinal (0 = whole revision), class, message.
type Flag = (&'static str, u32, &'static str, String);

fn extract(lib: &Library, revision_id: &str, password: Option<&str>) -> Result<(), FolioError> {
    let src = source(lib, revision_id)?;
    let Some(kind) = src.kind else {
        // Unknown formats stay usable by metadata: no pages, nothing to flag.
        return lib.write(|tx| {
            tx.execute("UPDATE revision SET page_count = 0 WHERE id = ?1 AND page_count IS NULL", [revision_id])?;
            replace_flags(tx, lib.id(), revision_id, &[])
        });
    };
    let (path, size) = blob_file(lib, revision_id)?;
    let cap = if kind == Kind::Text { MAX_TEXT_INPUT_BYTES } else { MAX_INPUT_BYTES };
    if size > cap {
        let flag = ("extract", 0, "previewUnavailable", format!("file is larger than {} MiB", cap >> 20));
        return lib.write(|tx| replace_flags(tx, lib.id(), revision_id, &[flag]));
    }

    // Only Apple Vision reads these; the Latin Paddle model covers every Latin language.
    // Library OCR reads Latin; `script: Some(ocr::AUTO)` would detect other scripts as
    // receipts do (`extract_file_text`).
    let ocr_langs = settings::get(lib)?.ocr_languages;
    // A password only marks the file as locked if it was found locked before.
    let locked = password.is_some()
        && lib.read(|c| {
            Ok(c.query_row(
                "SELECT EXISTS (SELECT 1 FROM job WHERE revision_id = ?1 AND engine_version = ?2
                                  AND error_class IN ('needsPassword', ?3))",
                params![revision_id, FLAG_ENGINE, ENCRYPTED],
                |r| r.get(0),
            )?)
        })?;
    let req = Request::Extract {
        path,
        kind,
        password: password.map(|p| Secret(p.into())),
        ocr_langs,
        script: None,
    };
    let mut sizes: Vec<[f64; 2]> = Vec::new();
    let mut seen: Vec<bool> = Vec::new();
    let mut flags: Vec<Flag> = Vec::new();
    let mut failed = None;
    let (mut ocr_pages, mut readable_ocr_pages) = (0, 0);
    run_worker(&req, PAGE_TIMEOUT, |msg| match msg {
        Msg::Doc { sizes: s } if sizes.is_empty() && failed.is_none() => {
            let text_only = kind == Kind::Text && s == [[0.0, 0.0]];
            if s.is_empty() || s.len() > MAX_PAGES || !(text_only || s.iter().all(|&[w, h]| page_size_ok(w, h))) {
                return Err(FolioError::Internal("worker reported an invalid page list".into()));
            }
            lib.write(|tx| {
                tx.execute("UPDATE revision SET page_count = ?2 WHERE id = ?1", params![revision_id, s.len() as i64])?;
                Ok(())
            })?;
            seen = vec![false; s.len()];
            sizes = s;
            Ok(())
        }
        Msg::Page(p) => {
            let i = (p.n as usize).wrapping_sub(1);
            if seen.get(i) != Some(&false) {
                return Err(FolioError::Internal(format!("worker sent unexpected page {}", p.n)));
            }
            seen[i] = true;
            let (text, spans) = assemble(&p)?;
            if p.ocr {
                ocr_pages += 1;
                if readable(&spans) {
                    readable_ocr_pages += 1;
                }
            }
            if p.ocr_missing {
                flags.push(("ocr", p.n, "unsupported", "OCR engine unavailable (models or ONNX Runtime missing); re-run once installed".into()));
            }
            let [w, h] = sizes[i];
            lib.write(|tx| write_page(tx, revision_id, &p, (w, h), &text, &spans))
        }
        Msg::Fail { class, message } if sizes.is_empty() && failed.is_none() => {
            failed = Some((class, message));
            Ok(())
        }
        other => Err(unexpected(&other)),
    })?;

    if let Some((class, message)) = failed {
        // Earlier text, if any, stays.
        let class = match class {
            Fail::NeedsPassword => "needsPassword",
            Fail::PreviewUnavailable => "previewUnavailable",
        };
        return lib.write(|tx| replace_flags(tx, lib.id(), revision_id, &[("extract", 0, class, message)]));
    }
    if seen.is_empty() || seen.contains(&false) {
        return Err(FolioError::Internal("worker finished without every page".into()));
    }
    if ocr_pages > 0 && readable_ocr_pages == 0 {
        flags.push(("ocr", 0, "poorScan", "OCR found no readable text".into()));
    }
    if locked {
        flags.push(("extract", 0, ENCRYPTED, "opens with a password".into()));
    }
    lib.write(|tx| {
        tx.execute("DELETE FROM page WHERE revision_id = ?1 AND ordinal > ?2", params![revision_id, sizes.len() as i64])?;
        replace_flags(tx, lib.id(), revision_id, &flags)
    })
}

/// An extracted word: byte range in the page text, optional rectangle, OCR confidence.
struct Span {
    start: usize,
    end: usize,
    rect: Option<Rect>,
    conf: Option<f64>,
}

/// Validates one page from the worker and joins its words into the page text.
fn assemble(p: &PageOut) -> Result<(String, Vec<Span>), FolioError> {
    if p.words.len() > MAX_WORDS || (p.text.is_some() && !p.words.is_empty()) {
        return Err(FolioError::Internal(format!("worker sent a malformed page {}", p.n)));
    }
    if let Some(t) = &p.text {
        let mut text = clean(t, true);
        truncate(&mut text, MAX_PAGE_TEXT_BYTES);
        return Ok((text, Vec::new()));
    }
    let mut text = String::new();
    let mut spans = Vec::new();
    for w in &p.words {
        let mut t = clean(&w.t, false);
        truncate(&mut t, MAX_WORD_BYTES);
        if t.is_empty() {
            continue;
        }
        if text.len() + t.len() + 1 > MAX_PAGE_TEXT_BYTES {
            break; // ponytail: overlong pages are cut; split into sections if real files hit this
        }
        if !text.is_empty() {
            text.push(if w.nl { '\n' } else { ' ' });
        }
        let start = text.len();
        text.push_str(&t);
        spans.push(Span {
            start,
            end: text.len(),
            rect: valid_rect(w.r),
            conf: w.c.filter(|c| (0.0..=1.0).contains(c)),
        });
    }
    Ok((text, spans))
}

/// Drops control characters; keeps line breaks and tabs only in plain text.
fn clean(s: &str, keep_breaks: bool) -> String {
    let s = if keep_breaks { s.replace("\r\n", "\n").replace('\r', "\n") } else { s.to_owned() };
    s.chars()
        .filter(|&c| !c.is_control() || (keep_breaks && (c == '\n' || c == '\t')))
        .filter(|&c| keep_breaks || !c.is_whitespace())
        .collect()
}

fn truncate(s: &mut String, max: usize) {
    if s.len() > max {
        let mut end = max;
        while !s.is_char_boundary(end) {
            end -= 1;
        }
        s.truncate(end);
    }
}

/// A word box inside the page, clamped for rounding; anything else loses its rectangle.
fn valid_rect([x, y, w, h]: [f64; 4]) -> Option<Rect> {
    const SLACK: f64 = 0.01;
    let ok = [x, y, w, h].iter().all(|v| v.is_finite())
        && w >= 0.0
        && h >= 0.0
        && x >= -SLACK
        && y >= -SLACK
        && x + w <= 1.0 + SLACK
        && y + h <= 1.0 + SLACK;
    ok.then(|| {
        let (x, y) = (x.clamp(0.0, 1.0), y.clamp(0.0, 1.0));
        Rect { x, y, w: w.min(1.0 - x), h: h.min(1.0 - y) }
    })
}

/// An OCR page counts as read when it has a few words at reasonable confidence.
fn readable(spans: &[Span]) -> bool {
    let confs: Vec<f64> = spans.iter().filter_map(|s| s.conf).collect();
    confs.len() >= 3 && confs.iter().sum::<f64>() / confs.len() as f64 >= 0.5
}

fn write_page(
    tx: &Connection,
    revision_id: &str,
    p: &PageOut,
    (w, h): (f64, f64),
    text: &str,
    spans: &[Span],
) -> Result<(), FolioError> {
    let size = |v: f64| (v > 0.0).then_some(v);
    let old: Option<(i64, String)> = tx
        .query_row(
            "SELECT id, text FROM page WHERE revision_id = ?1 AND ordinal = ?2",
            params![revision_id, p.n],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    if let Some((id, old_text)) = &old {
        if text.trim().is_empty() && !old_text.trim().is_empty() {
            // A pass that found nothing (OCR missing, worse engine) keeps the earlier text.
            tx.execute("UPDATE page SET width_pt = ?2, height_pt = ?3 WHERE id = ?1", params![id, size(w), size(h)])?;
            return Ok(());
        }
    }
    let origin = match (p.ocr, text.is_empty()) {
        (_, true) => "none",
        (true, false) => "ocr",
        (false, false) => "native",
    };
    let confs: Vec<f64> = spans.iter().filter_map(|s| s.conf).collect();
    let confidence = (!confs.is_empty()).then(|| confs.iter().sum::<f64>() / confs.len() as f64);
    // ponytail: no per-page language; neither engine reports one. Add detection if
    // search ever needs per-language tokenising.
    let language: Option<&str> = None;
    let page_id: i64 = tx.query_row(
        "INSERT INTO page (revision_id, ordinal, width_pt, height_pt, text_origin, language, confidence, text, engine_version)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
         ON CONFLICT (revision_id, ordinal) DO UPDATE SET
           width_pt = excluded.width_pt, height_pt = excluded.height_pt, text_origin = excluded.text_origin,
           language = excluded.language, confidence = excluded.confidence, text = excluded.text,
           engine_version = excluded.engine_version
         RETURNING id",
        params![revision_id, p.n, size(w), size(h), origin, language, confidence, text, ENGINE_VERSION],
        |r| r.get(0),
    )?;
    tx.execute("DELETE FROM text_span WHERE page_id = ?1", [page_id])?;
    let mut insert = tx.prepare_cached(
        "INSERT INTO text_span (page_id, start_offset, end_offset, x, y, w, h, origin, confidence)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
    )?;
    let span_origin = if p.ocr { "ocr" } else { "native" };
    for s in spans {
        let r = s.rect.as_ref();
        insert.execute(params![
            page_id,
            s.start as i64,
            s.end as i64,
            r.map(|r| r.x),
            r.map(|r| r.y),
            r.map(|r| r.w),
            r.map(|r| r.h),
            span_origin,
            s.conf,
        ])?;
    }
    Ok(())
}

/// Replaces this revision's extraction flags with `flags`.
fn replace_flags(tx: &Connection, library_id: &str, revision_id: &str, flags: &[Flag]) -> Result<(), FolioError> {
    tx.execute("DELETE FROM job WHERE revision_id = ?1 AND engine_version = ?2", params![revision_id, FLAG_ENGINE])?;
    let now = now_ms();
    for (stage, ordinal, class, message) in flags {
        tx.execute(
            "INSERT INTO job (library_id, stage, revision_id, ordinal, engine_version, state, error_class, error_message, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, 'failed', ?6, ?7, ?8, ?8)",
            params![library_id, stage, revision_id, ordinal, FLAG_ENGINE, class, message, now],
        )?;
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Running the worker
// ---------------------------------------------------------------------------

fn unexpected(msg: &Msg) -> FolioError {
    let kind = match msg {
        Msg::Doc { .. } => "doc",
        Msg::Page(_) => "page",
        Msg::Rendered { .. } => "rendered",
        Msg::Fail { .. } => "fail",
    };
    FolioError::Internal(format!("worker sent an unexpected {kind} message"))
}

/// `folio-worker`: `FOLIO_WORKER`, else next to the running executable; debug builds also
/// look one directory up (where `cargo test` puts it). Release builds never look above
/// the install directory, which other users may be able to write.
fn worker_exe() -> Result<PathBuf, FolioError> {
    if let Some(p) = std::env::var_os("FOLIO_WORKER") {
        return Ok(p.into());
    }
    let name = format!("folio-worker{}", std::env::consts::EXE_SUFFIX);
    let exe = std::env::current_exe()?;
    exe.ancestors()
        .skip(1)
        .take(if cfg!(debug_assertions) { 2 } else { 1 })
        .map(|d| d.join(&name))
        .find(|p| p.is_file())
        .ok_or_else(|| FolioError::Internal("folio-worker not found next to the executable".into()))
}

/// The worker command for extraction and scans: piped stdin/stdout, no stderr, and its own
/// directory as working directory (not wherever the host was started, which DLL and file
/// lookups would otherwise search).
pub(crate) fn worker_command() -> Result<Command, FolioError> {
    let exe = worker_exe()?;
    let mut cmd = Command::new(&exe);
    if let Some(dir) = exe.parent().filter(|d| !d.as_os_str().is_empty()) {
        cmd.current_dir(dir);
    }
    cmd.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null());
    Ok(cmd)
}

/// Spawns `cmd` so that it dies with this process: on Windows the child joins a job object
/// that kills its members when the last handle to it (held until exit) closes, so a crashed
/// or killed host leaves no worker behind.
pub(crate) fn spawn_child(cmd: &mut Command) -> std::io::Result<std::process::Child> {
    // The worker is a console program and the desktop host is not: without this flag Windows
    // opens a console window for every document processed.
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    let child = cmd.spawn()?;
    #[cfg(windows)]
    kill_with_host(&child);
    Ok(child)
}

// ponytail: Windows only; on macOS a worker outlives a crashed host until its own timeout
// ends it. Add a parent-death pipe check with the macOS build.
#[cfg(windows)]
fn kill_with_host(child: &std::process::Child) {
    use std::os::windows::io::AsRawHandle;
    use std::sync::OnceLock;
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JobObjectExtendedLimitInformation, SetInformationJobObject,
    };
    // The handle is deliberately never closed: the OS closes it when this process ends.
    static JOB: OnceLock<Option<usize>> = OnceLock::new();
    let job = JOB.get_or_init(|| {
        // SAFETY: plain Win32 calls with a valid, correctly sized limit struct.
        unsafe {
            let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
            if job.is_null() {
                return None;
            }
            let mut info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            let size = std::mem::size_of_val(&info) as u32;
            let ok = SetInformationJobObject(job, JobObjectExtendedLimitInformation, (&raw const info).cast(), size);
            (ok != 0).then_some(job as usize)
        }
    });
    if let Some(job) = *job {
        // SAFETY: `job` stays open for the life of the process; the child handle is live.
        // A failure leaves the child unassigned; its idle timeout still ends it.
        unsafe { AssignProcessToJobObject(job as _, child.as_raw_handle() as _) };
    }
}

/// Runs one worker for `req`, handing each message to `on_msg`. The worker must speak at
/// least every `idle` and exit cleanly; a crash, hang, oversized or malformed message, or
/// an `on_msg` error kills it and becomes an error.
// ponytail: a child process with a kill-on-close job is the only isolation; add memory/CPU
// caps on the job and an OS sandbox per plan §09.
fn run_worker(req: &Request, idle: Duration, on_msg: impl FnMut(Msg) -> Result<(), FolioError>) -> Result<(), FolioError> {
    run_process(worker_command()?, &serde_json::to_vec(req)?, idle, on_msg)
}

fn run_process(
    mut cmd: Command,
    input: &[u8],
    idle: Duration,
    mut on_msg: impl FnMut(Msg) -> Result<(), FolioError>,
) -> Result<(), FolioError> {
    let mut child = spawn_child(cmd.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null()))
        .map_err(|e| FolioError::Internal(format!("cannot start extraction worker: {e}")))?;
    let stdout = child.stdout.take().expect("piped");
    let (tx, rx) = mpsc::channel::<Result<Vec<u8>, String>>();
    std::thread::spawn(move || {
        let mut reader = BufReader::new(stdout);
        loop {
            let mut line = Vec::new();
            let got = reader.by_ref().take(MAX_MESSAGE_BYTES).read_until(b'\n', &mut line);
            let item = match got {
                Ok(0) => break,
                Ok(_) if line.last() == Some(&b'\n') => Ok(line),
                Ok(_) => Err("worker sent an oversized or truncated message".to_owned()),
                Err(e) => Err(format!("reading worker output: {e}")),
            };
            let stop = item.is_err();
            if tx.send(item).is_err() || stop {
                break;
            }
        }
    });

    let mut stdin = child.stdin.take().expect("piped");
    let talk = (|| {
        // The request fits in the pipe buffer; closing stdin starts the work.
        stdin
            .write_all(input)
            .map_err(|e| FolioError::Internal(format!("worker did not take its request: {e}")))?;
        drop(stdin);
        loop {
            match rx.recv_timeout(idle) {
                Ok(Ok(line)) => {
                    let msg = serde_json::from_slice(&line)
                        .map_err(|e| FolioError::Internal(format!("worker sent malformed output: {e}")))?;
                    on_msg(msg)?;
                }
                Ok(Err(e)) => return Err(FolioError::Internal(e)),
                Err(RecvTimeoutError::Timeout) => {
                    return Err(FolioError::Internal(format!("worker timed out after {}s", idle.as_secs())));
                }
                Err(RecvTimeoutError::Disconnected) => return Ok(()),
            }
        }
    })();
    if talk.is_err() {
        let _ = child.kill();
        let _ = child.wait();
        return talk;
    }
    // Output ended; the process should be gone or about to be.
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        match child.try_wait()? {
            Some(status) if status.success() => return Ok(()),
            Some(status) => return Err(FolioError::Internal(format!("extraction worker failed ({status})"))),
            None if Instant::now() > deadline => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(FolioError::Internal("worker did not exit".into()));
            }
            None => std::thread::sleep(Duration::from_millis(10)),
        }
    }
}

/// Reads and checks a PNG the worker wrote: size, signature, and the dimensions it claimed.
fn accept_png(path: &PathBuf, claimed: (u32, u32), max_w: u32, max_h: u32) -> Result<Vec<u8>, FolioError> {
    if std::fs::metadata(path)?.len() > MAX_PNG_BYTES {
        return Err(FolioError::Internal("rendered page is too large".into()));
    }
    let bytes = std::fs::read(path)?;
    match png_size(&bytes) {
        Some((w, h)) if (w, h) == claimed && (1..=max_w).contains(&w) && (1..=max_h).contains(&h) => Ok(bytes),
        _ => Err(FolioError::Internal("worker wrote an invalid page image".into())),
    }
}

/// Runs the sandboxed extraction/OCR worker on a standalone file path (used before import,
/// e.g. receipt scanning) and returns the extracted pages joined by blank lines, with the OCR
/// script model of the first OCR page. `script` as in `Request::Extract`.
pub(crate) fn extract_file_text(
    lib: &Library,
    path: &std::path::Path,
    media_type: &str,
    script: Option<&str>,
) -> Result<(String, Option<String>), FolioError> {
    let name = path.file_name().map_or_else(String::new, |n| n.to_string_lossy().into_owned());
    let kind = match kind_of(media_type, &name) {
        Some(k @ (Kind::Pdf | Kind::Image)) => k,
        _ => return Err(FolioError::Unsupported("only image or PDF receipts can be scanned".into())),
    };
    let ocr_langs = settings::get(lib)?.ocr_languages;
    let req = Request::Extract { path: path.to_path_buf(), kind, password: None, ocr_langs, script: script.map(str::to_owned) };
    let mut pages: Vec<(u32, String)> = Vec::new();
    let mut read_as: Option<(u32, String)> = None;
    let mut failed: Option<(Fail, String)> = None;
    run_worker(&req, PAGE_TIMEOUT, |msg| match msg {
        Msg::Doc { .. } => Ok(()),
        Msg::Page(p) => {
            let (text, _) = assemble(&p)?;
            // Only a known script name is passed on: it reaches the UI.
            if let Some(s) = p.script.as_deref().filter(|s| ocr::SCRIPTS.iter().any(|k| k.0 == *s))
                && read_as.as_ref().is_none_or(|(n, _)| p.n < *n)
            {
                read_as = Some((p.n, s.to_owned()));
            }
            pages.push((p.n, text));
            Ok(())
        }
        Msg::Fail { class, message } => {
            failed = Some((class, message));
            Ok(())
        }
        other => Err(unexpected(&other)),
    })?;
    if let Some((class, message)) = failed {
        return Err(match class {
            Fail::NeedsPassword => FolioError::NeedsPassword(message),
            Fail::PreviewUnavailable => FolioError::Unsupported(message),
        });
    }
    pages.sort_by_key(|(n, _)| *n);
    let text = pages.into_iter().map(|(_, t)| t).filter(|t| !t.trim().is_empty()).collect::<Vec<_>>().join("\n\n");
    Ok((text, read_as.map(|(_, s)| s)))
}

/// Width and height from a PNG's IHDR chunk.
pub(crate) fn png_size(b: &[u8]) -> Option<(u32, u32)> {
    let ok = b.len() > 24 && b.starts_with(b"\x89PNG\r\n\x1a\n") && &b[12..16] == b"IHDR";
    ok.then(|| {
        let be = |i: usize| u32::from_be_bytes([b[i], b[i + 1], b[i + 2], b[i + 3]]);
        (be(16), be(20))
    })
}

// ---------------------------------------------------------------------------
// Highlights
// ---------------------------------------------------------------------------

use crate::search::fold; // highlights fold exactly like search

/// Rectangles covering every match of the query's terms (or quoted phrases) that starts
/// at a word boundary, one per line of each match.
fn highlight_rects(text: &str, spans: &[(usize, usize, Rect)], query: &str) -> Vec<Rect> {
    // Folded page text, one entry per folded char with the original byte range it came from.
    let mut hay: Vec<(char, usize, usize)> = Vec::new();
    for (i, c) in text.char_indices() {
        for f in fold(c.encode_utf8(&mut [0; 4])).chars() {
            if !(f == ' ' && hay.last().is_some_and(|h| h.0 == ' ')) {
                hay.push((f, i, i + c.len_utf8()));
            }
        }
    }
    let mut out: Vec<Rect> = Vec::new();
    for term in terms(query) {
        let needle: Vec<char> = term.chars().collect();
        for start in 0..hay.len().saturating_sub(needle.len() - 1) {
            let at_word_start = start == 0 || !hay[start - 1].0.is_alphanumeric();
            if !at_word_start || !hay[start..start + needle.len()].iter().map(|h| h.0).eq(needle.iter().copied()) {
                continue;
            }
            let (from, to) = (hay[start].1, hay[start + needle.len() - 1].2);
            let mut line: Option<Rect> = None;
            for (_, _, r) in spans.iter().filter(|(s, e, _)| *s < to && *e > from) {
                line = Some(match line {
                    Some(l) if same_line(&l, r) => union(&l, r),
                    Some(l) => {
                        out.push(l);
                        r.clone()
                    }
                    None => r.clone(),
                });
            }
            out.extend(line);
        }
    }
    out.dedup();
    out
}

/// Quoted phrases and bare words, folded, two characters or longer.
fn terms(query: &str) -> Vec<String> {
    query
        .split('"')
        .enumerate()
        .flat_map(|(i, part)| {
            let part = fold(part);
            if i % 2 == 1 { vec![part.split_whitespace().collect::<Vec<_>>().join(" ")] } else { part.split_whitespace().map(str::to_owned).collect() }
        })
        .filter(|t| t.chars().count() >= 2)
        .collect()
}

fn same_line(a: &Rect, b: &Rect) -> bool {
    let overlap = (a.y + a.h).min(b.y + b.h) - a.y.max(b.y);
    overlap > 0.5 * a.h.min(b.h)
}

fn union(a: &Rect, b: &Rect) -> Rect {
    let (x, y) = (a.x.min(b.x), a.y.min(b.y));
    Rect { x, y, w: (a.x + a.w).max(b.x + b.w) - x, h: (a.y + a.h).max(b.y + b.h) - y }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn r(x: f64, y: f64) -> Rect {
        Rect { x, y, w: 0.1, h: 0.02 }
    }

    #[test]
    fn highlights_fold_turkish_and_merge_words_on_a_line() {
        let text = "KİRA bedeli İstanbul\ndeposit; security deposits";
        let spans = vec![(0, 5, r(0.0, 0.1)), (6, 12, r(0.2, 0.1)), (13, 22, r(0.4, 0.1)), (23, 31, r(0.0, 0.2)), (32, 40, r(0.0, 0.3)), (41, 49, r(0.2, 0.3))];
        assert_eq!(highlight_rects(text, &spans, "istanbul"), vec![r(0.4, 0.1)]);
        assert_eq!(highlight_rects(text, &spans, "kira"), vec![r(0.0, 0.1)]);
        // One rectangle for the two-word match on one line; "deposit" also matches alone.
        let hits = highlight_rects(text, &spans, "\"security deposit\"");
        assert_eq!(hits.len(), 1);
        assert!((hits[0].x, hits[0].y) == (0.0, 0.3) && (hits[0].w - 0.3).abs() < 1e-9);
        assert_eq!(highlight_rects(text, &spans, "posit").len(), 0, "matches start at a word");
        assert_eq!(highlight_rects(text, &spans, "x").len(), 0, "single letters are ignored");
    }

    #[test]
    fn worker_output_is_bounded() {
        let page = PageOut {
            n: 1,
            words: vec![
                Word { t: "a\u{0}b".into(), r: [0.1, 0.1, 0.2, 0.05], c: Some(0.9), nl: false },
                Word { t: "far".into(), r: [5.0, 0.1, 0.2, 0.05], c: Some(7.0), nl: true },
                Word { t: "x".repeat(2000), r: [f64::NAN, 0.0, 0.0, 0.0], c: None, nl: false },
            ],
            ..Default::default()
        };
        let (text, spans) = assemble(&page).unwrap();
        assert_eq!(&text[..6], "ab\nfar");
        assert_eq!(text.len(), 6 + 1 + MAX_WORD_BYTES);
        assert!(spans[0].rect.is_some() && spans[1].rect.is_none() && spans[2].rect.is_none());
        assert_eq!(spans[1].conf, None);
        assert_eq!(png_size(b"not a png"), None);
    }

    #[cfg(windows)]
    #[test]
    fn hung_or_crashing_process_becomes_an_error() {
        let mut hang = Command::new("powershell");
        hang.args(["-NoProfile", "-Command", "Start-Sleep 30"]);
        let start = Instant::now();
        let err = run_process(hang, b"{}", Duration::from_secs(1), |_| Ok(())).unwrap_err();
        assert!(err.message().contains("timed out"), "{err}");
        assert!(start.elapsed() < Duration::from_secs(10));

        let mut crash = Command::new("cmd");
        crash.args(["/C", "exit 3"]);
        let err = run_process(crash, b"{}", Duration::from_secs(5), |_| Ok(())).unwrap_err();
        assert!(err.message().contains("failed"), "{err}");

        let mut garbage = Command::new("cmd");
        garbage.args(["/C", "echo not json"]);
        let err = run_process(garbage, b"{}", Duration::from_secs(5), |_| Ok(())).unwrap_err();
        assert!(err.message().contains("malformed"), "{err}");
    }

    /// Workers never get a console window. The desktop host has no console to share, so
    /// without the flag Windows opens one per document; the stand-in host here is detached
    /// from any console for the same reason.
    #[cfg(windows)]
    #[test]
    fn workers_have_no_console_window() {
        use std::os::windows::process::CommandExt;
        const NAME: &str = "extract::tests::workers_have_no_console_window";
        if std::env::var_os("FOLIO_STAND_IN_HOST").is_some() {
            let mut ps = Command::new("powershell");
            ps.args([
                "-NoProfile",
                "-Command",
                "(Add-Type -PassThru -Name W -Namespace N -MemberDefinition '[DllImport(\"kernel32.dll\")] public static extern System.IntPtr GetConsoleWindow();')::GetConsoleWindow()",
            ]);
            ps.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null());
            let out = spawn_child(&mut ps).unwrap().wait_with_output().unwrap();
            println!("window={}", String::from_utf8_lossy(&out.stdout).trim());
            return;
        }
        let out = Command::new(std::env::current_exe().unwrap())
            .args(["--exact", NAME, "--nocapture", "--test-threads=1"])
            .env("FOLIO_STAND_IN_HOST", "1")
            .creation_flags(0x0000_0008) // DETACHED_PROCESS: a host with no console
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .output()
            .unwrap();
        let out = String::from_utf8_lossy(&out.stdout);
        assert!(out.contains("window=0"), "{out}");
    }

    /// A host killed outright (crash, Task Manager) takes its workers with it.
    #[cfg(windows)]
    #[test]
    fn workers_die_with_a_killed_host() {
        const NAME: &str = "extract::tests::workers_die_with_a_killed_host";
        if std::env::var_os("FOLIO_STAND_IN_HOST").is_some() {
            // The stand-in host: starts a long-running child the way workers start.
            let mut sleeper = Command::new("powershell");
            sleeper.args(["-NoProfile", "-Command", "Start-Sleep 60"]);
            let child = spawn_child(&mut sleeper).unwrap();
            println!("child={}", child.id());
            std::io::stdout().flush().unwrap();
            std::thread::sleep(Duration::from_secs(60));
            return;
        }
        let mut host = Command::new(std::env::current_exe().unwrap())
            .args(["--exact", NAME, "--nocapture", "--test-threads=1"])
            .env("FOLIO_STAND_IN_HOST", "1")
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let pid = BufReader::new(host.stdout.take().unwrap())
            .lines()
            .map_while(Result::ok)
            .find_map(|l| l.split_once("child=").map(|(_, pid)| pid.trim().to_owned()))
            .expect("the stand-in host started its child");
        let alive = || {
            let out = Command::new("tasklist").args(["/FI", &format!("PID eq {pid}"), "/NH"]).output().unwrap();
            String::from_utf8_lossy(&out.stdout).contains(&format!(" {pid} "))
        };
        assert!(alive(), "the child runs while its host does");
        host.kill().unwrap();
        host.wait().unwrap();
        let deadline = Instant::now() + Duration::from_secs(10);
        while alive() {
            assert!(Instant::now() < deadline, "child {pid} outlived its killed host");
            std::thread::sleep(Duration::from_millis(100));
        }
    }
}
