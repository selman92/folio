//! Exit test 6 and the plan §08 targets: 10,000 documents, 100,000 pages, 200 varied warm
//! queries, every list scope and sort, the sidebar, and search while 500 files import.
//! Run (the import needs PDFium and the OCR models):
//!   FOLIO_PDFIUM_PATH=… FOLIO_OCR_MODELS=… cargo test -p folio-core --release --test search_perf -- --ignored --nocapture
//!
//! Windows 11, release build, 2026-12 (median / p95 / p99 ms; runs vary about ±15%):
//!   search, 30 hits          before 21 / 117–130 / 143–149   after 14–19 / 79–93 / 100–109
//!   search in folder + tag   before 21 / 85–95 / 120–126     after 14–18 / 72–88 / 90–101
//!   filtered list, 30 rows   3.7 / 6.2 / 7.0 (unchanged)
//!   browse, 8 scopes x 4 sorts, 60 rows   4.8 / 8.8 / 9.3;  next page 7.4 / 9.1 / 9.4
//!   sidebar (with 013's folder/category indexes)   23 / 26 / 27  (39 / 44 / 44 before)
//!   load_documents 30 / 60 / 100 records   0.3 / 3.8 / 5.9 median
//!   first paint, fresh connections: open + sidebar + 60 rows   35 / 38  (52 / 56 before)
//!   500-file import (2 workers): 137 s, 1450 DocumentsChanged (10.6/s, 30 in the peak second);
//!     refetching sidebar + list per event kept the reader busy 67% of the time, data 1.6 s
//!     (median) to 8.7 s stale; search during it 44 / 145 / 211, list 2.7 / 25 / 97.
//! The search tail is bm25 over every match: ~40–55 ms for a word on all 100k pages.

mod search_common;

use std::collections::BTreeMap;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Mutex, mpsc};
use std::time::{Duration, Instant};

use folio_core::contract::{
    DuplicatePolicy, Filters, FolioEvent, ImportBatchRequest, ListDocumentsRequest, Scope, SearchRequest, SortOrder,
};
use folio_core::db::{Library, load_documents, name_key, new_id};
use folio_core::{catalog, import, jobs, search};
use rusqlite::params;
use search_common::TempLibrary;

/// p95 may exceed a target by this factor before the benchmark fails: runs on one machine
/// vary by about ±15%.
const NOISE: f64 = 1.25;

const DOCS: usize = 10_000;
const PAGES_PER_DOC: usize = 10;
const WORDS_PER_PAGE: usize = 150;
const VOCAB: usize = 30_000;

/// xorshift64*: deterministic, no dependency.
struct Rng(u64);
impl Rng {
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 >> 12;
        self.0 ^= self.0 << 25;
        self.0 ^= self.0 >> 27;
        self.0.wrapping_mul(0x2545_f491_4f6c_dd1d)
    }
    fn below(&mut self, n: usize) -> usize {
        (self.next() % n as u64) as usize
    }
    /// Zipf-like: small indexes are common, the tail is long.
    fn zipf(&mut self, n: usize) -> usize {
        let u = (self.next() >> 11) as f64 / (1u64 << 53) as f64;
        ((n as f64).powf(u) as usize).saturating_sub(1).min(n - 1)
    }
}

fn vocabulary(rng: &mut Rng) -> Vec<String> {
    const SYL: &[&str] = &[
        "ka", "ra", "si", "lo", "men", "tur", "an", "de", "po", "zi", "ış", "ık", "şe", "gü", "ne", "ço", "ba", "li",
        "ver", "nor", "th", "ex", "ul", "ta", "mi", "re", "sto", "qu", "fe", "dö",
    ];
    (0..VOCAB)
        .map(|_| (0..2 + rng.below(3)).map(|_| SYL[rng.below(SYL.len())]).collect::<String>())
        .collect()
}

