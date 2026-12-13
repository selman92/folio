#[path = "suggest_data/common.rs"]
mod common;

use std::path::PathBuf;
use std::sync::atomic::Ordering;

use common::*;
use folio_core::catalog;
use folio_core::contract::*;
use folio_core::db::{Library, new_id, now_ms};
use folio_core::extract::FLAG_ENGINE;
use folio_core::suggest;
use rusqlite::params;

fn shift_month(year: i32, month: u8, delta: i32) -> (i32, u8) {
    let total = year * 12 + (month as i32 - 1) + delta;
    (total.div_euclid(12), (total.rem_euclid(12) + 1) as u8)
}

fn month_start_ms(year: i32, month: u8) -> i64 {
    let m = time::Month::try_from(month).unwrap();
    let date = time::Date::from_calendar_date(year, m, 1).unwrap();
    (date.midnight().assume_utc().unix_timestamp_nanos() / 1_000_000) as i64
}

fn seed_doc_with_rev(
    lib: &Library,
    title: &str,
    size: i64,
    added_at: i64,
    doc_date: Option<(&str, &str)>,
    review_state: &str,
    category_id: Option<&str>,
) -> (String, String) {
    let l = lib.id().to_owned();
    lib.write(|c| {
        let (blob, doc, rev) = (new_id("b"), new_id("d"), new_id("r"));
        let sha = blob[2..].repeat(2);
        c.execute(
            "INSERT INTO blob (id, library_id, sha256, size, media_type, created_at)
             VALUES (?1, ?2, ?3, ?4, 'application/pdf', ?5)",
            params![blob, l, sha, size, added_at],
        )?;
        c.execute(
            "INSERT INTO document (id, library_id, title, doc_date, doc_date_precision, doc_date_source, added_at, category_id, review_state, current_revision_id)
             VALUES (?1, ?2, ?3, ?4, ?5, CASE WHEN ?4 IS NULL THEN NULL ELSE 'document' END, ?6, ?7, ?8, ?9)",
            params![
                doc,
                l,
                title,
                doc_date.map(|d| d.0),
                doc_date.map(|d| d.1),
                added_at,
                category_id,
                review_state,
                rev,
            ],
        )?;
        c.execute(
            "INSERT INTO revision (id, library_id, document_id, blob_id, original_filename, capture_source, page_count, created_at)
             VALUES (?1, ?2, ?3, ?4, 'doc.pdf', 'import', 1, ?5)",
            params![rev, l, doc, blob, added_at],
        )?;
        Ok((doc, rev))
    })
    .unwrap()
}

fn add_job(lib: &Library, rev_id: &str, stage: &str, ordinal: i64, engine: &str, state: &str, err_class: Option<&str>) {
    let l = lib.id().to_owned();
    lib.write(|c| {
        c.execute(
            "INSERT INTO job (library_id, stage, revision_id, ordinal, engine_version, state, error_class, error_message, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'err', 0, 0)",
            params![l, stage, rev_id, ordinal, engine, state, err_class],
        )?;
        Ok(())
    })
    .unwrap();
}

