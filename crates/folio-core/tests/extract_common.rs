//! Seeding for the extraction tests (`mod extract_common;`). The import track is not in
//! this worktree, so rows are written directly and fixture bytes copied to the blob path.
#![allow(dead_code)]

use std::path::PathBuf;

use folio_core::contract::DocumentFlag;
use folio_core::db::{Library, load_documents, new_id, now_ms};
use rusqlite::params;

pub struct TempLibrary {
    lib: Option<Library>,
    pub dir: PathBuf,
}

impl TempLibrary {
    pub fn new() -> Self {
        let dir = std::env::temp_dir().join(new_id("folio-extract-test"));
        Self { lib: Some(Library::open(&dir).unwrap()), dir }
    }
    pub fn lib(&self) -> &Library {
        self.lib.as_ref().unwrap()
    }
}

impl Drop for TempLibrary {
    fn drop(&mut self) {
        self.lib.take();
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

pub fn fixture(name: &str) -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../fixtures").join(name)
}

/// Seeds blob, document and revision rows for `bytes`; returns (document id, revision id).
pub fn seed_bytes(lib: &Library, filename: &str, media_type: &str, bytes: &[u8]) -> (String, String) {
    // Any unique 64-hex key will do: extraction does not verify hashes (store does).
    let sha = format!("{}{}", &new_id("x")[2..], &new_id("x")[2..]);
    let path = lib.root().join("blobs").join(&sha[..2]).join(&sha);
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(&path, bytes).unwrap();
    let (blob, doc, rev) = (new_id("b"), new_id("d"), new_id("r"));
    let l = lib.id().to_owned();
    lib.write(|c| {
        c.execute(
            "INSERT INTO blob (id, library_id, sha256, size, media_type, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![blob, l, sha, bytes.len() as i64, media_type, now_ms()],
        )?;
        c.execute(
            "INSERT INTO document (id, library_id, title, added_at, current_revision_id) VALUES (?1, ?2, ?3, ?4, ?5)",
            params![doc, l, filename, now_ms(), rev],
        )?;
        c.execute(
            "INSERT INTO revision (id, library_id, document_id, blob_id, original_filename, capture_source, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, 'import', ?6)",
            params![rev, l, doc, blob, filename, now_ms()],
        )?;
        Ok(())
    })
    .unwrap();
    (doc, rev)
}

pub fn seed(lib: &Library, name: &str) -> (String, String) {
    let media_type = match name.rsplit('.').next().unwrap() {
        "pdf" => "application/pdf",
        "jpg" => "image/jpeg",
        "png" => "image/png",
        "txt" => "text/plain",
        "md" => "text/markdown",
        _ => "application/octet-stream",
    };
    seed_bytes(lib, name, media_type, &std::fs::read(fixture(name)).unwrap())
}

pub struct PageRow {
    pub id: i64,
    pub text: String,
    pub origin: String,
    pub language: Option<String>,
    pub confidence: Option<f64>,
}

pub fn page(lib: &Library, rev: &str, ordinal: u32) -> PageRow {
    lib.read(|c| {
        Ok(c.query_row(
            "SELECT id, text, text_origin, language, confidence FROM page WHERE revision_id = ?1 AND ordinal = ?2",
            params![rev, ordinal],
            |r| Ok(PageRow { id: r.get(0)?, text: r.get(1)?, origin: r.get(2)?, language: r.get(3)?, confidence: r.get(4)? }),
        )?)
    })
    .unwrap()
}

pub fn page_count(lib: &Library, rev: &str) -> Option<u32> {
    lib.read(|c| Ok(c.query_row("SELECT page_count FROM revision WHERE id = ?1", [rev], |r| r.get(0))?)).unwrap()
}

pub fn flags(lib: &Library, doc: &str) -> Vec<DocumentFlag> {
    lib.read(|c| load_documents(c, &[doc.to_owned()])).unwrap().remove(0).flags
}

/// Collapses whitespace, as the manifest's snippets assume.
pub fn squash(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Case, accent and Turkish-I folding, as the manifest compares OCR snippets.
pub fn fold(s: &str) -> String {
    let folded: String = s
        .chars()
        .flat_map(|c| match c {
            'İ' | 'I' | 'ı' => vec!['i'],
            c => c.to_lowercase().collect(),
        })
        .filter_map(|c| match c {
            '\u{300}'..='\u{36f}' => None,
            'à'..='å' => Some('a'),
            'ç' => Some('c'),
            'è'..='ë' => Some('e'),
            'ì'..='ï' => Some('i'),
            'ò'..='ö' => Some('o'),
            'ù'..='ü' => Some('u'),
            'ğ' => Some('g'),
            'ş' => Some('s'),
            c => Some(c),
        })
        .collect();
    squash(&folded)
}

/// The manifest's snippets for `file` that the extracted pages miss (folded comparison),
/// and how many there are.
pub fn missed_snippets(lib: &Library, rev: &str, file: &str) -> (Vec<String>, usize) {
    let manifest: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(fixture("manifest.json")).unwrap()).unwrap();
    let entry = manifest["files"].as_array().unwrap().iter().find(|f| f["file"] == file).unwrap();
    let snippets = entry["snippets"].as_array().unwrap();
    let missed = snippets
        .iter()
        .filter(|s| {
            let text = page(lib, rev, s["page"].as_u64().unwrap() as u32).text;
            !fold(&text).contains(&fold(s["text"].as_str().unwrap()))
        })
        .map(|s| s["text"].as_str().unwrap().to_owned())
        .collect();
    (missed, snippets.len())
}