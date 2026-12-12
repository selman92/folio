//! Search and listing (track C): scope, facet filters (OR within, AND between), sorting and
//! keyset cursors for lists; query parsing, FTS5 ranking, best-page collapse, excerpts and
//! UTF-16 match offsets for search; the metadata index and full rebuild.
//!
//! Indexes (migration 004): `page_fts` over `page.text` and `document_fts` over
//! `document_search`, both unicode61 with diacritics removed and Turkish ı mapped to i.
//! User text never reaches FTS5 as syntax: it is tokenized here and every token is quoted.

mod filter;
mod text;

pub use text::fold;

use std::collections::{HashMap, HashSet};

use rusqlite::types::Value;
use rusqlite::{Connection, OptionalExtension, params_from_iter};
use serde::{Deserialize, Serialize};

use crate::contract::{
    DocumentPage, Filters, ListDocumentsRequest, Scope, SearchHit, SearchRequest, SearchResponse, SortOrder,
};
use crate::db::{Library, load_documents};
use crate::error::FolioError;
use filter::{Pred, decode_cursor, encode_cursor, query_hash};
use text::Pattern;

const MAX_LIMIT: u32 = 200;
/// Query bounds: characters read, terms kept, tokens kept across all terms.
const MAX_QUERY_CHARS: usize = 256;
const MAX_TERMS: usize = 12;
const MAX_TOKENS: usize = 32;
/// The last plain word matches as a prefix from this many characters.
const PREFIX_MIN: usize = 3;
/// A prefix expanding to more terms than this is narrowed to the first ones, alphabetically.
const PREFIX_CAP: usize = 64;
/// Rows each ranked lane reads; beyond these, `total` falls back to a count query.
const PAGE_CAP: usize = 3000;
const META_CAP: usize = 1000;
/// Identifier lookup: longest normalised key and most spellings tried per index.
const ID_KEY_MAX: usize = 24;
const ID_SPELLINGS: usize = 8;
const RRF_K: f64 = 60.0;

// ---------------------------------------------------------------------------
// Listing
// ---------------------------------------------------------------------------

#[derive(Serialize, Deserialize)]
struct ListCursor {
    q: String,
    k: Vec<serde_json::Value>,
    i: String,
}

pub fn list_documents(lib: &Library, req: ListDocumentsRequest) -> Result<DocumentPage, FolioError> {
    let limit = req.limit.clamp(1, MAX_LIMIT) as usize;
    let keys = filter::sort_keys(&req.sort);
    let hash = query_hash(&("list", &req.scope, &req.filters, &req.sort));
    lib.read(|c| {
        let pred = filter::predicate(c, lib.id(), &req.scope, &req.filters)?;
        let total: u32 = c.query_row(
            &format!("SELECT count(*) FROM document d WHERE {}", pred.sql),
            params_from_iter(&pred.params),
            |r| r.get(0),
        )?;

        let columns: String = keys.iter().map(|(k, _)| format!(", {k}")).collect();
        let mut sql = format!("SELECT d.id{columns} FROM document d WHERE {}", pred.sql);
        let mut params = pred.params;
        if let Some(cursor) = &req.cursor {
            let cur: ListCursor = decode_cursor(cursor)?;
            if cur.q != hash || cur.k.len() != keys.len() {
                return Err(stale());
            }
            let values: Vec<Value> = cur.k.iter().map(filter::sql_value).collect();
            let after = filter::after(keys, &values, &cur.i);
            sql.push_str(" AND ");
            sql.push_str(&after.sql);
            params.extend(after.params);
        }
        sql.push_str(&format!(" ORDER BY {} LIMIT {}", filter::order_by(keys), limit + 1));

        let mut stmt = c.prepare(&sql)?;
        let mut rows: Vec<(String, Vec<Value>)> = stmt
            .query_map(params_from_iter(&params), |r| {
                Ok((r.get(0)?, (1..=keys.len()).map(|i| r.get(i)).collect::<Result<_, _>>()?))
            })?
            .collect::<Result<_, _>>()?;
        let mut next_cursor = None;
        if rows.len() > limit {
            rows.truncate(limit);
            let (id, k) = &rows[limit - 1];
            next_cursor =
                Some(encode_cursor(&ListCursor { q: hash, k: k.iter().map(filter::json_value).collect(), i: id.clone() }));
        }
        let ids: Vec<String> = rows.into_iter().map(|r| r.0).collect();
        Ok(DocumentPage { items: load_documents(c, &ids)?, total, next_cursor })
    })
}

