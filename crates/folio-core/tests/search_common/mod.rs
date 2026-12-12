//! Seeding for the search tests: a temp library filled by SQL, the way the import and
//! extraction tracks hand rows over.
#![allow(dead_code)] // each test binary uses a different part

use std::collections::HashMap;
use std::path::PathBuf;

use folio_core::contract::{Filters, ListDocumentsRequest, Scope, SearchRequest, SearchResponse, SortOrder};
use folio_core::db::{Library, name_key, new_id, now_ms};
use folio_core::search;
use rusqlite::{Connection, params};
use serde_json::Value;

/// A library in a fresh temp directory, deleted on drop.
pub struct TempLibrary {
    lib: Option<Library>,
    dir: PathBuf,
}

impl TempLibrary {
    pub fn new() -> Self {
        let dir = std::env::temp_dir().join(new_id("folio-search-test"));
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

#[derive(Default, Clone)]
pub struct Doc {
    pub title: String,
    pub filename: String,
    pub pages: Vec<String>,
    /// `(value, precision)`.
    pub date: Option<(String, String)>,
    pub folder: Option<String>,
    pub category: Option<String>,
    pub tags: Vec<String>,
    /// `(person id, role)`.
    pub people: Vec<(String, String)>,
    pub starred: bool,
    pub inbox: bool,
    pub added_at: Option<i64>,
}

impl Doc {
    pub fn new(title: &str, pages: &[&str]) -> Self {
        Self {
            title: title.into(),
            filename: format!("{title}.pdf"),
            pages: pages.iter().map(|p| p.to_string()).collect(),
            ..Default::default()
        }
    }
}

/// Inserts a document with one revision, its pages and links; refreshes the metadata index.
pub fn add_doc(c: &Connection, lib_id: &str, d: &Doc) -> String {
    let (blob, doc, rev) = (new_id("b"), new_id("d"), new_id("r"));
    c.execute(
        "INSERT INTO blob (id, library_id, sha256, size, media_type, created_at) VALUES (?1, ?2, ?3, 1000, 'application/pdf', 0)",
        params![blob, lib_id, format!("{:0>64}", &blob[2..])],
    )
    .unwrap();
    let (date, precision) = d.date.clone().map_or((None, None), |(v, p)| (Some(v), Some(p)));
    c.execute(
        "INSERT INTO document (id, library_id, title, doc_date, doc_date_precision, doc_date_source, added_at,
                               folder_id, category_id, starred, review_state, current_revision_id)
         VALUES (?1, ?2, ?3, ?4, ?5, CASE WHEN ?4 IS NULL THEN NULL ELSE 'document' END, ?6, ?7, ?8, ?9, ?10, ?11)",
        params![
            doc, lib_id, d.title, date, precision, d.added_at.unwrap_or_else(now_ms), d.folder, d.category, d.starred,
            if d.inbox { "inbox" } else { "reviewed" }, rev
        ],
    )
    .unwrap();
    c.execute(
        "INSERT INTO revision (id, library_id, document_id, blob_id, original_filename, capture_source, page_count, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, 'import', ?6, 0)",
        params![rev, lib_id, doc, blob, d.filename, d.pages.len() as i64],
    )
    .unwrap();
    for (i, text) in d.pages.iter().enumerate() {
        c.execute("INSERT INTO page (revision_id, ordinal, text) VALUES (?1, ?2, ?3)", params![rev, i as i64 + 1, text]).unwrap();
    }
    for t in &d.tags {
        c.execute(
            "INSERT INTO document_tag (library_id, document_id, tag_id, created_at) VALUES (?1, ?2, ?3, 0)",
            params![lib_id, doc, t],
        )
        .unwrap();
    }
    for (p, role) in &d.people {
        c.execute(
            "INSERT INTO document_person (library_id, document_id, person_id, role, created_at) VALUES (?1, ?2, ?3, ?4, 0)",
            params![lib_id, doc, p, role],
        )
        .unwrap();
    }
    search::index_metadata(c, &[doc.clone()]).unwrap();
    doc
}

pub fn folder(c: &Connection, lib_id: &str, name: &str, parent: Option<&str>) -> String {
    let id = new_id("f");
    c.execute(
        "INSERT INTO folder (id, library_id, parent_id, name, created_at) VALUES (?1, ?2, ?3, ?4, 0)",
        params![id, lib_id, parent, name],
    )
    .unwrap();
    id
}

/// `table` is `category` or `tag`.
pub fn named(c: &Connection, lib_id: &str, table: &str, name: &str) -> String {
    let id = new_id(&table[..1]);
    c.execute(
        &format!("INSERT INTO {table} (id, library_id, name, name_key, created_at) VALUES (?1, ?2, ?3, ?4, 0)"),
        params![id, lib_id, name, name_key(name)],
    )
    .unwrap();
    id
}

pub fn person(c: &Connection, lib_id: &str, name: &str) -> String {
    let id = new_id("p");
    c.execute("INSERT INTO person (id, library_id, name, created_at) VALUES (?1, ?2, ?3, 0)", params![id, lib_id, name])
        .unwrap();
    id
}

pub fn fixtures_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../fixtures")
}