fn seed(lib: &Library, rng: &mut Rng, vocab: &[String]) -> (Vec<String>, Vec<String>, Vec<String>) {
    let l = lib.id().to_owned();
    let (folders, tags, people) = lib
        .write(|c| {
            let ins = |table: &str, n: usize| -> rusqlite::Result<Vec<String>> {
                (0..n)
                    .map(|i| {
                        let id = format!("{}_{i}", &table[..1]);
                        let name = format!("{table} {i}");
                        match table {
                            "folder" => c.execute(
                                "INSERT INTO folder (id, library_id, parent_id, name, created_at) VALUES (?1, ?2, ?3, ?4, 0)",
                                params![id, l, (i >= 10).then(|| format!("f_{}", i % 10)), name],
                            ),
                            "person" => c.execute(
                                "INSERT INTO person (id, library_id, name, created_at) VALUES (?1, ?2, ?3, 0)",
                                params![id, l, name],
                            ),
                            _ => c.execute(
                                &format!("INSERT INTO {table} (id, library_id, name, name_key, created_at) VALUES (?1, ?2, ?3, ?4, 0)"),
                                params![id, l, name, name_key(&name)],
                            ),
                        }?;
                        Ok(id)
                    })
                    .collect()
            };
            let folders = ins("folder", 40)?;
            ins("category", 12)?;
            Ok((folders, ins("tag", 60)?, ins("person", 20)?))
        })
        .unwrap();

    for chunk in 0..DOCS / 500 {
        lib.write(|c| {
            let mut doc_stmt = c.prepare_cached(
                "INSERT INTO document (id, library_id, title, doc_date, doc_date_precision, doc_date_source, added_at,
                                       folder_id, category_id, starred, review_state, current_revision_id)
                 VALUES (?1, ?2, ?3, ?4, CASE WHEN ?4 IS NULL THEN NULL ELSE 'day' END,
                         CASE WHEN ?4 IS NULL THEN NULL ELSE 'document' END, ?5, ?6, ?7, ?8, ?9, ?10)",
            )?;
            let mut rev_stmt = c.prepare_cached(
                "INSERT INTO revision (id, library_id, document_id, blob_id, original_filename, capture_source, page_count, created_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, 'import', ?6, 0)",
            )?;
            let mut page_stmt = c.prepare_cached("INSERT INTO page (revision_id, ordinal, text) VALUES (?1, ?2, ?3)")?;
            for i in chunk * 500..(chunk + 1) * 500 {
                let (doc, rev, blob) = (format!("d_{i:05}"), format!("r_{i:05}"), format!("b_{i:05}"));
                c.execute(
                    "INSERT INTO blob (id, library_id, sha256, size, media_type, created_at) VALUES (?1, ?2, ?3, 1, 'application/pdf', 0)",
                    params![blob, l, format!("{i:064}")],
                )?;
                let title: Vec<&str> = (0..3).map(|_| vocab[rng.zipf(VOCAB)].as_str()).collect();
                let date = (i % 7 != 0).then(|| format!("20{:02}-{:02}-{:02}", 15 + i % 12, 1 + i % 12, 1 + i % 28));
                doc_stmt.execute(params![
                    doc,
                    l,
                    title.join(" "),
                    date,
                    i as i64,
                    (i % 5 != 0).then(|| folders[i % folders.len()].clone()),
                    (i % 3 != 0).then(|| format!("c_{}", i % 12)),
                    i % 9 == 0,
                    if i % 11 == 0 { "inbox" } else { "reviewed" },
                    rev
                ])?;
                rev_stmt.execute(params![rev, l, doc, blob, format!("scan_{i:05}.pdf"), PAGES_PER_DOC as i64])?;
                for p in 0..PAGES_PER_DOC {
                    let mut words: Vec<&str> = (0..WORDS_PER_PAGE).map(|_| vocab[rng.zipf(VOCAB)].as_str()).collect();
                    let id = format!("INV-2026-{:04}", i % 10_000);
                    if p == 0 && i % 4 == 0 {
                        words[3] = &id;
                    }
                    page_stmt.execute(params![rev, p as i64 + 1, words.join(" ")])?;
                }
                for k in 0..(i % 4) {
                    c.execute(
                        "INSERT OR IGNORE INTO document_tag (library_id, document_id, tag_id, created_at) VALUES (?1, ?2, ?3, 0)",
                        params![l, doc, tags[(i + k * 7) % tags.len()]],
                    )?;
                }
                c.execute(
                    "INSERT INTO document_person (library_id, document_id, person_id, role, created_at) VALUES (?1, ?2, ?3, '', 0)",
                    params![l, doc, people[i % people.len()]],
                )?;
                search::index_metadata(c, &[doc])?;
            }
            Ok(())
        })
        .unwrap();
    }
    (folders, tags, people)
}