fn stale() -> FolioError {
    FolioError::StaleCursor("cursor does not match this query or index; start from the top".into())
}

// ---------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------

#[derive(Serialize, Deserialize)]
struct SearchCursor {
    q: String,
    g: i64,
    o: usize,
}

struct Term {
    pattern: Pattern,
    quoted: bool,
}

/// User text -> bounded terms. `"…"` is a phrase; any other run of non-space characters is one
/// term whose words must be adjacent (`INV-2026/0031`, `Ada's`). Everything that is not a letter,
/// digit or mark (operators, `*`, `:`, parentheses, a lone `"`) only separates words.
fn parse(input: &str) -> Vec<Term> {
    let input: String = input.chars().take(MAX_QUERY_CHARS).collect();
    let mut raw: Vec<(&str, bool)> = Vec::new();
    let mut rest = input.as_str();
    loop {
        rest = rest.trim_start();
        if rest.is_empty() {
            break;
        }
        if let Some(after) = rest.strip_prefix('"') {
            match after.find('"') {
                Some(close) => {
                    raw.push((&after[..close], true));
                    rest = &after[close + 1..];
                }
                None => rest = after, // unbalanced quote: literal punctuation
            }
            continue;
        }
        let end = rest.find(|c: char| c.is_whitespace() || c == '"').unwrap_or(rest.len());
        raw.push((&rest[..end], false));
        rest = &rest[end..];
    }

    let mut budget = MAX_TOKENS;
    let mut terms: Vec<Term> = Vec::new();
    for (text, quoted) in raw {
        if terms.len() == MAX_TERMS || budget == 0 {
            break;
        }
        let mut tokens: Vec<String> = text::tokens(text).into_iter().map(|t| t.folded).collect();
        tokens.truncate(budget);
        if tokens.is_empty() {
            continue;
        }
        budget -= tokens.len();
        terms.push(Term { pattern: Pattern { tokens, prefix: false }, quoted });
    }
    // Search as you type: the word being typed also matches longer words.
    let typing = !input.ends_with(|c: char| c.is_whitespace() || c == '"');
    if let Some(last) = terms.last_mut().filter(|t| typing && !t.quoted) {
        let word = last.pattern.tokens.last().map_or(0, |t| t.chars().count());
        last.pattern.prefix = word >= PREFIX_MIN;
    }
    terms
}

fn phrase(tokens: &[String]) -> String {
    format!("\"{}\"", tokens.join(" ").replace('"', "\"\""))
}

fn any_of(phrases: &[Vec<String>]) -> Option<String> {
    (!phrases.is_empty()).then(|| format!("({})", phrases.iter().map(|p| phrase(p)).collect::<Vec<_>>().join(" OR ")))
}

/// AND of quoted terms for one index. The prefix term expands natively unless the index holds
/// more than PREFIX_CAP words with that prefix; then it becomes an OR of the first PREFIX_CAP.
fn fts_expr(c: &Connection, terms: &[Term], vocab: &str) -> Result<String, FolioError> {
    let mut parts = Vec::with_capacity(terms.len());
    for Term { pattern: p, .. } in terms {
        let last = p.tokens.last().expect("terms have tokens");
        if !p.prefix {
            parts.push(phrase(&p.tokens));
            continue;
        }
        // `vocab` is one of two literals in this module.
        let mut stmt = c.prepare_cached(&format!(
            "SELECT term FROM {vocab} WHERE term >= ?1 AND term < ?2 ORDER BY term LIMIT {}",
            PREFIX_CAP + 1
        ))?;
        let words: Vec<String> =
            stmt.query_map((last, format!("{last}\u{10FFFF}")), |r| r.get(0))?.collect::<Result<_, _>>()?;
        if words.len() <= PREFIX_CAP {
            parts.push(format!("{}*", phrase(&p.tokens)));
        } else {
            let head = &p.tokens[..p.tokens.len() - 1];
            let alts: Vec<Vec<String>> = words[..PREFIX_CAP]
                .iter()
                .map(|w| head.iter().cloned().chain(std::iter::once(w.clone())).collect())
                .collect();
            parts.push(any_of(&alts).expect("non-empty"));
        }
    }
    Ok(parts.join(" AND "))
}

