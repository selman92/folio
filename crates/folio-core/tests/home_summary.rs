use folio_core::catalog;
use folio_core::contract::{CategoryInput, DocumentFlag, FolderInput, ReviewState};
use folio_core::db::{Library, new_id, now_ms};
use folio_core::extract::FLAG_ENGINE;
use rusqlite::params;

struct TempLib {
    lib: Option<Library>,
    dir: std::path::PathBuf,
}

impl TempLib {
    fn new() -> Self {
        let dir = std::env::temp_dir().join(new_id("folio-home-test"));
        Self { lib: Some(Library::open(&dir).unwrap()), dir }
    }

    fn lib(&self) -> &Library {
        self.lib.as_ref().unwrap()
    }
}

impl Drop for TempLib {
    fn drop(&mut self) {
        self.lib.take();
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

struct DocSeed<'a> {
    title: &'a str,
    size: i64,
    added_at: i64,
    doc_date: Option<&'a str>,
    folder_id: Option<&'a str>,
    category_id: Option<&'a str>,
    starred: bool,
    review_state: &'a str,
    trashed_at: Option<i64>,
    missing_blob: bool,
}

fn seed_doc(lib: &Library, d: DocSeed<'_>) -> (String, String) {
    let l = lib.id().to_owned();
    lib.write(|c| {
        let (blob, doc, rev) = (new_id("b"), new_id("d"), new_id("r"));
        let sha = blob[2..].repeat(2);
        let missing_at = d.missing_blob.then_some(d.added_at);
        c.execute(
            "INSERT INTO blob (id, library_id, sha256, size, media_type, created_at, missing_at)
             VALUES (?1, ?2, ?3, ?4, 'application/pdf', ?5, ?6)",
            params![blob, l, sha, d.size, d.added_at, missing_at],
        )?;
        c.execute(
            "INSERT INTO document (id, library_id, title, doc_date, doc_date_precision, doc_date_source, added_at, folder_id, category_id, starred, review_state, current_revision_id, trashed_at)
             VALUES (?1, ?2, ?3, ?4, CASE WHEN ?4 IS NULL THEN NULL ELSE 'day' END, CASE WHEN ?4 IS NULL THEN NULL ELSE 'document' END, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
            params![
                doc,
                l,
                d.title,
                d.doc_date,
                d.added_at,
                d.folder_id,
                d.category_id,
                i32::from(d.starred),
                d.review_state,
                rev,
                d.trashed_at
            ],
        )?;
        c.execute(
            "INSERT INTO revision (id, library_id, document_id, blob_id, original_filename, capture_source, page_count, created_at)
             VALUES (?1, ?2, ?3, ?4, 'doc.pdf', 'import', 1, ?5)",
            params![rev, l, doc, blob, d.added_at],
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

fn shift_month(year: i32, month: u8, delta: i32) -> (i32, u8) {
    let total = year * 12 + (month as i32 - 1) + delta;
    (total.div_euclid(12), (total.rem_euclid(12) + 1) as u8)
}

fn month_mid_ms(year: i32, month: u8) -> i64 {
    let m = time::Month::try_from(month).unwrap();
    let date = time::Date::from_calendar_date(year, m, 15).unwrap();
    (date.midnight().assume_utc().unix_timestamp_nanos() / 1_000_000) as i64
}

#[test]
fn empty_library_returns_zeroed_summary_and_12_months() {
    let t = TempLib::new();
    let s = catalog::home_summary(t.lib()).unwrap();
    assert_eq!(s.document_count, 0);
    assert_eq!(s.total_bytes, 0);
    assert_eq!(s.inbox_count, 0);
    assert_eq!(s.unfiled_count, 0);
    assert_eq!(s.starred_count, 0);
    assert_eq!(s.indexed_count, 0);
    assert_eq!(s.pending_jobs, 0);
    assert_eq!(s.added_this_month, 0);
    assert_eq!(s.added_last_month, 0);
    assert_eq!(s.needs_review_count, 0);
    assert!(s.categories.is_empty());
    assert!(s.needs_review_items.is_empty());
    assert_eq!(s.activity.len(), 12);

    let now_dt = time::OffsetDateTime::from_unix_timestamp(now_ms().div_euclid(1000)).unwrap();
    let expected_last = format!("{:04}-{:02}", now_dt.year(), now_dt.month() as u8);
    assert_eq!(s.activity[11].month, expected_last);
}

#[test]
fn home_summary_computes_counts_attention_categories_activity_and_review_items() {
    let t = TempLib::new();
    let lib = t.lib();
    let now = now_ms();
    let dt = time::OffsetDateTime::from_unix_timestamp(now.div_euclid(1000)).unwrap();
    let (cy, cm) = (dt.year(), dt.month() as u8);

    let this_month_ms = month_mid_ms(cy, cm);
    let (ly, lm) = shift_month(cy, cm, -1);
    let last_month_ms = month_mid_ms(ly, lm);
    let (m3y, m3m) = shift_month(cy, cm, -3);
    let three_months_ago_ms = month_mid_ms(m3y, m3m);
    let (old_y, old_m) = shift_month(cy, cm, -14);
    let fourteen_months_ago_ms = month_mid_ms(old_y, old_m);

    let this_ym = format!("{cy:04}-{cm:02}");
    let last_ym = format!("{ly:04}-{lm:02}");
    let m3_ym = format!("{m3y:04}-{m3m:02}");
    let old_ym = format!("{old_y:04}-{old_m:02}");

    let folder = catalog::save_folder(lib, FolderInput { id: None, name: "Finance".into(), parent_id: None }).unwrap();
    let cat_invoice = catalog::save_category(lib, CategoryInput { id: None, name: "Invoice".into(), color: Some("#3B6CB7".into()) }).unwrap();
    let cat_receipt = catalog::save_category(lib, CategoryInput { id: None, name: "Receipt".into(), color: Some("#C67D24".into()) }).unwrap();

    // 1. Reviewed, filed, starred, this month, with doc_date in m3.
    let (d1, _) = seed_doc(
        lib,
        DocSeed {
            title: "Healthy Filed",
            size: 1000,
            added_at: this_month_ms,
            doc_date: Some(&format!("{m3_ym}-10")),
            folder_id: Some(&folder.id),
            category_id: Some(&cat_invoice.id),
            starred: true,
            review_state: "reviewed",
            trashed_at: None,
            missing_blob: false,
        },
    );

    // 2. Reviewed, needsPassword flag, added 3 months ago (should prioritize FIRST in needs_review_items!).
    let (d2_locked, r2) = seed_doc(
        lib,
        DocSeed {
            title: "Locked PDF",
            size: 2000,
            added_at: three_months_ago_ms,
            doc_date: Some(&format!("{this_ym}-02")),
            folder_id: Some(&folder.id),
            category_id: Some(&cat_invoice.id),
            starred: false,
            review_state: "reviewed",
            trashed_at: None,
            missing_blob: false,
        },
    );
    add_job(lib, &r2, "extract", 0, FLAG_ENGINE, "failed", Some("needsPassword"));

    // 3. Reviewed, poorScan flag, added last month.
    let (d3_poor, r3) = seed_doc(
        lib,
        DocSeed {
            title: "Poor Scan",
            size: 3000,
            added_at: last_month_ms,
            doc_date: Some(&format!("{last_ym}-05")),
            folder_id: None,
            category_id: Some(&cat_receipt.id),
            starred: false,
            review_state: "reviewed",
            trashed_at: None,
            missing_blob: false,
        },
    );
    add_job(lib, &r3, "extract", 0, FLAG_ENGINE, "failed", Some("poorScan"));

    // 4. Reviewed, ocrUnavailable flag + failed non-flag job on 2 pages (counts as 1 failed_jobs doc).
    let (d4_ocr, r4) = seed_doc(
        lib,
        DocSeed {
            title: "OCR Missing",
            size: 4000,
            added_at: last_month_ms + 100,
            doc_date: None,
            folder_id: None,
            category_id: None,
            starred: false,
            review_state: "reviewed",
            trashed_at: None,
            missing_blob: false,
        },
    );
    add_job(lib, &r4, "ocr", 0, FLAG_ENGINE, "failed", Some("unsupported"));
    add_job(lib, &r4, "ocr", 1, "b2-ocr", "failed", Some("internal"));
    add_job(lib, &r4, "ocr", 2, "b2-ocr", "failed", Some("internal"));

    // 5..9: 5 Inbox documents (unflagged), added this month / last month / older.
    let mut inbox_ids = Vec::new();
    for i in 0..5 {
        let added = this_month_ms + 1000 + i * 10;
        let (id, rev) = seed_doc(
            lib,
            DocSeed {
                title: &format!("Inbox {i}"),
                size: 500,
                added_at: added,
                doc_date: Some(&format!("{old_ym}-12")), // outside 12m doc_date window
                folder_id: None,
                category_id: None,
                starred: i == 0,
                review_state: "inbox",
                trashed_at: None,
                missing_blob: false,
            },
        );
        if i == 0 {
            add_job(lib, &rev, "index", 0, "idx", "queued", None);
        }
        inbox_ids.push(id);
    }

    // 10. Old doc added 14 months ago (outside added_at 12m window, but still active & counted in totals).
    let (_, _) = seed_doc(
        lib,
        DocSeed {
            title: "Old Archive",
            size: 1500,
            added_at: fourteen_months_ago_ms,
            doc_date: None,
            folder_id: Some(&folder.id),
            category_id: Some(&cat_invoice.id),
            starred: false,
            review_state: "reviewed",
            trashed_at: None,
            missing_blob: false,
        },
    );

    // 11. Trashed document with flags & jobs (must be completely excluded).
    let (_, r_trash) = seed_doc(
        lib,
        DocSeed {
            title: "Trashed Locked",
            size: 99_999,
            added_at: this_month_ms,
            doc_date: Some(&format!("{this_ym}-01")),
            folder_id: None,
            category_id: None,
            starred: true,
            review_state: "inbox",
            trashed_at: Some(this_month_ms),
            missing_blob: true,
        },
    );
    add_job(lib, &r_trash, "extract", 0, FLAG_ENGINE, "failed", Some("needsPassword"));
    add_job(lib, &r_trash, "extract", 1, "b2", "failed", Some("io"));
    add_job(lib, &r_trash, "index", 0, "idx", "queued", None);

    let s = catalog::home_summary(lib).unwrap();

    // 10 active docs (1 + 1 + 1 + 1 + 5 + 1), trashed excluded.
    assert_eq!(s.document_count, 10);
    // 1000 + 2000 + 3000 + 4000 + 5*500 + 1500 = 14000
    assert_eq!(s.total_bytes, 14_000);
    assert_eq!(s.inbox_count, 5);
    // Unfiled: d3, d4, and 5 inbox docs = 7
    assert_eq!(s.unfiled_count, 7);
    // Starred: d1 and inbox[0] = 2
    assert_eq!(s.starred_count, 2);
    // Pending jobs: 1 queued index job on inbox[0]
    assert_eq!(s.pending_jobs, 1);
    // Indexed: d1, inbox[1..=4], old_doc = 6 (d2 extract failed, d3 extract failed, d4 ocr failed, inbox[0] queued)
    assert_eq!(s.indexed_count, 6);

    // Attention counts
    assert_eq!(s.attention.needs_password, 1);
    assert_eq!(s.attention.poor_scan, 1);
    assert_eq!(s.attention.ocr_unavailable, 1);
    assert_eq!(s.attention.failed_jobs, 1); // d4 counted once despite 2 failed pages
    assert_eq!(s.attention.total_flagged_docs, 3); // d2, d3, d4

    // Needs review: 3 flagged + 5 inbox = 8 total; items capped at 6 with flagged first!
    assert_eq!(s.needs_review_count, 8);
    assert_eq!(s.needs_review_items.len(), 6);
    let item_ids: Vec<&str> = s.needs_review_items.iter().map(|d| d.id.as_str()).collect();
    // Flagged docs ordered by added_at DESC: d4 (last_month+100), d3 (last_month), d2 (3 months ago)
    assert_eq!(&item_ids[0..3], &[d4_ocr.as_str(), d3_poor.as_str(), d2_locked.as_str()]);
    // Remaining 3 slots are newest inbox docs: inbox[4], inbox[3], inbox[2]
    assert_eq!(&item_ids[3..6], &[inbox_ids[4].as_str(), inbox_ids[3].as_str(), inbox_ids[2].as_str()]);
    assert!(s.needs_review_items[2].flags.contains(&DocumentFlag::NeedsPassword));
    assert_eq!(s.needs_review_items[3].review_state, ReviewState::Inbox);
    assert!(!item_ids.contains(&d1.as_str()));

    // Categories: Uncategorized (6 docs: d4 + 5 inbox, 6500 bytes), Invoice (3 docs: d1, d2, old, 4500 bytes), Receipt (1 doc: d3, 3000 bytes)
    assert_eq!(s.categories.len(), 3);
    assert_eq!(s.categories[0].name, "Uncategorized");
    assert_eq!(s.categories[0].category_id, None);
    assert_eq!(s.categories[0].count, 6);
    assert_eq!(s.categories[0].bytes, 6500);
    assert_eq!(s.categories[1].name, "Invoice");
    assert_eq!(s.categories[1].count, 3);
    assert_eq!(s.categories[1].bytes, 4500);
    assert_eq!(s.categories[2].name, "Receipt");
    assert_eq!(s.categories[2].count, 1);
    assert_eq!(s.categories[2].bytes, 3000);

    // 12-month activity
    assert_eq!(s.activity.len(), 12);
    // This month: d1 + 5 inbox = 6
    assert_eq!(s.added_this_month, 6);
    assert_eq!(s.activity[11].added_count, 6);
    assert_eq!(s.activity[11].doc_date_count, 1); // d2
    // Last month: d3 + d4 = 2
    assert_eq!(s.added_last_month, 2);
    assert_eq!(s.activity[10].added_count, 2);
    assert_eq!(s.activity[10].doc_date_count, 1); // d3
    // 3 months ago: d2 added_at, d1 doc_date
    assert_eq!(s.activity[8].added_count, 1);
    assert_eq!(s.activity[8].doc_date_count, 1);
}
