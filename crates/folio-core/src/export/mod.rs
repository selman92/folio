//! Portable export (track H): originals with safe names, optional manifest and CSV, never
//! overwriting an existing file.
//!
//! Files go under the document's folder path (`Home/Apartment/...`), unfiled ones at the
//! top. Names are safe on Windows and macOS: invalid and control characters become `_`,
//! trailing dots and spaces go, reserved device names get a `_` prefix, components stay
//! under 150 UTF-8 bytes, and names taken in this export or already on disk get ` (2)`.

use std::collections::{HashMap, HashSet};
use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};

use rusqlite::Connection;
use serde::Serialize;

use crate::backup::{Hashing, utc_parts};
use crate::contract::{DocDate, DocumentRecord, ExportConflict, ExportReceipt, ExportRequest, ReviewState};
use crate::db::{Library, load_documents, now_ms};
use crate::error::FolioError;
use crate::store;

const MANIFEST_VERSION: u32 = 1;
const MAX_COMPONENT_BYTES: usize = 150;
const INVALID: &str = r#"<>:"/\|?*"#;

/// `exportDocuments`: copies originals into `destination_dir`, resolving name conflicts by
/// `on_conflict`; with `include_manifest`, also a versioned JSON manifest and a CSV.
pub fn export_documents(lib: &Library, req: ExportRequest) -> Result<ExportReceipt, FolioError> {
    let dest = PathBuf::from(&req.destination_dir);
    if !dest.is_dir() {
        return Err(FolioError::NotFound(format!("export destination {} is not available", req.destination_dir)));
    }
    let docs = lib.read(|c| load(c, lib.id(), req.document_ids.as_deref()))?;

    let mut used = HashSet::new();
    let (mut written, mut skipped) = (0, 0);
    let mut entries = Vec::with_capacity(docs.len());
    for doc in docs {
        let dir: Vec<String> = doc.folder.iter().map(|f| SafeName::new(f).render(1)).collect();
        let raw_name = match req.use_titles {
            true => title_filename(&doc.record),
            false => doc.record.original_filename.clone(),
        };
        let (file, status) = copy_original(lib, &dest, &dir, &SafeName::new(&raw_name), &doc.sha256, req.on_conflict.clone(), &mut used)?;
        match status {
            Status::Written => written += 1,
            _ => skipped += 1,
        }
        entries.push(Entry::new(doc, file, status));
    }

    let manifest_path = if req.include_manifest { Some(write_manifest(lib, &dest, &entries, &used)?) } else { None };
    Ok(ExportReceipt { written, skipped, manifest_path })
}

// ---------------------------------------------------------------------------
// Catalog
// ---------------------------------------------------------------------------