/// The query as one normalised identifier (`INV-2026/0031`, `inv 2026 0031` -> `inv20260031`)
/// when it looks like one: a digit, and a letter or six digits.
fn identifier_key(terms: &[Term]) -> Option<Vec<char>> {
    let key: Vec<char> = terms.iter().flat_map(|t| t.pattern.tokens.iter().flat_map(|w| w.chars())).collect();
    let digits = key.iter().filter(|c| c.is_numeric()).count();
    let letters = key.iter().any(|c| c.is_alphabetic());
    ((4..=ID_KEY_MAX).contains(&key.len()) && digits > 0 && (letters || digits >= 6)).then_some(key)
}

/// Ways to split `key` into words the index holds, longest words first, at most ID_SPELLINGS.
/// Matching one as a phrase is an exact identifier hit however the separators were typed.
// ponytail: probes the FTS index (at most |key|²/2 cheap LIMIT 1 lookups) instead of a
// dedicated identifier table, because triggers cannot run Rust and extraction writes pages
// by SQL. Switch to a trigger-maintained table once the connection registers a fold function.
fn identifier_spellings(c: &Connection, fts: &str, key: &[char]) -> Result<Vec<Vec<String>>, FolioError> {
    struct Walk<'a> {
        stmt: rusqlite::CachedStatement<'a>,
        known: HashMap<String, bool>,
        dead: Vec<bool>,
        out: Vec<Vec<String>>,
    }
    fn walk(w: &mut Walk, key: &[char], pos: usize, cur: &mut Vec<String>) -> Result<(), FolioError> {
        if pos == key.len() {
            w.out.push(cur.clone());
            return Ok(());
        }
        if w.dead[pos] {
            return Ok(());
        }
        let found = w.out.len();
        for end in (pos + 1..=key.len()).rev() {
            if w.out.len() >= ID_SPELLINGS {
                return Ok(());
            }
            let word: String = key[pos..end].iter().collect();
            let exists = match w.known.get(&word) {
                Some(&e) => e,
                None => {
                    let e = w.stmt.exists([phrase(std::slice::from_ref(&word))])?;
                    w.known.insert(word.clone(), e);
                    e
                }
            };
            if exists {
                cur.push(word);
                walk(w, key, end, cur)?;
                cur.pop();
            }
        }
        w.dead[pos] = w.out.len() == found;
        Ok(())
    }
    // `fts` is one of two literals in this module.
    let stmt = c.prepare_cached(&format!("SELECT 1 FROM {fts} WHERE {fts} MATCH ?1 LIMIT 1"))?;
    let mut w = Walk { stmt, known: HashMap::new(), dead: vec![false; key.len()], out: Vec::new() };
    walk(&mut w, key, 0, &mut Vec::new())?;
    Ok(w.out)
}

// Lane queries materialize the FTS match first and fix the join order with CROSS JOIN (which
// SQLite never reorders). Left to the planner, a selective scope made it drive from `document`
// and re-run the MATCH per row, and a broad one made it scan page_ref per scope row: seconds.

