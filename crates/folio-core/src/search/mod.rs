//! Search and listing (track C): scope, facet filters (OR within, AND between), sorting and
//! keyset cursors for lists; query parsing, FTS5 ranking, best-page collapse, excerpts and
//! UTF-16 match offsets for search; the metadata index and full rebuild.
//!
//! Indexes (migrations 011 and 015): `page_fts` over `page.text` and `document_fts` over
//! `document_search` (title, filename, labels and notes), both unicode61 with diacritics
//! removed and Turkish ı mapped to i.
//! User text never reaches FTS5 as syntax: it is tokenized here and every token is quoted.

mod filter;
mod text;

pub use text::fold;

use std::collections::{HashMap, HashSet};

use rusqlite::types::Value;
use rusqlite::{Connection, OptionalExtension, params_from_iter};
use serde::{Deserialize, Serialize};

use crate::contract::{
    DocumentPage, FacetCount, FilterFacets, FilterFacetsRequest, Filters, ListDocumentsRequest, Scope, SearchHit,
    SearchRequest, SearchResponse, SortOrder,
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
/// Rows each lane ranks (pages, documents); `total` still counts every match.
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

/// Computes exact cross-filtered facet counts for `req.scope` using SQLite `GROUP BY`.
/// Each facet is evaluated with its own constraints cleared (keeping all other active filters),
/// so multi-selecting within a facet remains OR-friendly while other facets narrow live.
pub fn filter_facets(lib: &Library, req: FilterFacetsRequest) -> Result<FilterFacets, FolioError> {
    lib.read(|c| {
        // Validate the scope and every filter ID up front.
        filter::predicate(c, lib.id(), &req.scope, &req.filters)?;

        let count_where = |f: &Filters, extra: &str| -> Result<u32, FolioError> {
            let pred = filter::predicate(c, lib.id(), &req.scope, f)?;
            Ok(c.query_row(
                &format!("SELECT count(*) FROM document d WHERE {} AND {extra}", pred.sql),
                params_from_iter(&pred.params),
                |r| r.get(0),
            )?)
        };

        // 1. Folders (+ ancestor rollup) & Unfiled count.
        let (folders, unfiled_count) = if matches!(req.scope, Scope::Folder { .. }) {
            (Vec::new(), 0)
        } else {
            let mut f = req.filters.clone();
            f.folder_ids.clear();
            f.exclude_folder_ids.clear();
            f.unfiled_only = false;
            let pred = filter::predicate(c, lib.id(), &req.scope, &f)?;

            let mut stmt = c.prepare(&format!(
                "SELECT d.folder_id, count(*) FROM document d WHERE {} AND d.folder_id IS NOT NULL GROUP BY d.folder_id",
                pred.sql
            ))?;
            let direct: Vec<(String, u32)> = stmt
                .query_map(params_from_iter(&pred.params), |r| Ok((r.get(0)?, r.get(1)?)))?
                .collect::<Result<_, _>>()?;

            let mut parents: HashMap<String, Option<String>> = HashMap::new();
            let mut fstmt = c.prepare("SELECT id, parent_id FROM folder WHERE library_id = ?1")?;
            for row in fstmt.query_map([lib.id()], |r| Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?)))? {
                let (id, parent) = row?;
                parents.insert(id, parent);
            }
            let mut totals: HashMap<String, u32> = HashMap::new();
            for (fid, count) in direct {
                let mut seen = HashSet::new();
                let mut cur = Some(fid);
                while let Some(id) = cur {
                    if !seen.insert(id.clone()) {
                        break;
                    }
                    *totals.entry(id.clone()).or_insert(0) += count;
                    cur = parents.get(&id).cloned().flatten();
                }
            }
            let mut list: Vec<FacetCount> = totals.into_iter().map(|(id, count)| FacetCount { id, count }).collect();
            list.sort_by(|a, b| b.count.cmp(&a.count).then_with(|| a.id.cmp(&b.id)));
            let unfiled = count_where(&f, "d.folder_id IS NULL")?;
            (list, unfiled)
        };

        // 2. Categories & Uncategorized count.
        let (categories, uncategorized_count) = if matches!(req.scope, Scope::Category { .. }) {
            (Vec::new(), 0)
        } else {
            let mut f = req.filters.clone();
            f.category_ids.clear();
            f.exclude_category_ids.clear();
            f.uncategorized_only = false;
            let pred = filter::predicate(c, lib.id(), &req.scope, &f)?;
            let mut stmt = c.prepare(&format!(
                "SELECT d.category_id, count(*) FROM document d WHERE {} AND d.category_id IS NOT NULL GROUP BY d.category_id ORDER BY count(*) DESC, d.category_id",
                pred.sql
            ))?;
            let list: Vec<FacetCount> = stmt
                .query_map(params_from_iter(&pred.params), |r| Ok(FacetCount { id: r.get(0)?, count: r.get(1)? }))?
                .collect::<Result<_, _>>()?;
            let uncat = count_where(&f, "d.category_id IS NULL")?;
            (list, uncat)
        };

        // 3. People (if match_all_people is active, keep person_ids so only co-occurring people remain).
        let people = if matches!(req.scope, Scope::Person { .. }) {
            Vec::new()
        } else {
            let mut f = req.filters.clone();
            if !f.match_all_people {
                f.person_ids.clear();
            }
            f.exclude_person_ids.clear();
            let pred = filter::predicate(c, lib.id(), &req.scope, &f)?;
            let mut stmt = c.prepare(&format!(
                "SELECT dp.person_id, count(DISTINCT d.id) FROM document d JOIN document_person dp ON dp.document_id = d.id WHERE {} GROUP BY dp.person_id ORDER BY count(DISTINCT d.id) DESC, dp.person_id",
                pred.sql
            ))?;
            stmt.query_map(params_from_iter(&pred.params), |r| Ok(FacetCount { id: r.get(0)?, count: r.get(1)? }))?
                .collect::<Result<_, _>>()?
        };

        // 4. Tags (if match_all_tags is active, keep tag_ids so only co-occurring tags remain).
        let tags = {
            let mut f = req.filters.clone();
            if !f.match_all_tags {
                f.tag_ids.clear();
            }
            f.exclude_tag_ids.clear();
            let pred = filter::predicate(c, lib.id(), &req.scope, &f)?;
            let mut stmt = c.prepare(&format!(
                "SELECT dt.tag_id, count(DISTINCT d.id) FROM document d JOIN document_tag dt ON dt.document_id = d.id WHERE {} GROUP BY dt.tag_id ORDER BY count(DISTINCT d.id) DESC, dt.tag_id",
                pred.sql
            ))?;
            stmt.query_map(params_from_iter(&pred.params), |r| Ok(FacetCount { id: r.get(0)?, count: r.get(1)? }))?
                .collect::<Result<_, _>>()?
        };

        // 5. Status counts: undated, has_notes, starred.
        let undated_count = {
            let mut f = req.filters.clone();
            f.date_from = None;
            f.date_to = None;
            f.undated_only = false;
            count_where(&f, "d.doc_date IS NULL")?
        };
        let has_notes_count = {
            let mut f = req.filters.clone();
            f.has_notes = false;
            count_where(&f, "EXISTS (SELECT 1 FROM document_note n WHERE n.document_id = d.id)")?
        };
        let starred_count = if matches!(req.scope, Scope::Starred) {
            0
        } else {
            let mut f = req.filters.clone();
            f.starred_only = false;
            count_where(&f, "d.starred = 1")?
        };

        Ok(FilterFacets {
            folders,
            categories,
            people,
            tags,
            unfiled_count,
            uncategorized_count,
            undated_count,
            has_notes_count,
            starred_count,
        })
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

// Every lane reads all of its matches once: the ranked list comes from them and so does the
// exact `total` (each matching document's scope flags land in `Matched`), so nothing re-runs a
// MATCH to count. Joins are fixed with CROSS JOIN, which SQLite never reorders: left to the
// planner, a selective scope made it drive from `document` and re-run the MATCH per row.

/// Matching documents: id -> (in the requested scope, in the library outside the trash).
type Matched = HashMap<String, (bool, bool)>;

/// The requested scope and the whole library, as two 0/1 result columns plus their parameters.
fn scope_columns(pred: &Pred, everywhere: &Pred) -> (String, Vec<Value>) {
    let sql = format!("coalesce({}, 0), coalesce({}, 0)", pred.sql, everywhere.sql); // NULL IN (...) is NULL
    (sql, pred.params.iter().chain(&everywhere.params).cloned().collect())
}

/// Best page per in-scope document, best first, taken from the PAGE_CAP best in-scope pages
/// (score, then page id); ties between documents go to the lower ID, within one to the first page.
// ponytail: bm25 is computed for every match (~40 ms for a word on all 100k pages, linear
// beyond). Past ~1M pages rank the commonest words by a cheaper signal or cap the scan.
fn page_lane(c: &Connection, expr: &str, scopes: (&Pred, &Pred), matched: &mut Matched) -> Result<Vec<(String, u32)>, FolioError> {
    // Score and map every match in one pass; ranking happens here, not in an SQL sort.
    let mut revisions: HashMap<String, u32> = HashMap::new();
    let mut pages: Vec<(f64, i64, u32, u32)> = Vec::new(); // score, page id, revision, ordinal
    let mut stmt = c.prepare_cached(
        "SELECT pr.revision_id, pr.ordinal, pr.id, bm25(page_fts) FROM page_fts
         CROSS JOIN page_ref pr ON pr.id = page_fts.rowid WHERE page_fts MATCH ?1",
    )?;
    let mut rows = stmt.query([expr])?;
    let mut last = (String::new(), u32::MAX);
    while let Some(r) = rows.next()? {
        let rev = r.get_ref(0)?.as_str().map_err(rusqlite::Error::from)?;
        // Matches come in page order, so a revision's pages mostly arrive together.
        if last.1 == u32::MAX || rev != last.0 {
            let next = revisions.len() as u32;
            last = (rev.to_owned(), *revisions.entry(rev.to_owned()).or_insert(next));
        }
        pages.push((r.get(3)?, r.get(2)?, last.1, r.get(1)?));
    }
    drop(rows);
    if pages.is_empty() {
        return Ok(Vec::new());
    }

    // Matched revisions -> their documents, where the revision is current.
    let mut names = vec![""; revisions.len()];
    for (name, &i) in &revisions {
        names[i as usize] = name;
    }
    let (columns, mut params) = scope_columns(scopes.0, scopes.1);
    params.push(Value::Text(serde_json::to_string(&names)?));
    let mut stmt = c.prepare_cached(&format!(
        "SELECT j.key, d.id, {columns} FROM json_each(?) j CROSS JOIN document d ON d.current_revision_id = j.value"
    ))?;
    let mut docs: Vec<Option<String>> = vec![None; names.len()];
    let mut rows = stmt.query(params_from_iter(params))?;
    while let Some(r) = rows.next()? {
        let (i, id, scoped, all): (i64, String, bool, bool) = (r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?);
        if scoped || all {
            matched.insert(id.clone(), (scoped, all));
        }
        if scoped {
            docs[i as usize] = Some(id);
        }
    }

    // bm25 of a match is never 0, so total_cmp orders scores as SQL does.
    let mut hits: Vec<(f64, i64, &String, u32)> =
        pages.into_iter().filter_map(|(s, id, rev, ord)| docs[rev as usize].as_ref().map(|d| (s, id, d, ord))).collect();
    if hits.len() > PAGE_CAP {
        hits.select_nth_unstable_by(PAGE_CAP - 1, |a, b| a.0.total_cmp(&b.0).then(a.1.cmp(&b.1)));
        hits.truncate(PAGE_CAP);
    }
    hits.sort_by(|a, b| a.0.total_cmp(&b.0).then_with(|| a.2.cmp(b.2)).then(a.3.cmp(&b.3)));
    let mut seen = HashSet::new();
    Ok(hits.into_iter().filter(|h| seen.insert(h.2)).map(|h| (h.2.clone(), h.3)).collect())
}

/// Documents whose title, filename, labels or notes match, title weighted highest; with titles.
/// Ranks the first META_CAP in scope.
fn meta_lane(c: &Connection, expr: &str, scopes: (&Pred, &Pred), matched: &mut Matched) -> Result<Vec<(String, String)>, FolioError> {
    let (columns, params) = scope_columns(scopes.0, scopes.1);
    let mut stmt = c.prepare_cached(&format!(
        "WITH m AS MATERIALIZED (SELECT rowid AS id, bm25(document_fts, 0.0, 10.0, 4.0, 2.0, 3.0) AS score
                                 FROM document_fts WHERE document_fts MATCH ?)
         SELECT d.id, d.title, {columns} FROM m
         CROSS JOIN document_search s ON s.id = m.id
         CROSS JOIN document d ON d.id = s.document_id
         ORDER BY m.score, d.id"
    ))?;
    let mut out = Vec::new();
    let mut rows = stmt.query(params_from_iter(std::iter::once(Value::Text(expr.into())).chain(params)))?;
    while let Some(r) = rows.next()? {
        let (id, scoped, all): (String, bool, bool) = (r.get(0)?, r.get(2)?, r.get(3)?);
        if scoped && out.len() < META_CAP {
            out.push((id.clone(), r.get(1)?));
        }
        if scoped || all {
            matched.insert(id, (scoped, all));
        }
    }
    Ok(out)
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
    patterns: Vec<Pattern>,
    matched: Matched,
}

/// Identifier, metadata and page lanes, fused by reciprocal rank. Scope, active revision,
/// trash and facets apply inside every lane query, before its limit.
fn rank(c: &Connection, terms: &[Term], scopes: (&Pred, &Pred)) -> Result<Ranking, FolioError> {
    let page_general = fts_expr(c, terms, "page_vocab")?;
    let meta_general = fts_expr(c, terms, "document_vocab")?;
    let mut patterns: Vec<Pattern> = terms.iter().map(|t| t.pattern.clone()).collect();
    let words: Vec<&String> = terms.iter().flat_map(|t| &t.pattern.tokens).collect();

    let mut matched = Matched::new();
    let mut found: HashMap<String, Candidate> = HashMap::new();
    let mut credit = |id: &str, rank: usize, page: Option<u32>, exact: bool| {
        let cand = found.entry(id.to_owned()).or_insert_with(|| Candidate { id: id.to_owned(), page: None, tier: 1, score: 0.0 });
        cand.score += 1.0 / (RRF_K + rank as f64 + 1.0);
        cand.page = cand.page.or(page);
        if exact {
            cand.tier = 0;
        }
    };

    if let Some(key) = identifier_key(terms) {
        for fts in ["page_fts", "document_fts"] {
            let spellings = identifier_spellings(c, fts, &key)?;
            let Some(ids) = any_of(&spellings) else { continue };
            if fts == "page_fts" {
                let rows = page_lane(c, &ids, scopes, &mut matched)?;
                rows.iter().enumerate().for_each(|(i, (id, page))| credit(id, i, Some(*page), true));
            } else {
                let rows = meta_lane(c, &ids, scopes, &mut matched)?;
                rows.iter().enumerate().for_each(|(i, (id, _))| credit(id, i, None, true));
            }
            patterns.extend(spellings.into_iter().map(|tokens| Pattern { tokens, prefix: false }));
        }
    }

    let rows = meta_lane(c, &meta_general, scopes, &mut matched)?;
    for (i, (id, title)) in rows.iter().enumerate() {
        let title_words: Vec<String> = text::tokens(title).into_iter().map(|t| t.folded).collect();
        let whole_title = title_words.len() == words.len() && title_words.iter().zip(&words).all(|(a, b)| a == *b);
        credit(id, i, None, whole_title);
    }
    let rows = page_lane(c, &page_general, scopes, &mut matched)?;
    rows.iter().enumerate().for_each(|(i, (id, page))| credit(id, i, Some(*page), false));

    let mut candidates: Vec<Candidate> = found.into_values().collect();
    candidates.sort_by(|a, b| a.tier.cmp(&b.tier).then(b.score.total_cmp(&a.score)).then_with(|| a.id.cmp(&b.id)));
    Ok(Ranking { candidates, patterns, matched })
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
        let everywhere = filter::predicate(c, lib.id(), &Scope::Library, &Filters::default())?;
        if terms.is_empty() {
            return Ok(response);
        }

        let Ranking { mut candidates, patterns, matched } = rank(c, &terms, (&pred, &everywhere))?;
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

        response.total = matched.values().filter(|m| m.0).count() as u32;
        let all = matched.values().filter(|m| m.1).count() as u32;
        // Trash is disjoint from the library; every other scope is a subset of it.
        response.matches_outside_scope = if req.scope == Scope::Trash { all } else { all.saturating_sub(response.total) };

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
        let mut note_bodies =
            c.prepare_cached("SELECT body FROM document_note WHERE document_id = ?1 ORDER BY created_at DESC, id DESC")?;
        for (cand, document) in slice.iter().zip(load_documents(c, &ids)?) {
            // A hit with no matching page shows its newest matching note, if a note is why it matched.
            let mut note = None;
            if cand.page.is_none() && document.note_count > 0 {
                let mut rows = note_bodies.query([&cand.id])?;
                while let Some(r) = rows.next()? {
                    let body: String = r.get(0)?;
                    let found = text::find(&body, &patterns);
                    if !found.is_empty() {
                        note = Some(text::excerpt(&body, &found));
                        break;
                    }
                }
            }
            let matched_note = note.is_some();
            let (excerpt, match_offsets) = match note {
                Some(note) => note,
                None => {
                    // Other metadata-only hits show the start of the first page.
                    let body: String =
                        page_text.query_row((&cand.id, cand.page.unwrap_or(1)), |r| r.get(0)).optional()?.unwrap_or_default();
                    text::excerpt(&body, &text::find(&body, &patterns))
                }
            };
            let title_match_offsets = text::utf16_ranges(&document.title, &text::find(&document.title, &patterns));
            response.hits.push(SearchHit { document, page: cand.page, excerpt, match_offsets, title_match_offsets, matched_note });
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
/// filename, folder, category, tags, people, aliases or notes.
pub fn index_metadata(tx: &Connection, document_ids: &[String]) -> Result<(), FolioError> {
    let mut delete = tx.prepare_cached("DELETE FROM document_search WHERE document_id = ?1")?;
    let mut insert = tx.prepare_cached(
        "INSERT INTO document_search (document_id, title, original_filename, labels, notes)
         SELECT d.id, replace(d.title, 'ı', 'i'), replace(r.original_filename, 'ı', 'i'),
                replace(concat_ws(' ', f.name, c.name,
                  (SELECT group_concat(t.name, ' ')
                     FROM document_tag dt JOIN tag t ON t.id = dt.tag_id
                    WHERE dt.document_id = d.id),
                  (SELECT group_concat(p.name || coalesce(' ' ||
                            (SELECT group_concat(a.alias, ' ') FROM alias a WHERE a.person_id = p.id), ''), ' ')
                     FROM person p
                    WHERE p.id IN (SELECT person_id FROM document_person WHERE document_id = d.id))), 'ı', 'i'),
                replace(coalesce((SELECT group_concat(n.body, char(10)) FROM document_note n WHERE n.document_id = d.id), ''),
                        'ı', 'i')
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
