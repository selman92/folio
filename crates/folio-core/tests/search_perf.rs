//! Exit test 6, a smoke benchmark: 10,000 documents, 100,000 pages, 200 varied warm queries.
//! Run: cargo test -p folio-core --release --test search_perf -- --ignored --nocapture

mod search_common;

use std::time::{Duration, Instant};

use folio_core::contract::{Filters, ListDocumentsRequest, Scope, SearchRequest, SortOrder};
use folio_core::db::{Library, name_key};
use folio_core::search;
use rusqlite::params;
use search_common::TempLibrary;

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
    let mut search_times = Vec::new();
    let mut slow = Vec::new();
    for q in &qs {
        let s = Instant::now();
        let res = search::search(lib, req(q)).unwrap();
        let took = s.elapsed();
        search_times.push(took);
        slow.push((took, q.clone(), res.total));
    }
    let mut list_times = Vec::new();
    for l in &lists {
        let s = Instant::now();
        search::list_documents(lib, l.clone()).unwrap();
        list_times.push(s.elapsed());
    }
    let filtered: Vec<Duration> = qs
        .iter()
        .take(100)
        .enumerate()
        .map(|(i, q)| {
            let r = SearchRequest {
                scope: Scope::Folder { id: folders[i % 10].clone() },
                filters: Filters { tag_ids: vec![tags[i % tags.len()].clone()], ..Filters::default() },
                ..req(q)
            };
            let s = Instant::now();
            search::search(lib, r).unwrap();
            s.elapsed()
        })
        .collect();

    println!("average hits per query on the first page: {:.1}", hits as f64 / qs.len() as f64);
    let p95_search = stats("search, first 30 hits", search_times);
    stats("search in folder + tag (100 queries)", filtered);
    let p95_list = stats("list_documents, filtered, 30 rows", list_times);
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
    assert!(p95_search < Duration::from_millis(100), "search p95 {p95_search:?}");
    assert!(p95_list < Duration::from_millis(100), "list p95 {p95_list:?}");
}