/// Best page per document, best first. With a `broad` scope (most pages in scope) it first maps
/// only the 2 × PAGE_CAP best-scoring matches to documents, and keeps that answer only when it
/// provably holds the top in-scope rows; otherwise every match is filtered before the limit.
// ponytail: bm25 is still computed for every match (~40 ms per 90k pages); a word on nearly
// every page misses the 100 ms p95. Upgrade: rank by a cheaper signal past a match-count
// threshold, or report totals as "N+" for such queries.
fn page_lane(c: &Connection, expr: &str, pred: &Pred, broad: bool) -> Result<(Vec<(String, u32)>, bool), FolioError> {
    let run = |fts_limit: Option<usize>| -> Result<(Vec<(String, u32)>, usize, i64), FolioError> {
        // FTS5's own ORDER BY rank is slower than sorting bm25() here.
        let (top, cut) = match fts_limit {
            Some(k) => ("MATERIALIZED", format!("(SELECT id, score FROM m ORDER BY score, id LIMIT {k})")),
            None => ("NOT MATERIALIZED", "m".to_string()),
        };
        let sql = format!(
            "WITH m AS MATERIALIZED (SELECT rowid AS id, bm25(page_fts) AS score FROM page_fts WHERE page_fts MATCH ?),
                  top AS {top} (SELECT id, score FROM {cut}),
                  hits AS MATERIALIZED (
                    SELECT pr.revision_id AS rev, pr.ordinal AS ordinal, m.score AS score FROM top AS m
                    CROSS JOIN page_ref pr ON pr.id = m.id
                    WHERE pr.revision_id IN (SELECT d.current_revision_id FROM document d WHERE {})
                    ORDER BY m.score, pr.id LIMIT {PAGE_CAP})
             SELECT r.document_id, hits.ordinal, (SELECT count(*) FROM top) FROM hits
             CROSS JOIN revision r ON r.id = hits.rev
             ORDER BY hits.score, r.document_id, hits.ordinal",
            pred.sql
        );
        let params = std::iter::once(Value::Text(expr.into())).chain(pred.params.iter().cloned());
        let mut stmt = c.prepare_cached(&sql)?;
        let mut rows = stmt.query(params_from_iter(params))?;
        let (mut out, mut seen, mut n, mut matched) = (Vec::new(), HashSet::new(), 0, 0);
        while let Some(r) = rows.next()? {
            n += 1;
            matched = r.get(2)?;
            let id: String = r.get(0)?;
            if seen.insert(id.clone()) {
                out.push((id, r.get(1)?));
            }
        }
        Ok((out, n, matched))
    };
    if broad {
        let k = 2 * PAGE_CAP;
        let (out, n, matched) = run(Some(k))?;
        // Either the top k matches already held PAGE_CAP in-scope rows, or there were fewer
        // than k matches at all: both equal ranking everything first.
        if n == PAGE_CAP || (n > 0 && (matched as usize) < k) {
            return Ok((out, n == PAGE_CAP));
        }
    }
    let (out, n, _) = run(None)?;
    Ok((out, n == PAGE_CAP))
}

/// Documents whose title, filename or labels match, title weighted highest; with titles.
fn meta_lane(c: &Connection, expr: &str, pred: &Pred) -> Result<(Vec<(String, String)>, bool), FolioError> {
    let sql = format!(
        "WITH m AS MATERIALIZED (SELECT rowid AS id, bm25(document_fts, 0.0, 10.0, 4.0, 2.0) AS score
                                 FROM document_fts WHERE document_fts MATCH ?)
         SELECT d.id, d.title FROM m
         CROSS JOIN document_search s ON s.id = m.id
         CROSS JOIN document d ON d.id = s.document_id
         WHERE {}
         ORDER BY m.score, d.id LIMIT {META_CAP}",
        pred.sql
    );
    let params = std::iter::once(Value::Text(expr.into())).chain(pred.params.iter().cloned());
    let mut stmt = c.prepare_cached(&sql)?;
    let out: Vec<(String, String)> =
        stmt.query_map(params_from_iter(params), |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<Result<_, _>>()?;
    let capped = out.len() == META_CAP;
    Ok((out, capped))
}