#[test]
fn home_summary_ignores_old_revisions_dedups_inbox_plus_flag_and_checks_window_boundaries() {
    let t = TempLibrary::new();
    let lib = t.lib();
    let now = now_ms();
    let dt = time::OffsetDateTime::from_unix_timestamp(now.div_euclid(1000)).unwrap();
    let (cy, cm) = (dt.year(), dt.month() as u8);
    let (m0y, m0m) = shift_month(cy, cm, -11);
    let m0_start = month_start_ms(m0y, m0m);
    let m0_ym = format!("{m0y:04}-{m0m:02}");
    let this_ym = format!("{cy:04}-{cm:02}");

    // 1. Multi-revision doc: old revision has failed jobs & queued index job; current revision is healthy!
    let (doc_multi, rev1) = seed_doc_with_rev(
        lib,
        "MultiRev",
        1111,
        m0_start, // exact start_ms boundary -> MUST be included in activity[0]
        Some((&format!("{cy:04}-01-01"), "year")),
        "reviewed",
        None,
    );
    add_job(lib, &rev1, "extract", 0, FLAG_ENGINE, "failed", Some("needsPassword"));
    add_job(lib, &rev1, "ocr", 0, FLAG_ENGINE, "failed", Some("unsupported"));
    add_job(lib, &rev1, "ocr", 1, "b2-ocr", "failed", Some("internal"));
    add_job(lib, &rev1, "index", 0, "idx", "queued", None);

    // Promote rev2 as current_revision_id
    let l = lib.id().to_owned();
    lib.write(|c| {
        let (blob2, rev2) = (new_id("b"), new_id("r"));
        c.execute(
            "INSERT INTO blob (id, library_id, sha256, size, media_type, created_at) VALUES (?1, ?2, ?3, 2222, 'application/pdf', ?4)",
            params![blob2, l, blob2[2..].repeat(2), m0_start],
        )?;
        c.execute(
            "INSERT INTO revision (id, library_id, document_id, blob_id, original_filename, capture_source, page_count, created_at, predecessor_id)
             VALUES (?1, ?2, ?3, ?4, 'doc2.pdf', 'import', 1, ?5, ?6)",
            params![rev2, l, doc_multi, blob2, m0_start, rev1],
        )?;
        c.execute("UPDATE document SET current_revision_id = ?2 WHERE id = ?1", params![doc_multi, rev2])?;
        Ok(())
    })
    .unwrap();

    // 2. Overlap doc: review_state = 'inbox' AND needsPassword -> must count ONCE in needs_review_count
    let (doc_overlap, rev_ov) = seed_doc_with_rev(
        lib,
        "InboxLocked",
        3333,
        m0_start - 1, // 1 ms BEFORE window -> excluded from activity[0]
        None,
        "inbox",
        None,
    );
    add_job(lib, &rev_ov, "extract", 0, FLAG_ENGINE, "failed", Some("needsPassword"));

    let s = catalog::home_summary(lib).unwrap();
    assert_eq!(s.document_count, 2);
    assert_eq!(s.total_bytes, 2222 + 3333, "uses rev2 size, not rev1");
    assert_eq!(s.inbox_count, 1);
    assert_eq!(s.pending_jobs, 0, "rev1 queued job ignored");
    assert_eq!(s.indexed_count, 1, "MultiRev is indexed on rev2; InboxLocked has needsPassword? Wait!");
    assert_eq!(s.attention.needs_password, 1);
    assert_eq!(s.attention.ocr_unavailable, 0);
    assert_eq!(s.attention.failed_jobs, 0);
    assert_eq!(s.attention.total_flagged_docs, 1);
    assert_eq!(s.needs_review_count, 1, "overlap counted once");
    assert_eq!(s.needs_review_items.len(), 1);
    assert_eq!(s.needs_review_items[0].id, doc_overlap);

    // All uncategorized
    assert_eq!(s.categories.len(), 1);
    assert_eq!(s.categories[0].name, "Uncategorized");
    assert_eq!(s.categories[0].count, 2);

    // Exact boundary check
    assert_eq!(s.activity[0].month, m0_ym);
    assert_eq!(s.activity[0].added_count, 1, "m0_start included, m0_start-1 excluded");
    // Year-only date YYYY-01-01 counted in YYYY-01 if YYYY-01 is within window
    let jan_ym = format!("{cy:04}-01");
    if let Some(jan) = s.activity.iter().find(|p| p.month == jan_ym) {
        assert_eq!(jan.doc_date_count, 1);
    }
    assert_eq!(s.activity[11].month, this_ym);
}