pub fn read_json(path: PathBuf) -> Value {
    serde_json::from_str(&std::fs::read_to_string(&path).unwrap_or_else(|e| panic!("{}: {e}", path.display()))).unwrap()
}

/// The fixture corpus: text from `tests/data/corpus_text.json`, filing from the manifest's
/// `mock` blocks. Returns fixture file name -> document ID.
pub fn seed_fixtures(lib: &Library) -> HashMap<String, String> {
    let corpus = read_json(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/data/corpus_text.json"));
    let manifest = read_json(fixtures_dir().join("manifest.json"));
    let pages: HashMap<&str, Vec<String>> = corpus["files"]
        .as_array()
        .unwrap()
        .iter()
        .map(|f| {
            let p = f["pages"].as_array().unwrap().iter().map(|p| p.as_str().unwrap().to_owned()).collect();
            (f["file"].as_str().unwrap(), p)
        })
        .collect();
    let l = lib.id().to_owned();
    lib.write(|c| {
        let mut ids: HashMap<(&str, String), String> = HashMap::new();
        let mut get = |kind: &'static str, name: &str| -> String {
            ids.entry((kind, name.to_owned()))
                .or_insert_with(|| match kind {
                    "folder" => folder(c, &l, name, None),
                    "person" => person(c, &l, name),
                    table => named(c, &l, table, name),
                })
                .clone()
        };
        let mut docs = HashMap::new();
        for f in manifest["files"].as_array().unwrap() {
            let file = f["file"].as_str().unwrap();
            let mock = &f["mock"];
            let stem = file.rsplit_once('.').map_or(file, |(s, _)| s);
            let doc = Doc {
                title: mock["title"].as_str().unwrap_or(stem).into(),
                filename: file.into(),
                pages: pages[file].clone(),
                date: mock["date"].as_str().map(|d| (d.into(), "day".into())),
                folder: mock["folder"].as_str().map(|n| get("folder", n)),
                category: mock["category"].as_str().map(|n| get("category", n)),
                tags: mock["tags"].as_array().into_iter().flatten().map(|t| get("tag", t.as_str().unwrap())).collect(),
                people: mock["people"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .map(|p| (get("person", p["name"].as_str().unwrap()), p["role"].as_str().unwrap_or("").into()))
                    .collect(),
                starred: mock["starred"].as_bool().unwrap_or(false),
                inbox: mock.is_null() || mock["inbox"].as_bool().unwrap_or(false),
                added_at: None,
            };
            docs.insert(file.to_owned(), add_doc(c, &l, &doc));
        }
        Ok(docs)
    })
    .unwrap()
}

pub fn find(lib: &Library, text: &str) -> SearchResponse {
    search_in(lib, text, Scope::Library, Filters::default())
}

pub fn search_in(lib: &Library, text: &str, scope: Scope, filters: Filters) -> SearchResponse {
    search::search(
        lib,
        SearchRequest {
            request_id: "t".into(),
            text: text.into(),
            scope,
            filters,
            sort: SortOrder::Relevance,
            cursor: None,
            limit: 30,
        },
    )
    .unwrap_or_else(|e| panic!("search {text:?}: {e}"))
}

pub fn list(scope: Scope, filters: Filters, sort: SortOrder, limit: u32) -> ListDocumentsRequest {
    ListDocumentsRequest { scope, filters, sort, cursor: None, limit }
}