/// Documents in `pred` matching either index.
fn count_matches(c: &Connection, page_expr: &str, meta_expr: &str, pred: &Pred) -> Result<u32, FolioError> {
    let sql = format!(
        "SELECT count(*) FROM document d WHERE {} AND (
           d.id IN (SELECT s.document_id FROM document_fts CROSS JOIN document_search s ON s.id = document_fts.rowid
                    WHERE document_fts MATCH ?)
           OR d.current_revision_id IN (SELECT pr.revision_id FROM page_fts CROSS JOIN page_ref pr ON pr.id = page_fts.rowid
                    WHERE page_fts MATCH ?))",
        pred.sql
    );
    let params = pred.params.iter().cloned().chain([Value::Text(meta_expr.into()), Value::Text(page_expr.into())]);
    Ok(c.query_row(&sql, params_from_iter(params), |r| r.get(0))?)
}

struct Candidate {
    id: String,
    page: Option<u32>,
    /// 0: exact identifier or whole-title match; 1: everything else.
    tier: u8,
    score: f64,
}

struct Ranking {
    candidates: Vec<Candidate>,
    capped: bool,
    patterns: Vec<Pattern>,
    page_expr: String,
    meta_expr: String,
}

/// Identifier, metadata and page lanes, fused by reciprocal rank. Scope, active revision,
/// trash and facets apply inside every lane query, before its limit.
fn rank(c: &Connection, terms: &[Term], pred: &Pred, broad: bool) -> Result<Ranking, FolioError> {
    let page_general = fts_expr(c, terms, "page_vocab")?;
    let meta_general = fts_expr(c, terms, "document_vocab")?;
    let (mut page_expr, mut meta_expr) = (page_general.clone(), meta_general.clone());
    let mut patterns: Vec<Pattern> = terms.iter().map(|t| t.pattern.clone()).collect();
    let words: Vec<&String> = terms.iter().flat_map(|t| &t.pattern.tokens).collect();

    let mut found: HashMap<String, Candidate> = HashMap::new();
    let mut capped = false;
    let mut credit = |id: &str, rank: usize, page: Option<u32>, exact: bool| {
        let cand = found.entry(id.to_owned()).or_insert_with(|| Candidate { id: id.to_owned(), page: None, tier: 1, score: 0.0 });
        cand.score += 1.0 / (RRF_K + rank as f64 + 1.0);
        cand.page = cand.page.or(page);
        if exact {
            cand.tier = 0;
        }
    };

    if let Some(key) = identifier_key(terms) {
        for (fts, expr) in [("page_fts", &mut page_expr), ("document_fts", &mut meta_expr)] {
            let spellings = identifier_spellings(c, fts, &key)?;
            let Some(ids) = any_of(&spellings) else { continue };
            if fts == "page_fts" {
                let (rows, cap) = page_lane(c, &ids, pred, broad)?;
                capped |= cap;
                rows.iter().enumerate().for_each(|(i, (id, page))| credit(id, i, Some(*page), true));
            } else {
                let (rows, cap) = meta_lane(c, &ids, pred)?;
                capped |= cap;
                rows.iter().enumerate().for_each(|(i, (id, _))| credit(id, i, None, true));
            }
            *expr = format!("({expr}) OR {ids}");
            patterns.extend(spellings.into_iter().map(|tokens| Pattern { tokens, prefix: false }));
        }
    }

    let (rows, cap) = meta_lane(c, &meta_general, pred)?;
    capped |= cap;
    for (i, (id, title)) in rows.iter().enumerate() {
        let title_words: Vec<String> = text::tokens(title).into_iter().map(|t| t.folded).collect();
        let whole_title = title_words.len() == words.len() && title_words.iter().zip(&words).all(|(a, b)| a == *b);
        credit(id, i, None, whole_title);
    }
    let (rows, cap) = page_lane(c, &page_general, pred, broad)?;
    capped |= cap;
    rows.iter().enumerate().for_each(|(i, (id, page))| credit(id, i, Some(*page), false));

    let mut candidates: Vec<Candidate> = found.into_values().collect();
    candidates.sort_by(|a, b| a.tier.cmp(&b.tier).then(b.score.total_cmp(&a.score)).then_with(|| a.id.cmp(&b.id)));
    Ok(Ranking { candidates, capped, patterns, page_expr, meta_expr })
}