#[test]
fn multi_level_bilingual_folder_merge_and_reverse_undo_work_in_sqlite() {
    let t = TempLibrary::new();
    let lib = t.lib();

    let f_rcpts = folder(lib, "Receipts", None);
    let f_groc = folder(lib, "Groceries", Some(&f_rcpts));
    let f_org = folder(lib, "Organic", Some(&f_groc));

    let f_fisler = folder(lib, "Fişler", None);
    let f_market = folder(lib, "Market", Some(&f_fisler));
    let f_organics = folder(lib, "Organics", Some(&f_market));
    let f_elec = folder(lib, "Electronics", Some(&f_fisler));

    let d1 = seed_doc(lib, "Doc1", &["receipt"]);
    let d2 = seed_doc(lib, "Doc2", &["receipt"]);
    let d3 = seed_doc(lib, "Doc3", &["receipt"]);
    let d4 = seed_doc(lib, "Doc4", &["receipt"]);

    let file = |doc_id: &str, fld_id: &str| {
        let v = catalog::get_document(lib, doc_id).unwrap().version;
        catalog::update_document(
            lib,
            UpdateDocumentRequest {
                document_id: doc_id.into(),
                expected_version: v,
                changes: vec![DocumentChange::SetFolder { folder_id: Some(fld_id.into()) }],
                mutation_id: new_id("m"),
            },
        )
        .unwrap();
    };
    file(&d1, &f_fisler);
    file(&d2, &f_market);
    file(&d3, &f_organics);
    file(&d4, &f_elec);

    let view = catalog::save_saved_view(
        lib,
        SavedViewInput {
            id: None,
            name: "Market View".into(),
            filters: Filters { folder_ids: vec![f_market.clone()], ..Filters::default() },
        },
    )
    .unwrap();

    // Bottom-up merge: depth 2 -> depth 1 -> depth 0
    let merge = |src: &str, dst: &str| -> String {
        catalog::delete_entity(
            lib,
            DeleteEntityRequest {
                kind: CatalogKind::Folder,
                id: src.into(),
                replace_with: Some(dst.into()),
                dry_run: false,
                mutation_id: new_id("m"),
            },
        )
        .unwrap()
        .undo_id
        .unwrap()
    };

    let u1 = merge(&f_organics, &f_org);
    let u2 = merge(&f_market, &f_groc);
    let u3 = merge(&f_fisler, &f_rcpts);

    assert_eq!(catalog::get_document(lib, &d1).unwrap().folder_id.as_deref(), Some(f_rcpts.as_str()));
    assert_eq!(catalog::get_document(lib, &d2).unwrap().folder_id.as_deref(), Some(f_groc.as_str()));
    assert_eq!(catalog::get_document(lib, &d3).unwrap().folder_id.as_deref(), Some(f_org.as_str()));
    assert_eq!(catalog::get_document(lib, &d4).unwrap().folder_id.as_deref(), Some(f_elec.as_str()));

    let side = catalog::sidebar(lib).unwrap();
    assert!(!side.folders.iter().any(|f| f.id == f_fisler || f.id == f_market || f.id == f_organics));
    // Electronics was reparented cleanly under Receipts
    assert_eq!(side.folders.iter().find(|f| f.id == f_elec).unwrap().parent_id.as_deref(), Some(f_rcpts.as_str()));
    let v_after = side.saved_views.iter().find(|v| v.id == view.id).unwrap();
    assert!(!v_after.broken);
    assert_eq!(v_after.filters.folder_ids, vec![f_groc.clone()]);

    // Reverse-order undo (u3 -> u2 -> u1) MUST succeed cleanly with 0 skipped!
    for u in [u3, u2, u1] {
        let rep = catalog::undo(lib, &u).unwrap();
        assert!(rep.skipped.is_empty(), "unexpected skipped: {:?}", rep.skipped);
    }

    assert_eq!(catalog::get_document(lib, &d1).unwrap().folder_id.as_deref(), Some(f_fisler.as_str()));
    assert_eq!(catalog::get_document(lib, &d2).unwrap().folder_id.as_deref(), Some(f_market.as_str()));
    assert_eq!(catalog::get_document(lib, &d3).unwrap().folder_id.as_deref(), Some(f_organics.as_str()));
    let side_undo = catalog::sidebar(lib).unwrap();
    assert_eq!(side_undo.folders.iter().find(|f| f.id == f_elec).unwrap().parent_id.as_deref(), Some(f_fisler.as_str()));
    assert_eq!(side_undo.saved_views.iter().find(|v| v.id == view.id).unwrap().filters.folder_ids, vec![f_market]);
}

