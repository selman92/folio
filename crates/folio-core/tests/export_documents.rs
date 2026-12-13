//! Track H exit test 4: portable export with hostile titles, manifest and CSV round trip,
//! and never overwriting an existing file.

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

use folio_core::contract::*;
use folio_core::db::{Library, new_id, now_ms};
use folio_core::export::export_documents;
use folio_core::{catalog, import, store};

struct Temp(PathBuf);

impl Temp {
    fn new(tag: &str) -> Self {
        let dir = std::env::temp_dir().join(new_id(tag));
        fs::create_dir_all(&dir).unwrap();
        Self(dir)
    }
}

impl Drop for Temp {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn fixtures() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap().parent().unwrap().join("fixtures")
}

fn doc_by_file(lib: &Library, filename: &str) -> String {
    lib.read(|c| {
        Ok(c.query_row(
            "SELECT d.id FROM document d JOIN revision r ON r.id = d.current_revision_id WHERE r.original_filename = ?1",
            [filename],
            |r| r.get(0),
        )?)
    })
    .unwrap()
}

fn update(lib: &Library, id: &str, changes: Vec<DocumentChange>) {
    let expected_version = catalog::get_document(lib, id).unwrap().version;
    let out = catalog::update_document(
        lib,
        UpdateDocumentRequest { document_id: id.into(), expected_version, changes, mutation_id: new_id("m") },
    )
    .unwrap();
    assert!(matches!(out, UpdateOutcome::Updated { .. }));
}

fn export(lib: &Library, dest: &Path, use_titles: bool, on_conflict: ExportConflict) -> ExportReceipt {
    export_documents(
        lib,
        ExportRequest {
            document_ids: None,
            destination_dir: dest.display().to_string(),
            use_titles,
            include_manifest: true,
            on_conflict,
        },
    )
    .unwrap()
}

/// Relative path (with `/`) -> bytes of every file under `dir`.
fn tree(dir: &Path) -> BTreeMap<String, Vec<u8>> {
    fn walk(root: &Path, dir: &Path, out: &mut BTreeMap<String, Vec<u8>>) {
        for e in fs::read_dir(dir).unwrap() {
            let p = e.unwrap().path();
            if p.is_dir() {
                walk(root, &p, out);
            } else {
                let rel = p.strip_prefix(root).unwrap().to_string_lossy().replace('\\', "/");
                out.insert(rel, fs::read(&p).unwrap());
            }
        }
    }
    let mut out = BTreeMap::new();
    walk(dir, dir, &mut out);
    out
}

/// RFC 4180 rows (quoted fields, doubled quotes, CRLF), BOM stripped.
fn parse_csv(text: &str) -> Vec<Vec<String>> {
    let text = text.strip_prefix('\u{feff}').unwrap();
    let (mut rows, mut row, mut field, mut quoted) = (Vec::new(), Vec::new(), String::new(), false);
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        match (c, quoted) {
            ('"', true) if chars.peek() == Some(&'"') => {
                field.push('"');
                chars.next();
            }
            ('"', _) => quoted = !quoted,
            (',', false) => row.push(std::mem::take(&mut field)),
            ('\r', false) => {}
            ('\n', false) => {
                row.push(std::mem::take(&mut field));
                rows.push(std::mem::take(&mut row));
            }
            (c, _) => field.push(c),
        }
    }
    rows
}