/// Pages of active documents still waiting for extraction or OCR. Page text is indexed by
/// trigger the moment it is written, so 'index' jobs (metadata refreshes) do not count.
fn pending_pages(c: &Connection) -> Result<u32, FolioError> {
    Ok(c.query_row(
        "WITH pend AS (
           SELECT DISTINCT revision_id, ordinal FROM job
           WHERE state IN ('queued', 'running') AND stage IN ('extract', 'ocr') AND revision_id IS NOT NULL)
         SELECT coalesce(sum(CASE WHEN pend.ordinal = 0 THEN max(coalesce(r.page_count, 1), 1) ELSE 1 END), 0)
         FROM pend
         JOIN revision r ON r.id = pend.revision_id
         JOIN document d ON d.id = r.document_id AND d.current_revision_id = r.id AND d.trashed_at IS NULL
         WHERE pend.ordinal = 0
            OR NOT EXISTS (SELECT 1 FROM pend whole WHERE whole.revision_id = pend.revision_id AND whole.ordinal = 0)",
        [],
        |r| r.get(0),
    )?)
}

pub fn search(lib: &Library, req: SearchRequest) -> Result<SearchResponse, FolioError> {
    let limit = req.limit.clamp(1, MAX_LIMIT) as usize;
    let terms = parse(&req.text);
    let hash = query_hash(&("search", &req.text, &req.scope, &req.filters, &req.sort));
    lib.read(|c| {
        let generation: i64 = c.query_row("SELECT generation FROM search_state WHERE id = 1", [], |r| r.get(0))?;
        let offset = match &req.cursor {
            None => 0,
            Some(s) => {
                let cur: SearchCursor = decode_cursor(s)?;
                if cur.q != hash || cur.g != generation {
                    return Err(stale());
                }
                cur.o
            }
        };
        let mut response = SearchResponse {
            request_id: req.request_id.clone(),
            hits: Vec::new(),
            total: 0,
            pending_pages: pending_pages(c)?,
            matches_outside_scope: 0,
            next_cursor: None,
        };
        let pred = filter::predicate(c, lib.id(), &req.scope, &req.filters)?;
        let broad = req.scope == Scope::Library && req.filters == Filters::default();
        if terms.is_empty() {
            return Ok(response);
        }

        let Ranking { mut candidates, capped, patterns, page_expr, meta_expr } = rank(c, &terms, &pred, broad)?;
        if req.sort != SortOrder::Relevance {
            let ids: Vec<&str> = candidates.iter().map(|c| c.id.as_str()).collect();
            let sql = format!(
                "SELECT d.id FROM document d WHERE d.id IN (SELECT value FROM json_each(?1)) ORDER BY {}",
                filter::order_by(filter::sort_keys(&req.sort))
            );
            let order: Vec<String> = c
                .prepare(&sql)?
                .query_map([serde_json::to_string(&ids)?], |r| r.get(0))?
                .collect::<Result<_, _>>()?;
            let mut by_id: HashMap<String, Candidate> = candidates.into_iter().map(|c| (c.id.clone(), c)).collect();
            candidates = order.into_iter().filter_map(|id| by_id.remove(&id)).collect();
        }

        response.total = if capped { count_matches(c, &page_expr, &meta_expr, &pred)? } else { candidates.len() as u32 };
        if !broad {
            let everywhere = filter::predicate(c, lib.id(), &Scope::Library, &Filters::default())?;
            let all = count_matches(c, &page_expr, &meta_expr, &everywhere)?;
            // Trash is disjoint from the library; every other scope is a subset of it.
            response.matches_outside_scope =
                if req.scope == Scope::Trash { all } else { all.saturating_sub(response.total) };
        }

        let end = (offset + limit).min(candidates.len());
        let slice = &candidates[offset.min(end)..end];
        if end < candidates.len() {
            response.next_cursor = Some(encode_cursor(&SearchCursor { q: hash, g: generation, o: end }));
        }
        let ids: Vec<String> = slice.iter().map(|c| c.id.clone()).collect();
        let mut page_text = c.prepare_cached(
            "SELECT p.text FROM page p JOIN document d ON d.current_revision_id = p.revision_id
             WHERE d.id = ?1 AND p.ordinal = ?2",
        )?;
        for (cand, document) in slice.iter().zip(load_documents(c, &ids)?) {
            // Metadata-only hits show the start of the first page.
            let body: String = page_text.query_row((&cand.id, cand.page.unwrap_or(1)), |r| r.get(0)).optional()?.unwrap_or_default();
            let (excerpt, match_offsets) = text::excerpt(&body, &text::find(&body, &patterns));
            let title_match_offsets = text::utf16_ranges(&document.title, &text::find(&document.title, &patterns));
            response.hits.push(SearchHit { document, page: cand.page, excerpt, match_offsets, title_match_offsets });
        }
        Ok(response)
    })
}