#[test]
fn taxonomy_strict_still_maps_bilingual_synonyms_while_dropping_unknowns() {
    suggest::CLI_TIMEOUT_MS.store(8_000, Ordering::Relaxed);
    let t = TempLibrary::new();
    let lib = t.lib();
    let tax = taxonomy(lib);
    let record: PathBuf = std::env::temp_dir().join(new_id("folio-strict-cli")).with_extension("json");
    fake_cli(lib, &record, "bilingual-duplicates");
    set_ai(lib, |ai| ai.taxonomy_strict = true);
    let doc = seed_doc(lib, "IMG_4821", &[RECEIPT]);

    suggest::generate(lib, &doc).unwrap();
    let s = pending(lib, &doc);

    // "newCategory": "Fiş" -> mapped to existing "Receipt" ID even with taxonomy_strict = true!
    assert_eq!(
        field(&s, FieldKey::Category).unwrap().change,
        DocumentChange::SetCategory { category_id: Some(tax.receipt) }
    );
    // "newFolder": "Ev / Mobilya" -> parent "Ev" matched "Home", child "Mobilya" unknown -> dropped under strict!
    assert!(field(&s, FieldKey::Folder).is_none());

    let _ = std::fs::remove_file(&record);
    let _ = std::fs::remove_file(PathBuf::from(format!("{}.stdin", record.display())));
}

#[test]
fn regression_new_tags_dedup_mishandles_e_es_en_singulars() {
    suggest::CLI_TIMEOUT_MS.store(8_000, Ordering::Relaxed);
    let t = TempLibrary::new();
    let lib = t.lib();
    let script = t.dir.join("tags_cli.js");
    std::fs::write(
        &script,
        r#"process.stdin.resume();
process.stdin.on('end', () => {
  process.stdout.write(JSON.stringify({
    title: 'Test Document',
    newTags: ['file', 'files', 'plan', 'plane'],
    evidence: [{ page: 1, text: 'CUSTOMER / ADA KAYA' }]
  }));
});"#,
    )
    .unwrap();
    let cmd = format!("node \"{}\"", script.display());
    let req = EnableCliProviderRequest { cli_preset: CliPreset::Custom, cli_command: cmd };
    suggest::enable_cli_provider(lib, req, |_| true).unwrap();

    let doc = seed_doc(lib, "IMG_4821", &[RECEIPT]);
    suggest::generate(lib, &doc).unwrap();
    let s = pending(lib, &doc);
    let tags_f = field(&s, FieldKey::Tags).unwrap();
    // "file" and "files" MUST dedup to 1 tag ("file"), while "plan" and "plane" are distinct words and MUST both survive!
    assert_eq!(tags_f.create_names, vec!["file", "plan", "plane"]);
}

#[test]
fn follow_up_sibilant_and_us_is_new_tags_dedup() {
    suggest::CLI_TIMEOUT_MS.store(8_000, Ordering::Relaxed);
    let t = TempLibrary::new();
    let lib = t.lib();
    let script = t.dir.join("sibilant_cli.js");
    std::fs::write(
        &script,
        r#"process.stdin.resume();
process.stdin.on('end', () => {
  process.stdout.write(JSON.stringify({
    title: 'Test Document',
    newTags: ['case', 'cases', 'bus', 'buses', 'status', 'analysis'],
    evidence: [{ page: 1, text: 'CUSTOMER / ADA KAYA' }]
  }));
});"#,
    )
    .unwrap();
    let cmd = format!("node \"{}\"", script.display());
    let req = EnableCliProviderRequest { cli_preset: CliPreset::Custom, cli_command: cmd };
    suggest::enable_cli_provider(lib, req, |_| true).unwrap();

    let doc = seed_doc(lib, "IMG_4821", &[RECEIPT]);
    suggest::generate(lib, &doc).unwrap();
    let s = pending(lib, &doc);
    let tags_f = field(&s, FieldKey::Tags).unwrap();
    assert_eq!(tags_f.create_names, vec!["case", "bus", "status", "analysis"]);
}