struct Doc {
    record: DocumentRecord,
    sha256: String,
    /// Folder names, root first.
    folder: Vec<String>,
    category: Option<String>,
    tags: Vec<String>,
    people: Vec<PersonEntry>,
    corrections: Vec<Correction>,
    /// Newest first.
    notes: Vec<NoteEntry>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct NoteEntry {
    id: String,
    body: String,
    created_at: i64,
    updated_at: i64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PersonEntry {
    id: String,
    name: String,
    role: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Correction {
    page: u32,
    start_offset: i64,
    end_offset: i64,
    original: String,
    replacement: String,
}

fn load(c: &Connection, lib_id: &str, ids: Option<&[String]>) -> Result<Vec<Doc>, FolioError> {
    let ids: Vec<String> = match ids {
        Some(ids) => {
            let mut seen = HashSet::new();
            ids.iter().filter(|id| seen.insert(*id)).cloned().collect()
        }
        None => {
            let mut q = c.prepare(
                "SELECT id FROM document WHERE library_id = ?1 AND trashed_at IS NULL ORDER BY added_at, id",
            )?;
            q.query_map([lib_id], |r| r.get(0))?.collect::<Result<_, _>>()?
        }
    };
    let names = |sql: &str| -> Result<HashMap<String, String>, FolioError> {
        let mut q = c.prepare(sql)?;
        Ok(q.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<Result<_, _>>()?)
    };
    let categories = names("SELECT id, name FROM category")?;
    let tags = names("SELECT id, name FROM tag")?;
    let people = names("SELECT id, name FROM person")?;
    let folders: HashMap<String, (String, Option<String>)> = {
        let mut q = c.prepare("SELECT id, name, parent_id FROM folder")?;
        q.query_map([], |r| Ok((r.get(0)?, (r.get(1)?, r.get(2)?))))?.collect::<Result<_, _>>()?
    };
    let mut sha = c.prepare_cached("SELECT b.sha256 FROM revision r JOIN blob b ON b.id = r.blob_id WHERE r.id = ?1")?;
    let mut corrections = c.prepare_cached(
        "SELECT ordinal, start_offset, end_offset, original, replacement FROM text_correction
         WHERE revision_id = ?1 ORDER BY ordinal, start_offset, id",
    )?;
    let mut notes = c.prepare_cached(
        "SELECT id, body, created_at, updated_at FROM document_note WHERE document_id = ?1 ORDER BY created_at DESC, id DESC",
    )?;

    let mut out = Vec::with_capacity(ids.len());
    for record in load_documents(c, &ids)? {
        let mut folder = Vec::new();
        let mut next = record.folder_id.clone();
        while let Some((name, parent)) = next.and_then(|id| folders.get(&id)) {
            if folder.len() >= 64 {
                break; // the schema prevents cycles; never loop on a damaged catalog
            }
            folder.insert(0, name.clone());
            next = parent.clone();
        }
        out.push(Doc {
            sha256: sha.query_row([&record.revision_id], |r| r.get(0))?,
            folder,
            category: record.category_id.as_ref().and_then(|id| categories.get(id)).cloned(),
            tags: record.tag_ids.iter().filter_map(|id| tags.get(id)).cloned().collect(),
            people: record
                .people
                .iter()
                .map(|p| PersonEntry {
                    id: p.person_id.clone(),
                    name: people.get(&p.person_id).cloned().unwrap_or_default(),
                    role: p.role.clone(),
                })
                .collect(),
            corrections: corrections
                .query_map([&record.revision_id], |r| {
                    Ok(Correction {
                        page: r.get(0)?,
                        start_offset: r.get(1)?,
                        end_offset: r.get(2)?,
                        original: r.get(3)?,
                        replacement: r.get(4)?,
                    })
                })?
                .collect::<Result<_, _>>()?,
            notes: notes
                .query_map([&record.id], |r| {
                    Ok(NoteEntry { id: r.get(0)?, body: r.get(1)?, created_at: r.get(2)?, updated_at: r.get(3)? })
                })?
                .collect::<Result<_, _>>()?,
            record,
        });
    }
    Ok(out)
}

/// Display title plus the original's extension, unless the title already ends with it.
fn title_filename(rec: &DocumentRecord) -> String {
    let title = rec.title.trim();
    let ext = Path::new(&rec.original_filename)
        .extension()
        .and_then(|e| e.to_str())
        .filter(|e| e.len() <= 10 && e.chars().all(|c| c.is_ascii_alphanumeric()));
    match ext {
        Some(ext) if !title.to_lowercase().ends_with(&format!(".{}", ext.to_lowercase())) => format!("{title}.{ext}"),
        _ => title.to_owned(),
    }
}

// ---------------------------------------------------------------------------
// Files
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, PartialEq, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
enum Status {
    Written,
    /// A file already existed at the destination and `on_conflict` was `skip`.
    SkippedExisting,
    OriginalMissing,
    /// The managed copy no longer matches its hash; nothing was written.
    ChecksumMismatch,
}

/// Copies one original under `dir`, verifying its hash on the way. Returns the path written,
/// relative to `dest` with `/` separators.
fn copy_original(
    lib: &Library,
    dest: &Path,
    dir: &[String],
    name: &SafeName,
    sha256: &str,
    on_conflict: ExportConflict,
    used: &mut HashSet<String>,
) -> Result<(Option<String>, Status), FolioError> {
    let mut src = match File::open(store::blob_file(lib, sha256)?) {
        Ok(f) => Hashing::new(f),
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok((None, Status::OriginalMissing)),
        Err(e) => return Err(e.into()),
    };
    let folder = dir.iter().fold(dest.to_path_buf(), |p, d| p.join(d));
    fs::create_dir_all(&folder)?;
    let skip_existing = on_conflict == ExportConflict::Skip;
    let Some((rel, path, mut out)) = claim(&folder, dir, name, skip_existing, used)? else {
        return Ok((None, Status::SkippedExisting));
    };
    let partial = Partial(Some(path));
    io::copy(&mut src, &mut out)?;
    out.flush()?;
    drop(out);
    if src.finish().0 != sha256 {
        return Ok((None, Status::ChecksumMismatch)); // `partial` removes the copy
    }
    std::mem::forget(partial);
    Ok((Some(rel), Status::Written))
}

/// Creates the first free `name`, `name (2)`, ... in `folder`. A name is taken when an
/// earlier document of this export got it (case-insensitively) or anything exists there;
/// with `skip_existing`, an existing file ends the search with `None`. `create_new` makes
/// overwriting impossible even if a file appears in between.
fn claim(
    folder: &Path,
    dir: &[String],
    name: &SafeName,
    skip_existing: bool,
    used: &mut HashSet<String>,
) -> Result<Option<(String, PathBuf, File)>, FolioError> {
    for n in 1.. {
        let file_name = name.render(n);
        let rel = dir.iter().chain([&file_name]).cloned().collect::<Vec<_>>().join("/");
        let key = rel.to_lowercase();
        if used.contains(&key) {
            continue;
        }
        let path = folder.join(&file_name);
        let created = match path.exists() {
            true => Err(io::ErrorKind::AlreadyExists.into()),
            false => OpenOptions::new().write(true).create_new(true).open(&path),
        };
        match created {
            Ok(file) => {
                used.insert(key);
                return Ok(Some((rel, path, file)));
            }
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {
                if skip_existing {
                    return Ok(None);
                }
            }
            Err(e) => return Err(e.into()),
        }
    }
    unreachable!()
}

/// A filename split for safe rendering. `render(n)` adds ` (n)` for n > 1 and truncates the
/// stem so the whole name stays within the component limit.
struct SafeName {
    stem: String,
    ext: Option<String>,
}

impl SafeName {
    fn new(raw: &str) -> Self {
        let cleaned: String = raw.chars().map(|c| if c.is_control() || INVALID.contains(c) { '_' } else { c }).collect();
        let cleaned = cleaned.trim().trim_end_matches(['.', ' ']).trim_start_matches(['.', ' ']);
        let (stem, ext) = match cleaned.rsplit_once('.') {
            Some((s, e)) if !s.is_empty() && !e.is_empty() && e.len() <= 10 && !e.contains(' ') => (s, Some(e.to_owned())),
            _ => (cleaned, None),
        };
        let mut stem = stem.to_owned();
        // Windows reserves device names with any extension: `CON`, `nul.txt`, `COM1.tar.gz`.
        if is_reserved(stem.split('.').next().unwrap_or("").trim_end()) {
            stem.insert(0, '_');
        }
        Self { stem, ext }
    }

    fn render(&self, n: u32) -> String {
        let suffix = if n > 1 { format!(" ({n})") } else { String::new() };
        let ext = self.ext.as_ref().map_or(String::new(), |e| format!(".{e}"));
        let mut budget = MAX_COMPONENT_BYTES - suffix.len() - ext.len();
        while !self.stem.is_char_boundary(budget.min(self.stem.len())) {
            budget -= 1;
        }
        let stem = self.stem[..budget.min(self.stem.len())].trim_end_matches(['.', ' ']);
        let stem = if stem.is_empty() { "untitled" } else { stem };
        format!("{stem}{suffix}{ext}")
    }
}

fn is_reserved(base: &str) -> bool {
    let upper = base.to_uppercase();
    match upper.as_str() {
        "CON" | "PRN" | "AUX" | "NUL" => true,
        _ => upper.strip_prefix("COM").or_else(|| upper.strip_prefix("LPT")).is_some_and(|tail| {
            tail.chars().count() == 1 && tail.chars().all(|c| c.is_ascii_digit() || "¹²³".contains(c))
        }),
    }
}

/// Deletes a half-written export file on drop; `mem::forget` keeps it.
struct Partial(Option<PathBuf>);

impl Drop for Partial {
    fn drop(&mut self) {
        if let Some(p) = self.0.take() {
            let _ = fs::remove_file(p);
        }
    }
}

// ---------------------------------------------------------------------------
// Manifest and CSV
// ---------------------------------------------------------------------------

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Manifest<'a> {
    format: &'static str,
    version: u32,
    exported_at: i64,
    library_id: &'a str,
    documents: &'a [Entry],
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Entry {
    id: String,
    /// Relative to the export folder, `/`-separated; `None` when not written.
    file: Option<String>,
    status: Status,
    title: String,
    original_filename: String,
    sha256: String,
    size_bytes: u64,
    media_type: String,
    folder: Vec<String>,
    category: Option<String>,
    tags: Vec<String>,
    people: Vec<PersonEntry>,
    date: Option<DocDate>,
    added_at: i64,
    starred: bool,
    review_state: ReviewState,
    trashed_at: Option<i64>,
    corrections: Vec<Correction>,
    notes: Vec<NoteEntry>,
}

impl Entry {
    fn new(doc: Doc, file: Option<String>, status: Status) -> Self {
        let r = doc.record;
        Self {
            id: r.id,
            file,
            status,
            title: r.title,
            original_filename: r.original_filename,
            sha256: doc.sha256,
            size_bytes: r.size_bytes,
            media_type: r.media_type,
            folder: doc.folder,
            category: doc.category,
            tags: doc.tags,
            people: doc.people,
            date: r.date,
            added_at: r.added_at,
            starred: r.starred,
            review_state: r.review_state,
            trashed_at: r.trashed_at,
            corrections: doc.corrections,
            notes: doc.notes,
        }
    }
}

/// Writes `folio-export.json` and `folio-export.csv` (or the first free ` (n)` pair) and
/// returns the JSON path.
fn write_manifest(lib: &Library, dest: &Path, entries: &[Entry], used: &HashSet<String>) -> Result<String, FolioError> {
    let manifest = Manifest {
        format: "folio-export",
        version: MANIFEST_VERSION,
        exported_at: now_ms(),
        library_id: lib.id(),
        documents: entries,
    };
    let json = serde_json::to_vec_pretty(&manifest)?;
    let csv = csv(entries);

    let (json_name, csv_name) = (SafeName::new("folio-export.json"), SafeName::new("folio-export.csv"));
    let n = (1..)
        .find(|&n| {
            [json_name.render(n), csv_name.render(n)]
                .iter()
                .all(|f| !used.contains(&f.to_lowercase()) && !dest.join(f).exists())
        })
        .expect("unbounded");
    let json_path = dest.join(json_name.render(n));
    let csv_path = dest.join(csv_name.render(n));
    write_new(&json_path, &json)?;
    if let Err(e) = write_new(&csv_path, csv.as_bytes()) {
        let _ = fs::remove_file(&json_path);
        return Err(e);
    }
    Ok(json_path.display().to_string())
}

fn write_new(path: &Path, bytes: &[u8]) -> Result<(), FolioError> {
    let mut f = OpenOptions::new().write(true).create_new(true).open(path)?;
    let partial = Partial(Some(path.to_path_buf())); // only once the file is ours
    f.write_all(bytes)?;
    f.sync_all()?;
    std::mem::forget(partial);
    Ok(())
}

const CSV_COLUMNS: &[&str] = &[
    "file", "status", "title", "original_filename", "sha256", "size_bytes", "media_type", "date", "date_precision",
    "added_at_utc", "folder", "category", "tags", "people", "starred", "review_state", "corrections", "notes",
];

/// UTF-8 with BOM (so spreadsheet apps detect it), CRLF, every field quoted. Lists are
/// `; `-separated; people read `Name (Role)`, notes `YYYY-MM-DD: text` on one line each.
fn csv(entries: &[Entry]) -> String {
    let mut out = String::from("\u{feff}");
    push_row(&mut out, CSV_COLUMNS.iter().map(|c| c.to_string()));
    for e in entries {
        let (y, mo, d, h, mi, s) = utc_parts(e.added_at);
        let status = serde_json::to_value(e.status).ok().and_then(|v| v.as_str().map(str::to_owned)).unwrap_or_default();
        let precision = e.date.as_ref().map_or(String::new(), |d| format!("{:?}", d.precision).to_lowercase());
        push_row(
            &mut out,
            [
                e.file.clone().unwrap_or_default(),
                status,
                e.title.clone(),
                e.original_filename.clone(),
                e.sha256.clone(),
                e.size_bytes.to_string(),
                e.media_type.clone(),
                e.date.as_ref().map_or(String::new(), |d| d.value.clone()),
                precision,
                format!("{y:04}-{mo:02}-{d:02} {h:02}:{mi:02}:{s:02}"),
                e.folder.join(" / "),
                e.category.clone().unwrap_or_default(),
                e.tags.join("; "),
                e.people
                    .iter()
                    .map(|p| match &p.role {
                        Some(role) => format!("{} ({role})", p.name),
                        None => p.name.clone(),
                    })
                    .collect::<Vec<_>>()
                    .join("; "),
                if e.starred { "yes" } else { "no" }.into(),
                format!("{:?}", e.review_state).to_lowercase(),
                e.corrections
                    .iter()
                    .map(|c| format!("p{}: {} -> {}", c.page, c.original, c.replacement))
                    .collect::<Vec<_>>()
                    .join("; "),
                e.notes
                    .iter()
                    .map(|n| {
                        let (y, mo, d, ..) = utc_parts(n.created_at);
                        let line = n.body.split(['\r', '\n']).filter(|l| !l.is_empty()).collect::<Vec<_>>().join(" ");
                        format!("{y:04}-{mo:02}-{d:02}: {line}")
                    })
                    .collect::<Vec<_>>()
                    .join("; "),
            ]
            .into_iter(),
        );
    }
    out
}

fn push_row(out: &mut String, fields: impl Iterator<Item = String>) {
    let row: Vec<String> = fields
        .map(|f| {
            // A leading = + - @ would run as a formula in a spreadsheet app.
            let f = if f.starts_with(['=', '+', '-', '@', '\t', '\r']) { format!("'{f}") } else { f };
            format!("\"{}\"", f.replace('"', "\"\""))
        })
        .collect();
    out.push_str(&row.join(","));
    out.push_str("\r\n");
}

#[cfg(test)]
mod tests {
    use super::SafeName;

    #[test]
    fn safe_names() {
        let n = |s: &str| SafeName::new(s).render(1);
        assert_eq!(n("CON"), "_CON");
        assert_eq!(n("nul.txt"), "_nul.txt");
        assert_eq!(n("COM1.tar.gz"), "_COM1.tar.gz");
        assert_eq!(n("COMPUTER.pdf"), "COMPUTER.pdf");
        assert_eq!(n("a/b:c*?.pdf"), "a_b_c__.pdf");
        assert_eq!(n("report. . "), "report");
        assert_eq!(n("  "), "untitled");
        assert_eq!(n(".hidden"), "hidden");
        assert_eq!(SafeName::new("lease.pdf").render(2), "lease (2).pdf");
        let long = SafeName::new(&format!("{}.pdf", "ğ".repeat(300))).render(12);
        assert!(long.len() <= 150 && long.ends_with(" (12).pdf"), "{long}");
    }
}