// ---------------------------------------------------------------------------
// Indexing
// ---------------------------------------------------------------------------

/// Rewrites the `document_search` row (and through triggers the `document_fts` row) of each of
/// `document_ids`; deleted documents end up with none. Trashed documents stay indexed: queries
/// exclude them outside the Trash scope. Call inside the write transaction that changed title,
/// filename, folder, category, tags, people or aliases.
pub fn index_metadata(tx: &Connection, document_ids: &[String]) -> Result<(), FolioError> {
    let mut delete = tx.prepare_cached("DELETE FROM document_search WHERE document_id = ?1")?;
    let mut insert = tx.prepare_cached(
        "INSERT INTO document_search (document_id, title, original_filename, labels)
         SELECT d.id, replace(d.title, 'ı', 'i'), replace(r.original_filename, 'ı', 'i'),
                replace(concat_ws(' ', f.name, c.name,
                  (SELECT group_concat(t.name, ' ')
                     FROM document_tag dt JOIN tag t ON t.id = dt.tag_id
                    WHERE dt.document_id = d.id),
                  (SELECT group_concat(p.name || coalesce(' ' ||
                            (SELECT group_concat(a.alias, ' ') FROM alias a WHERE a.person_id = p.id), ''), ' ')
                     FROM person p
                    WHERE p.id IN (SELECT person_id FROM document_person WHERE document_id = d.id))), 'ı', 'i')
         FROM document d
         JOIN revision r ON r.id = d.current_revision_id
         LEFT JOIN folder f ON f.id = d.folder_id
         LEFT JOIN category c ON c.id = d.category_id
         WHERE d.id = ?1",
    )?;
    for id in document_ids {
        delete.execute([id])?;
        insert.execute([id])?;
    }
    Ok(())
}

/// Rebuilds both full-text indexes from their source text (`page.text` and the catalog) and
/// invalidates outstanding cursors. Run in one write transaction, e.g. after a restore.
pub fn rebuild(tx: &Connection) -> Result<(), FolioError> {
    // Resync document_fts with its rows first: the triggers below delete by old values, which
    // fails on a damaged index.
    tx.execute_batch(
        "INSERT INTO page_fts(page_fts) VALUES ('rebuild');
         DELETE FROM page_ref;
         INSERT INTO page_ref (id, revision_id, ordinal) SELECT id, revision_id, ordinal FROM page;
         INSERT INTO document_fts(document_fts) VALUES ('rebuild');
         DELETE FROM document_search WHERE document_id NOT IN (SELECT id FROM document);",
    )?;
    let ids: Vec<String> =
        tx.prepare("SELECT id FROM document")?.query_map([], |r| r.get(0))?.collect::<Result<_, _>>()?;
    index_metadata(tx, &ids)?;
    tx.execute("UPDATE search_state SET generation = generation + 1", [])?;
    Ok(())
}