#[test]
fn export_hostile_titles_manifest_and_conflicts() {
    let (src, out) = (Temp::new("folio-x-src"), Temp::new("folio-x-out"));
    let lib = Library::open(&src.0).unwrap();
    import::import_batch(
        &lib,
        ImportBatchRequest {
            paths: vec![fixtures().display().to_string()],
            keep_subfolders: false,
            target_folder_id: None,
            on_duplicate: DuplicatePolicy::Skip,
            idempotency_key: new_id("k"),
        },
    )
    .unwrap();

    // The jointly owned lease.
    let lease = doc_by_file(&lib, "lease_scanned.pdf");
    let home = catalog::save_folder(&lib, FolderInput { id: None, name: "Home".into(), parent_id: None }).unwrap();
    let apt =
        catalog::save_folder(&lib, FolderInput { id: None, name: "Apartment".into(), parent_id: Some(home.id) }).unwrap();
    let contract = catalog::save_category(&lib, CategoryInput { id: None, name: "Contract".into(), color: None }).unwrap();
    let tag = |n: &str| catalog::save_tag(&lib, TagInput { id: None, name: n.into() }).unwrap().id;
    let person =
        |n: &str| catalog::save_person(&lib, PersonInput { id: None, name: n.into(), note: None, aliases: vec![] }).unwrap().id;
    let (rent, signed, selman, ada) = (tag("Rent"), tag("Signed"), person("Selman"), person("Ada"));
    let tenant = |id: &str| PersonLink { person_id: id.into(), role: Some("Tenant".into()) };
    update(
        &lib,
        &lease,
        vec![
            DocumentChange::SetTitle { title: "Apartment lease".into() },
            DocumentChange::SetFolder { folder_id: Some(apt.id.clone()) },
            DocumentChange::SetCategory { category_id: Some(contract.id.clone()) },
            DocumentChange::AddTags { tag_ids: vec![rent, signed] },
            DocumentChange::AddPeople { people: vec![tenant(&selman), tenant(&ada)] },
            DocumentChange::SetDate {
                date: Some(DocDate { value: "2026-03-01".into(), precision: DatePrecision::Day, source: DateSource::User }),
            },
        ],
    );
    let lease_rev = catalog::get_document(&lib, &lease).unwrap().revision_id;
    lib.write(|tx| {
        tx.execute(
            "INSERT INTO text_correction (revision_id, ordinal, start_offset, end_offset, original, replacement, created_at)
             VALUES (?1, 2, 10, 18, 'deposlt', 'deposit', ?2)",
            (&lease_rev, now_ms()),
        )?;
        Ok(())
    })
    .unwrap();
    // Notes on the lease: a formula-shaped one (the newer) and one with line breaks.
    let note = |body: &str, created_at: i64| {
        let req = AddNoteRequest { document_id: lease.clone(), body: body.into(), mutation_id: new_id("m") };
        let id = catalog::add_note(&lib, req).unwrap().note.id;
        lib.write(|tx| Ok(tx.execute("UPDATE document_note SET created_at = ?2 WHERE id = ?1", (&id, created_at))?)).unwrap();
    };
    note("Keys returned\r\n\r\nto the \"agent\"", 951_782_400_000); // 2000-02-29
    note("=HYPERLINK(\"http://x\") is what the landlord owes", 1_797_115_815_000); // 2026-12-12
    let lease_notes = catalog::list_notes(&lib, &lease).unwrap();
    assert_eq!(lease_notes.len(), 2);

    // Hostile titles.
    let long = "x".repeat(300);
    let hostile = [
        ("INV-2026-0031.pdf", "CON"),
        ("Policy_2026_Family.pdf", "a/b:c*?.pdf"),
        ("SignalBank_2026_12.pdf", long.as_str()),
        ("Forma_FY2026_Report.pdf", "Same title"),
        ("LX1805_BoardingPass.pdf", "Same title"),
        ("notes.txt", "=HYPERLINK(\"http://x\")  . ."),
    ];
    for (file, title) in hostile {
        update(&lib, &doc_by_file(&lib, file), vec![DocumentChange::SetTitle { title: title.into() }]);
    }
    let trashed = doc_by_file(&lib, "notes.md");
    catalog::trash_documents(&lib, DocumentIdsRequest { document_ids: vec![trashed.clone()], mutation_id: new_id("m") })
        .unwrap();
    let active = catalog::sidebar(&lib).unwrap().status.document_count;

    // A file the user already has where one export file would go.
    let dest = out.0.join("by-title");
    fs::create_dir(&dest).unwrap();
    fs::write(dest.join("_CON.pdf"), b"user's own file").unwrap();

    let first = export(&lib, &dest, true, ExportConflict::Rename);
    assert_eq!((first.written, first.skipped), (active, 0));
    let files = tree(&dest);
    assert_eq!(files["_CON.pdf"], b"user's own file", "never overwritten");
    for name in [
        "_CON (2).pdf",
        "a_b_c__.pdf",
        "Same title.pdf",
        "Same title (2).pdf",
        "Home/Apartment/Apartment lease.pdf",
        "=HYPERLINK(_http___x_).txt",
        "folio-export.json",
        "folio-export.csv",
    ] {
        assert!(files.contains_key(name), "missing {name}: {:?}", files.keys());
    }
    let long_name = files.keys().find(|k| k.starts_with("xxxx")).unwrap();
    assert!(long_name.len() <= 150 && long_name.ends_with(".pdf"), "{long_name}");
    for name in files.keys() {
        for part in name.split('/') {
            assert!(!part.ends_with('.') && !part.ends_with(' ') && !part.contains(['<', '>', ':', '"', '\\', '|', '?', '*']), "{name}");
        }
    }
    assert!(!files.keys().any(|k| k.contains("notes.md")), "trashed document exported");
    assert_eq!(first.manifest_path.as_deref(), Some(dest.join("folio-export.json").display().to_string().as_str()));

    // Manifest: versioned, checksums match the files, the lease's links round-trip.
    let manifest: serde_json::Value = serde_json::from_slice(&files["folio-export.json"]).unwrap();
    assert_eq!(manifest["format"], "folio-export");
    assert_eq!(manifest["version"], 1);
    let docs = manifest["documents"].as_array().unwrap();
    assert_eq!(docs.len() as u32, active);
    for d in docs {
        let file = d["file"].as_str().unwrap();
        let (sha, size) = store::hash_file(&dest.join(file)).unwrap();
        assert_eq!((d["sha256"].as_str().unwrap(), d["sizeBytes"].as_u64().unwrap()), (sha.as_str(), size), "{file}");
        assert_eq!(d["status"], "written");
    }
    let l = docs.iter().find(|d| d["id"] == lease.as_str()).unwrap();
    assert_eq!(l["file"], "Home/Apartment/Apartment lease.pdf");
    assert_eq!(l["originalFilename"], "lease_scanned.pdf");
    assert_eq!(l["folder"], serde_json::json!(["Home", "Apartment"]));
    assert_eq!(l["category"], "Contract");
    assert_eq!(l["tags"], serde_json::json!(["Rent", "Signed"]));
    // People keep the order they were added in.
    let people: Vec<(String, String)> = l["people"]
        .as_array()
        .unwrap()
        .iter()
        .map(|p| (p["name"].as_str().unwrap().into(), p["role"].as_str().unwrap().into()))
        .collect();
    assert_eq!(people, [("Selman".into(), "Tenant".into()), ("Ada".into(), "Tenant".into())]);
    assert_eq!(l["date"]["value"], "2026-03-01");
    assert_eq!(l["corrections"][0]["replacement"], "deposit");
    assert_eq!(l["corrections"][0]["page"], 2);
    // Notes as written (line breaks and all), newest first; none on the other documents.
    let want: Vec<serde_json::Value> = lease_notes
        .iter()
        .map(|n| serde_json::json!({ "id": n.id, "body": n.body, "createdAt": n.created_at, "updatedAt": n.updated_at }))
        .collect();
    assert_eq!(l["notes"], serde_json::Value::Array(want));
    assert_eq!(l["notes"][0]["body"], "=HYPERLINK(\"http://x\") is what the landlord owes");
    assert_eq!(l["notes"][1]["body"], "Keys returned\r\n\r\nto the \"agent\"");
    assert_eq!(l["notes"][1]["createdAt"], 951_782_400_000i64);
    assert!(docs.iter().filter(|d| d["id"] != lease.as_str()).all(|d| d["notes"] == serde_json::json!([])));

    // CSV: one header plus a row per document, same facts.
    let rows = parse_csv(std::str::from_utf8(&files["folio-export.csv"]).unwrap());
    let header = &rows[0];
    assert_eq!(rows.len() as u32, active + 1);
    let col = |name: &str| header.iter().position(|h| h == name).unwrap();
    let row = rows.iter().find(|r| r[col("file")] == "Home/Apartment/Apartment lease.pdf").unwrap();
    assert_eq!(row[col("tags")], "Rent; Signed");
    assert_eq!(row[col("people")], "Selman (Tenant); Ada (Tenant)");
    assert_eq!(row[col("folder")], "Home / Apartment");
    assert_eq!(row[col("category")], "Contract");
    assert_eq!(row[col("date")], "2026-03-01");
    assert_eq!(row[col("corrections")], "p2: deposlt -> deposit");
    // Notes: the last column, dated, one line each; the date in front keeps a note that
    // starts with `=` from ever opening the cell as a formula.
    assert_eq!(header.last().map(String::as_str), Some("notes"));
    assert_eq!(
        row[col("notes")],
        "2026-12-12: =HYPERLINK(\"http://x\") is what the landlord owes; 2000-02-29: Keys returned to the \"agent\""
    );
    for r in &rows[1..] {
        assert_eq!(r.len(), header.len(), "{r:?}");
        assert!(!r[col("notes")].starts_with(['=', '+', '-', '@', '\t', '\r']), "{}", r[col("notes")]);
        assert!(r[col("notes")].is_empty() || r[col("file")] == "Home/Apartment/Apartment lease.pdf");
    }
    let formula = rows.iter().find(|r| r[col("title")].contains("HYPERLINK")).unwrap();
    assert!(formula[col("title")].starts_with("'="), "formula neutralised: {}", formula[col("title")]);

    // Again with skip: nothing written, nothing touched, a second manifest beside the first.
    let second = export(&lib, &dest, true, ExportConflict::Skip);
    assert_eq!((second.written, second.skipped), (0, active));
    let after = tree(&dest);
    for (name, bytes) in &files {
        assert_eq!(&after[name], bytes, "{name} changed");
    }
    assert_eq!(after.len(), files.len() + 2);
    assert!(after.contains_key("folio-export (2).json") && after.contains_key("folio-export (2).csv"));
    let skipped: serde_json::Value = serde_json::from_slice(&after["folio-export (2).json"]).unwrap();
    assert!(skipped["documents"].as_array().unwrap().iter().all(|d| d["status"] == "skippedExisting" && d["file"].is_null()));

    // And with rename: everything written again under new names, nothing overwritten.
    let third = export(&lib, &dest, true, ExportConflict::Rename);
    assert_eq!((third.written, third.skipped), (active, 0));
    let renamed = tree(&dest);
    for (name, bytes) in &after {
        assert_eq!(&renamed[name], bytes, "{name} changed");
    }
    assert_eq!(renamed.len(), after.len() + active as usize + 2);
    assert!(renamed.contains_key("Home/Apartment/Apartment lease (2).pdf"));

    // Original filenames, an explicit selection including a trashed document.
    let plain = out.0.join("plain");
    fs::create_dir(&plain).unwrap();
    let r = export_documents(
        &lib,
        ExportRequest {
            document_ids: Some(vec![lease.clone(), trashed.clone(), lease.clone()]),
            destination_dir: plain.display().to_string(),
            use_titles: false,
            include_manifest: false,
            on_conflict: ExportConflict::Skip,
        },
    )
    .unwrap();
    assert_eq!((r.written, r.skipped, r.manifest_path), (2, 0, None));
    let plain_files = tree(&plain);
    assert_eq!(plain_files.keys().collect::<Vec<_>>(), ["Home/Apartment/lease_scanned.pdf", "notes.md"]);
    assert_eq!(plain_files["notes.md"], fs::read(fixtures().join("notes.md")).unwrap());

    // Unknown IDs and a missing destination fail before writing anything.
    let bad = |ids: Option<Vec<String>>, dir: &Path| {
        export_documents(
            &lib,
            ExportRequest {
                document_ids: ids,
                destination_dir: dir.display().to_string(),
                use_titles: true,
                include_manifest: true,
                on_conflict: ExportConflict::Rename,
            },
        )
        .unwrap_err()
        .class()
    };
    let empty = out.0.join("empty");
    fs::create_dir(&empty).unwrap();
    assert_eq!(bad(Some(vec!["d_nope".into()]), &empty), "notFound");
    assert_eq!(fs::read_dir(&empty).unwrap().count(), 0);
    assert_eq!(bad(None, &out.0.join("unplugged")), "notFound");
    assert!(!out.0.join("unplugged").exists());
}