fn queries(rng: &mut Rng, vocab: &[String]) -> Vec<String> {
    let word = |rng: &mut Rng, common: bool| vocab[if common { rng.below(200) } else { rng.zipf(VOCAB) }].clone();
    (0..200)
        .map(|i| match i % 10 {
            0 => word(rng, true),                                                      // very common word
            1 | 2 => word(rng, false),                                                 // typical word
            3 => format!("{} {}", word(rng, false), word(rng, false)),                 // two terms
            4 => format!("\"{} {}\"", word(rng, true), word(rng, true)),               // phrase
            5 => word(rng, false).chars().take(3 + rng.below(3)).collect(),            // typing a prefix
            6 => format!("INV-2026-{:04}", rng.below(10_000) / 4 * 4),                 // identifier
            7 => format!("inv{}2026 {:04}", if i % 20 == 7 { " " } else { "" }, rng.below(10_000)), // respelt identifier
            8 => word(rng, false).to_uppercase(),                                      // casing
            _ => format!("{} {} {}", word(rng, true), word(rng, false), word(rng, false)), // three terms
        })
        .collect()
}

fn stats(name: &str, mut t: Vec<Duration>) -> Duration {
    t.sort();
    let at = |q: f64| t[((t.len() as f64 * q).ceil() as usize).saturating_sub(1)];
    println!(
        "{name:<34} n={} median {:>7.2} ms  p95 {:>7.2} ms  p99 {:>7.2} ms  max {:>7.2} ms",
        t.len(),
        at(0.5).as_secs_f64() * 1e3,
        at(0.95).as_secs_f64() * 1e3,
        at(0.99).as_secs_f64() * 1e3,
        t[t.len() - 1].as_secs_f64() * 1e3
    );
    at(0.95)
}

/// Asserts `p95` against a plan §08 target with NOISE slack; prints when only the slack saved it.
fn check(failures: &mut Vec<String>, name: &str, p95: Duration, target_ms: u64) {
    let target = Duration::from_millis(target_ms);
    if p95 > target.mul_f64(NOISE) {
        failures.push(format!("{name}: p95 {p95:.1?} over the {target_ms} ms target"));
    } else if p95 > target {
        println!("  WARNING {name}: p95 {p95:.1?} is over the {target_ms} ms target, within the noise slack");
    }
}

fn timed(n: usize, mut f: impl FnMut(usize)) -> Vec<Duration> {
    (0..n)
        .map(|i| {
            let s = Instant::now();
            f(i);
            s.elapsed()
        })
        .collect()
}

