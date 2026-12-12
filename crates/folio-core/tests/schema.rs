//! Schema check with the plan's jointly owned lease: one document, two tenants, two tags.

use std::path::PathBuf;

use folio_core::contract::{DocumentFlag, ReviewState};
use folio_core::db::{Library, load_documents, name_key, new_id, now_ms};
use folio_core::{catalog, search, store};
use rusqlite::{Connection, params};

/// A library in a fresh temp directory, deleted on drop.
struct TempLibrary {
    lib: Option<Library>,
    dir: PathBuf,
}

impl TempLibrary {
    fn new() -> Self {
        let dir = std::env::temp_dir().join(new_id("folio-test"));
        Self { lib: Some(Library::open(&dir).unwrap()), dir }
    }
    fn lib(&self) -> &Library {
        self.lib.as_ref().unwrap()
    }
}

impl Drop for TempLibrary {
    fn drop(&mut self) {
        self.lib.take(); // close connections before deleting the WAL files
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

fn insert_named(c: &Connection, table: &str, lib_id: &str, name: &str) -> String {
    let id = new_id(&table[..1]);
    c.execute(
        &format!("INSERT INTO {table} (id, library_id, name, name_key, created_at) VALUES (?1, ?2, ?3, ?4, ?5)"),
        params![id, lib_id, name, name_key(name), now_ms()],
    )
    .unwrap();
    id
}

fn link_person(c: &Connection, lib_id: &str, doc: &str, person: &str, role: &str) -> rusqlite::Result<usize> {
    c.execute(
        "INSERT INTO document_person (library_id, document_id, person_id, role, created_at) VALUES (?1, ?2, ?3, ?4, ?5)",
        params![lib_id, doc, person, role, now_ms()],
    )
}

fn link_tag(c: &Connection, lib_id: &str, doc: &str, tag: &str) -> rusqlite::Result<usize> {
    c.execute(
        "INSERT INTO document_tag (library_id, document_id, tag_id, created_at) VALUES (?1, ?2, ?3, ?4)",
        params![lib_id, doc, tag, now_ms()],
    )
}

#[test]
fn jointly_owned_lease_round_trips() {
    let t = TempLibrary::new();
    let lib = t.lib();
    let l = lib.id().to_owned();

    let fts5: bool = lib
        .read(|c| Ok(c.query_row("SELECT sqlite_compileoption_used('ENABLE_FTS5')", [], |r| r.get(0))?))
        .unwrap();
    assert!(fts5, "bundled SQLite must have FTS5");

    let (doc, selman, ada, rent, signed, home, apartment) = lib
        .write(|c| {
            let home = new_id("f");
            let apartment = new_id("f");
            for (id, parent, name) in [(&home, None, "Home"), (&apartment, Some(&home), "Apartment")] {
                c.execute(
                    "INSERT INTO folder (id, library_id, parent_id, name, created_at) VALUES (?1, ?2, ?3, ?4, ?5)",
                    params![id, l, parent, name, now_ms()],
                )?;
            }
            let contract = insert_named(c, "category", &l, "Contract");
            let rent = insert_named(c, "tag", &l, "Rent");
            let signed = insert_named(c, "tag", &l, "Signed");
            let (selman, ada) = (new_id("p"), new_id("p"));
            for (id, name) in [(&selman, "Selman Kaya"), (&ada, "Ada Kaya")] {
                c.execute(
                    "INSERT INTO person (id, library_id, name, created_at) VALUES (?1, ?2, ?3, ?4)",
                    params![id, l, name, now_ms()],
                )?;
            }
            c.execute(
                "INSERT INTO alias (id, library_id, person_id, alias, alias_key) VALUES (?1, ?2, ?3, 'Ada K.', 'ada k.')",
                params![new_id("a"), l, ada],
            )?;

            let (blob, doc, rev) = (new_id("b"), new_id("d"), new_id("r"));
            c.execute(
                "INSERT INTO blob (id, library_id, sha256, size, media_type, created_at) VALUES (?1, ?2, ?3, 385000, 'application/pdf', ?4)",
                params![blob, l, "a".repeat(64), now_ms()],
            )?;
            // Document first: its current-revision key is deferred to commit.
            c.execute(
                "INSERT INTO document (id, library_id, title, doc_date, doc_date_precision, doc_date_source,
                                       added_at, folder_id, category_id, starred, review_state, current_revision_id)
                 VALUES (?1, ?2, 'Apartment lease', '2026-12-09', 'day', 'document', ?3, ?4, ?5, 1, 'reviewed', ?6)",
                params![doc, l, now_ms(), apartment, contract, rev],
            )?;
            c.execute(
                "INSERT INTO revision (id, library_id, document_id, blob_id, original_filename, capture_source, page_count, created_at)
                 VALUES (?1, ?2, ?3, ?4, 'lease_scan_final_v2.pdf', 'import', 2, ?5)",
                params![rev, l, doc, blob, now_ms()],
            )?;
            c.execute(
                "INSERT INTO page (revision_id, ordinal, text) VALUES (?1, 1, 'Residential lease for 24 Garden Street'),
                                                                     (?1, 2, 'The security deposit equals one month of rent.')",
                [&rev],
            )?;
            c.execute(
                "INSERT INTO job (library_id, stage, revision_id, ordinal, state, created_at, updated_at)
                 VALUES (?1, 'ocr', ?2, 2, 'queued', 0, 0)",
                params![l, rev],
            )?;
            for tag in [&rent, &signed] {
                link_tag(c, &l, &doc, tag)?;
            }
            for person in [&selman, &ada] {
                link_person(c, &l, &doc, person, "Tenant")?;
            }
            search::index_metadata(c, &[doc.clone()])?;
            Ok((doc, selman, ada, rent, signed, home, apartment))
        })
        .unwrap();

    // Read back through the shared loader and the catalog seam.
    let rec = catalog::get_document(lib, &doc).unwrap();
    assert_eq!(rec.title, "Apartment lease");
    assert_eq!(rec.original_filename, "lease_scan_final_v2.pdf");
    assert_eq!(rec.format, "PDF");
    assert_eq!(rec.page_count, 2);
    assert_eq!(rec.folder_id.as_deref(), Some(apartment.as_str()));
    assert_eq!(rec.date.as_ref().unwrap().value, "2026-12-09");
    assert_eq!(rec.review_state, ReviewState::Reviewed);
    assert!(rec.starred);
    assert_eq!(rec.flags, vec![DocumentFlag::Indexing]);
    let mut tags = rec.tag_ids.clone();
    tags.sort();
    let mut expected = vec![rent.clone(), signed.clone()];
    expected.sort();
    assert_eq!(tags, expected);
    let people: Vec<_> = rec.people.iter().map(|p| (p.person_id.as_str(), p.role.as_deref())).collect();
    assert_eq!(people, [(selman.as_str(), Some("Tenant")), (ada.as_str(), Some("Tenant"))]);

    // The lease is one record under both people (reverse join).
    let under_each: Vec<u32> = lib
        .read(|c| {
            [&selman, &ada]
                .iter()
                .map(|p| {
                    Ok(c.query_row("SELECT count(*) FROM document_person WHERE person_id = ?1", [p], |r| r.get(0))?)
                })
                .collect()
        })
        .unwrap();
    assert_eq!(under_each, [1, 1]);
    assert_eq!(store::library_status(lib).unwrap().document_count, 1);

    // Both full-text indexes see the lease.
    let (page_hit, meta_hit): (i64, String) = lib
        .read(|c| {
            let page = c.query_row("SELECT p.ordinal FROM page_fts JOIN page p ON p.id = page_fts.rowid WHERE page_fts MATCH 'deposit'", [], |r| r.get(0))?;
            let meta = c.query_row("SELECT document_id FROM document_fts WHERE document_fts MATCH 'ada AND rent'", [], |r| r.get(0))?;
            Ok((page, meta))
        })
        .unwrap();
    assert_eq!((page_hit, meta_hit), (2, doc.clone()));

    // Uniqueness and same-library rules: each must fail and roll back.
    type Attempt<'a> = Box<dyn Fn(&Connection) -> rusqlite::Result<usize> + 'a>;
    let must_fail: [(&str, &str, Attempt); 5] = [
        ("tag linked twice", "UNIQUE", Box::new(|c| link_tag(c, &l, &doc, &rent))),
        ("same person and role twice", "UNIQUE", Box::new(|c| link_person(c, &l, &doc, &ada, "Tenant"))),
        ("tag name differing only by case", "UNIQUE", Box::new(|c| {
            c.execute("INSERT INTO tag (id, library_id, name, name_key, created_at) VALUES ('t_x', ?1, 'RENT', ?2, 0)", params![l, name_key("RENT")])
        })),
        ("folder cycle", "folder cycle", Box::new(|c| c.execute("UPDATE folder SET parent_id = ?1 WHERE id = ?2", [&apartment, &home]))),
        ("tag from another library", "FOREIGN KEY", Box::new(|c| {
            c.execute("INSERT INTO library (id, name, created_at) VALUES ('lib_other', 'Other', 0)", [])?;
            c.execute("INSERT INTO tag (id, library_id, name, name_key, created_at) VALUES ('t_other', 'lib_other', 'Rent', 'rent', 0)", [])?;
            link_tag(c, &l, &doc, "t_other")
        })),
    ];
    for (what, reason, f) in must_fail {
        let err = lib.write(|c| Ok(f(c)?)).expect_err(what);
        assert!(err.message().contains(reason), "{what}: unexpected error {err}");
    }

    // A person may hold a second role on the same document.
    lib.write(|c| Ok(link_person(c, &l, &doc, &ada, "Guarantor")?)).unwrap();
    assert_eq!(lib.read(|c| load_documents(c, &[doc.clone()])).unwrap()[0].people.len(), 3);
}

#[test]
fn reopening_keeps_identity_and_schema() {
    let t = TempLibrary::new();
    let (id, dir) = (t.lib().id().to_owned(), t.dir.clone());
    let version: u32 = t.lib().read(|c| Ok(c.pragma_query_value(None, "user_version", |r| r.get(0))?)).unwrap();
    assert!(version >= 1);
    let reopened = Library::open(&dir).unwrap();
    assert_eq!(reopened.id(), id);
    let mode: String = reopened.read(|c| Ok(c.pragma_query_value(None, "journal_mode", |r| r.get(0))?)).unwrap();
    assert_eq!(mode, "wal");
}