#[test]
#[ignore = "benchmark; run with --release -- --ignored --nocapture"]
fn search_and_list_meet_the_latency_targets() {
    let t = TempLibrary::new();
    let lib = t.lib();
    let mut rng = Rng(0x5eed_f011_0000_0001);
    let vocab = vocabulary(&mut rng);
    let started = Instant::now();
    let (folders, tags, people) = seed(lib, &mut rng, &vocab);
    let db = std::fs::metadata(lib.root().join("folio.db")).map(|m| m.len()).unwrap_or(0)
        + std::fs::metadata(lib.root().join("folio.db-wal")).map(|m| m.len()).unwrap_or(0);
    println!("seeded {DOCS} documents / {} pages in {:.1?}, database {} MB", DOCS * PAGES_PER_DOC, started.elapsed(), db >> 20);
    let mut failures = Vec::new();

    // Search -------------------------------------------------------------------------------
    let qs = queries(&mut rng, &vocab);
    let req = |text: &str| SearchRequest {
        request_id: "b".into(),
        text: text.into(),
        scope: Scope::Library,
        filters: Filters::default(),
        sort: SortOrder::Relevance,
        cursor: None,
        limit: 30,
    };
    let lists: Vec<ListDocumentsRequest> = (0..200)
        .map(|i| ListDocumentsRequest {
            scope: match i % 4 {
                0 => Scope::Library,
                1 => Scope::Folder { id: folders[i % 10].clone() },
                2 => Scope::Person { id: people[i % people.len()].clone() },
                _ => Scope::Inbox,
            },
            filters: Filters {
                tag_ids: if i % 2 == 0 { vec![tags[i % tags.len()].clone(), tags[(i + 1) % tags.len()].clone()] } else { vec![] },
                category_ids: if i % 3 == 0 { vec![format!("c_{}", i % 12)] } else { vec![] },
                date_from: (i % 5 == 0).then(|| "2018-01-01".into()),
                date_to: (i % 5 == 0).then(|| "2023-12-31".into()),
                ..Filters::default()
            },
            sort: [SortOrder::Newest, SortOrder::Oldest, SortOrder::RecentlyAdded, SortOrder::Title][i % 4].clone(),
            cursor: None,
            limit: 30,
        })
        .collect();

    // Warm the page cache once, then time.
    let mut hits = 0;
    for q in &qs {
        let s = Instant::now();
        hits += search::search(lib, req(q)).unwrap().hits.len();
        assert!(s.elapsed() < Duration::from_secs(5), "{q:?} took {:?}: a query plan regressed", s.elapsed());
    }
    for l in &lists {
        search::list_documents(lib, l.clone()).unwrap();
    }
    let mut slow = Vec::new();
    let search_times = timed(qs.len(), |i| {
        let s = Instant::now();
        let total = search::search(lib, req(&qs[i])).unwrap().total;
        slow.push((s.elapsed(), qs[i].clone(), total));
    });
    let list_times = timed(lists.len(), |i| drop(search::list_documents(lib, lists[i].clone()).unwrap()));
    let filtered = timed(100, |i| {
        let r = SearchRequest {
            scope: Scope::Folder { id: folders[i % 10].clone() },
            filters: Filters { tag_ids: vec![tags[i % tags.len()].clone()], ..Filters::default() },
            ..req(&qs[i])
        };
        search::search(lib, r).unwrap();
    });

    println!("average hits per query on the first page: {:.1}", hits as f64 / qs.len() as f64);
    check(&mut failures, "search", stats("search, first 30 hits", search_times), 100);
    check(&mut failures, "scoped search", stats("search in folder + tag (100 queries)", filtered), 100);
    check(&mut failures, "filtered list", stats("list_documents, filtered, 30 rows", list_times), 100);
    slow.sort_by(|a, b| b.0.cmp(&a.0));
    // Where the slowest query's time goes: matching is cheap, scoring every match is not.
    let word = search::fold(slow[0].1.split_whitespace().next().unwrap());
    for sql in [
        "SELECT count(*) FROM page_fts WHERE page_fts MATCH ?1",
        "WITH m AS MATERIALIZED (SELECT bm25(page_fts) AS s FROM page_fts WHERE page_fts MATCH ?1) SELECT count(*) FROM m",
        "SELECT count(*) FROM page_fts CROSS JOIN page_ref p ON p.id = page_fts.rowid WHERE page_fts MATCH ?1",
    ] {
        let s = Instant::now();
        let v: rusqlite::types::Value = lib.read(|c| Ok(c.query_row(sql, [&word], |r| r.get(0))?)).unwrap();
        println!("  {:>7.2} ms  = {v:?} {sql}", s.elapsed().as_secs_f64() * 1e3);
    }
    for (took, q, total) in slow.iter().take(8) {
        println!("  slow: {:>7.2} ms  total {total:>5}  {q:?}", took.as_secs_f64() * 1e3);
    }

    // Browsing: every scope and sort, the sidebar, record loading, first paint -------------
    // A lived-in library: some trash, a saved view, finished jobs on every revision.
    lib.write(|c| {
        c.execute("UPDATE document SET trashed_at = 1 WHERE CAST(substr(id, 3) AS INTEGER) % 50 = 0", [])?;
        c.execute(
            "INSERT INTO saved_view (id, library_id, name, filter_json, created_at, updated_at)
             VALUES ('v_perf', ?1, 'Perf', ?2, 0, 0)",
            params![lib.id(), format!(r#"{{"categoryIds":["c_1","c_2"],"tagIds":["{}"]}}"#, tags[3])],
        )?;
        c.execute_batch(&format!(
            "INSERT INTO job (library_id, stage, revision_id, ordinal, state, created_at, updated_at)
               SELECT '{0}', 'thumbnail', id, 1, 'done', 0, 0 FROM revision;
             INSERT INTO job (library_id, stage, revision_id, ordinal, state, created_at, updated_at)
               SELECT '{0}', 'extract', id, 0, 'done', 0, 0 FROM revision;",
            lib.id()
        ))?;
        Ok(())
    })
    .unwrap();
    let scopes = [
        Scope::Library,
        Scope::Inbox,
        Scope::Starred,
        Scope::Recent,
        Scope::Trash,
        Scope::Folder { id: folders[0].clone() },
        Scope::Person { id: people[0].clone() },
        Scope::SavedView { id: "v_perf".into() },
    ];
    let sorts = [SortOrder::Newest, SortOrder::Oldest, SortOrder::RecentlyAdded, SortOrder::Title];
    let browse = |scope: &Scope, sort: &SortOrder| ListDocumentsRequest {
        scope: scope.clone(),
        filters: Filters::default(),
        sort: sort.clone(),
        cursor: None,
        limit: 60, // the library view's page
    };
    let (mut first, mut second, mut worst) = (Vec::new(), Vec::new(), (Duration::ZERO, String::new()));
    for scope in &scopes {
        for sort in &sorts {
            for _ in 0..5 {
                let s = Instant::now();
                let page = search::list_documents(lib, browse(scope, sort)).unwrap();
                let took = s.elapsed();
                first.push(took);
                if took > worst.0 {
                    worst = (took, format!("{scope:?} {sort:?}, {} of {}", page.items.len(), page.total));
                }
                if let Some(cursor) = page.next_cursor {
                    let s = Instant::now();
                    search::list_documents(lib, ListDocumentsRequest { cursor: Some(cursor), ..browse(scope, sort) }).unwrap();
                    second.push(s.elapsed());
                }
            }
        }
    }
    check(&mut failures, "browse", stats("browse: 8 scopes x 4 sorts, 60 rows", first), 100);
    stats("browse: the next 60 rows (cursor)", second);
    println!("  slowest browse: {:.2} ms  {}", worst.0.as_secs_f64() * 1e3, worst.1);
    check(&mut failures, "sidebar", stats("sidebar (catalog::sidebar)", timed(30, |_| drop(catalog::sidebar(lib).unwrap()))), 100);
    let ids: Vec<String> = (0..100).map(|i| format!("d_{:05}", i * 97 + 1)).collect();
    for n in [30, 60, 100] {
        stats(&format!("load_documents, {n} records"), timed(30, |_| drop(lib.read(|c| load_documents(c, &ids[..n])).unwrap())));
    }
    let first_paint = timed(5, |_| {
        let fresh = Library::open(lib.root()).unwrap();
        catalog::sidebar(&fresh).unwrap();
        search::list_documents(&fresh, browse(&Scope::Library, &SortOrder::Newest)).unwrap();
    });
    stats("first paint: open + sidebar + 60 rows", first_paint);

    // Bulk import --------------------------------------------------------------------------
    bulk_import(lib, &qs, &mut failures);

    assert!(failures.is_empty(), "over target:\n{}", failures.join("\n"));
}

/// Imports IMPORT_FILES real files (text PDFs, notes, some scans that need OCR) through the
/// production pipeline (import, two job workers, folio-worker) into the 10k library, while a
/// simulated UI refetches the sidebar and the first list page on every event the way
/// ClientProvider's EventBridge does, and a user searches and browses.
fn bulk_import(lib: &Library, qs: &[String], failures: &mut Vec<String>) {
    const IMPORT_FILES: usize = 500;
    let fixtures = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../fixtures");
    let text = [
        "Forma_FY2026_Report.pdf",
        "INV-2026-0031.pdf",
        "kira_sozlesmesi.pdf",
        "lease_copy_renamed.pdf",
        "LX1805_BoardingPass.pdf",
        "Policy_2026_Family.pdf",
        "SignalBank_2026_12.pdf",
    ];
    let dir = std::env::temp_dir().join(new_id("folio-perf-import"));
    std::fs::create_dir_all(&dir).unwrap();
    let paths: Vec<String> = (0..IMPORT_FILES)
        .map(|i| {
            let source = match i % 20 {
                0 => "lease_scanned.pdf",            // OCR
                10 => "kira_sozlesmesi_tarama.png", // OCR
                5 | 15 => "notes.txt",
                _ => text[i % text.len()],
            };
            let ext = source.rsplit_once('.').unwrap().1;
            // Trailing bytes keep each file valid and unique (no duplicate skipping).
            let mut bytes = std::fs::read(fixtures.join(source)).unwrap();
            bytes.extend_from_slice(format!("\n% folio perf {i}\n").as_bytes());
            let path = dir.join(format!("perf_{i:03}.{ext}"));
            std::fs::write(&path, bytes).unwrap();
            path.to_string_lossy().into_owned()
        })
        .collect();

    let (tx, rx) = mpsc::channel::<(Instant, &'static str)>();
    let tx = Mutex::new(tx);
    lib.set_event_sink(move |e| {
        let kind = match e {
            FolioEvent::DocumentsChanged { .. } => "documentsChanged",
            FolioEvent::CatalogChanged { .. } => "catalogChanged",
            FolioEvent::JobProgress(_) => "jobProgress",
            FolioEvent::LibraryStatus(_) => "libraryStatus",
            FolioEvent::ReceiptProgress(_) => "receiptProgress",
            FolioEvent::ReceiptNeedsRender(_) => "receiptNeedsRender",
            FolioEvent::DocumentStage(_) => "documentStage",
            FolioEvent::MailProgress(_) => "mailProgress",
        };
        let _ = tx.lock().unwrap().send((Instant::now(), kind));
    });
    let browse = ListDocumentsRequest {
        scope: Scope::Library,
        filters: Filters::default(),
        sort: SortOrder::RecentlyAdded,
        cursor: None,
        limit: 60,
    };
    let (imported, workers_done) = (AtomicBool::new(false), AtomicUsize::new(0));
    let started = Instant::now();
    let (mut search_times, mut list_times) = (Vec::new(), Vec::new());
    let ui = std::thread::scope(|s| {
        let ui = s.spawn(|| {
            let (mut counts, mut changes, mut refetch, mut lag) = (BTreeMap::new(), Vec::new(), Vec::new(), Vec::new());
            for (at, kind) in rx {
                *counts.entry(kind).or_insert(0) += 1;
                if kind == "jobProgress" {
                    continue; // written into the cache, no refetch
                }
                if kind == "documentsChanged" {
                    changes.push(at);
                }
                let s = Instant::now();
                catalog::sidebar(lib).unwrap();
                if kind != "libraryStatus" {
                    search::list_documents(lib, browse.clone()).unwrap();
                }
                refetch.push(s.elapsed());
                lag.push(at.elapsed());
            }
            (counts, changes, refetch, lag)
        });
        s.spawn(|| {
            import::import_batch(
                lib,
                ImportBatchRequest {
                    paths: paths.clone(),
                    keep_subfolders: false,
                    target_folder_id: None,
                    on_duplicate: DuplicatePolicy::KeepSeparate,
                    idempotency_key: new_id("perf"),
                },
            )
            .unwrap();
            imported.store(true, Ordering::SeqCst);
        });
        for _ in 0..2 {
            // The host's JOB_WORKERS and idle back-off.
            s.spawn(|| {
                loop {
                    if jobs::run_next(lib).unwrap() {
                        continue;
                    }
                    let busy: i64 = lib
                        .read(|c| Ok(c.query_row("SELECT count(*) FROM job WHERE state IN ('queued', 'running')", [], |r| r.get(0))?))
                        .unwrap();
                    if imported.load(Ordering::SeqCst) && busy == 0 || started.elapsed() > Duration::from_secs(900) {
                        break;
                    }
                    std::thread::sleep(Duration::from_millis(200));
                }
                workers_done.fetch_add(1, Ordering::SeqCst);
            });
        }
        let mut i = 0;
        while workers_done.load(Ordering::SeqCst) < 2 {
            let s = Instant::now();
            search::search(
                lib,
                SearchRequest {
                    request_id: "i".into(),
                    text: qs[i % qs.len()].clone(),
                    scope: Scope::Library,
                    filters: Filters::default(),
                    sort: SortOrder::Relevance,
                    cursor: None,
                    limit: 30,
                },
            )
            .unwrap();
            search_times.push(s.elapsed());
            let s = Instant::now();
            search::list_documents(lib, browse.clone()).unwrap();
            list_times.push(s.elapsed());
            i += 1;
            std::thread::sleep(Duration::from_millis(50)); // someone typing
        }
        lib.set_event_sink(|_| {}); // drops the sender: the UI thread drains and ends
        ui.join().unwrap()
    });
    let wall = started.elapsed();
    let _ = std::fs::remove_dir_all(&dir);

    let (counts, changes, refetch, lag) = ui;
    let docs: i64 = lib.read(|c| Ok(c.query_row("SELECT count(*) FROM document", [], |r| r.get(0))?)).unwrap();
    let failed: i64 = lib.read(|c| Ok(c.query_row("SELECT count(*) FROM job WHERE state = 'failed'", [], |r| r.get(0))?)).unwrap();
    // Busiest one-second window of DocumentsChanged.
    let peak = (0..changes.len())
        .map(|a| changes[a..].iter().take_while(|t| t.duration_since(changes[a]) < Duration::from_secs(1)).count())
        .max()
        .unwrap_or(0);
    let busy: Duration = refetch.iter().sum();
    println!(
        "bulk import: {IMPORT_FILES} files in {wall:.1?} ({docs} documents now, {failed} failed jobs); events {counts:?}; \
         documentsChanged {:.1}/s average, {peak} in the busiest second; UI refetch work {:.0}% of the wall time",
        changes.len() as f64 / wall.as_secs_f64(),
        100.0 * busy.as_secs_f64() / wall.as_secs_f64()
    );
    stats("  UI refetch: sidebar + 60 rows", refetch);
    stats("  UI refetch: event to fresh data", lag);
    check(failures, "search during import", stats("search during the import", search_times), 200);
    check(failures, "browse during import", stats("list, 60 rows, during the import", list_times), 200);
}

