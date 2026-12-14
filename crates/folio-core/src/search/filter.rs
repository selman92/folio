//! Scope and facet predicates over `document d`, sort keys and opaque cursors.

use std::hash::{Hash, Hasher};

use rusqlite::types::Value;
use rusqlite::{Connection, OptionalExtension};
use serde::{Serialize, de::DeserializeOwned};

use crate::contract::{Filters, Scope, SortOrder};
use crate::db::now_ms;
use crate::error::FolioError;

/// IDs per facet; more is a malformed request, not a filter.
const MAX_IDS: usize = 500;
const RECENT_MS: i64 = 30 * 24 * 60 * 60 * 1000;

/// SQL over `document d` with its positional parameters, in text order.
pub(crate) struct Pred {
    pub sql: String,
    pub params: Vec<Value>,
}

impl Pred {
    fn and(&mut self, sql: &str, params: impl IntoIterator<Item = Value>) {
        self.sql.push_str(" AND ");
        self.sql.push_str(sql);
        self.params.extend(params);
    }
}

const SUBFOLDERS: &str = "(WITH RECURSIVE sub(id) AS (SELECT value FROM json_each(?) \
     UNION SELECT f.id FROM folder f JOIN sub ON f.parent_id = sub.id) SELECT id FROM sub)";

/// Scope plus filters. Unknown IDs: `NotFound` for the scope, `Invalid` for request filters.
/// A saved view that is broken or references a missing ID matches nothing.
pub(crate) fn predicate(c: &Connection, lib_id: &str, scope: &Scope, filters: &Filters) -> Result<Pred, FolioError> {
    let mut p = Pred { sql: "d.library_id = ?".into(), params: vec![Value::Text(lib_id.into())] };
    if matches!(scope, Scope::Trash) {
        p.and("d.trashed_at IS NOT NULL", []);
    } else {
        p.and("d.trashed_at IS NULL", []);
    }
    match scope {
        Scope::Library | Scope::Trash => {}
        Scope::Inbox => p.and("d.review_state = 'inbox'", []),
        Scope::Starred => p.and("d.starred = 1", []),
        Scope::Recent => p.and("d.added_at >= ?", [Value::Integer(now_ms() - RECENT_MS)]),
        Scope::Folder { id } => {
            require(c, "folder", id).map_err(FolioError::NotFound)?;
            p.and(&format!("d.folder_id IN {SUBFOLDERS}"), [json_ids(std::slice::from_ref(id))]);
        }
        Scope::Category { id } => {
            require(c, "category", id).map_err(FolioError::NotFound)?;
            p.and("d.category_id = ?", [id.clone().into()]);
        }
        Scope::Person { id } => {
            require(c, "person", id).map_err(FolioError::NotFound)?;
            p.and("d.id IN (SELECT document_id FROM document_person WHERE person_id = ?)", [id.clone().into()]);
        }
        Scope::SavedView { id } => {
            let row: Option<(String, bool)> = c
                .query_row("SELECT filter_json, broken FROM saved_view WHERE id = ?1", [id], |r| {
                    Ok((r.get(0)?, r.get(1)?))
                })
                .optional()?;
            let (json, broken) = row.ok_or_else(|| FolioError::NotFound(format!("saved view {id}")))?;
            // `broken` is the catalog's verdict; the ID check only guards a missed update.
            match serde_json::from_str::<Filters>(&json) {
                Ok(view) if !broken && validate(c, &view).is_ok() => push_filters(&mut p, &view),
                _ => p.and("0", []), // never broader than the view meant
            }
        }
    }
    validate(c, filters).map_err(FolioError::Invalid)?;
    push_filters(&mut p, filters);
    Ok(p)
}

fn require(c: &Connection, table: &str, id: &str) -> Result<(), String> {
    // `table` is one of four literals from this module, never input.
    let found: Option<i64> = c
        .query_row(&format!("SELECT 1 FROM {table} WHERE id = ?1"), [id], |r| r.get(0))
        .optional()
        .map_err(|e| e.to_string())?;
    found.map(|_| ()).ok_or_else(|| format!("unknown {table} {id}"))
}

fn validate(c: &Connection, f: &Filters) -> Result<(), String> {
    for (table, ids) in [
        ("folder", &f.folder_ids),
        ("category", &f.category_ids),
        ("tag", &f.tag_ids),
        ("person", &f.person_ids),
        ("folder", &f.exclude_folder_ids),
        ("category", &f.exclude_category_ids),
        ("tag", &f.exclude_tag_ids),
        ("person", &f.exclude_person_ids),
    ] {
        if ids.len() > MAX_IDS {
            return Err(format!("more than {MAX_IDS} {table} filters"));
        }
        for id in ids {
            require(c, table, id)?;
        }
    }
    for d in [&f.date_from, &f.date_to].into_iter().flatten() {
        let ok = d.len() == 10
            && d.bytes().enumerate().all(|(i, b)| if i == 4 || i == 7 { b == b'-' } else { b.is_ascii_digit() });
        if !ok {
            return Err(format!("date bound {d:?} is not YYYY-MM-DD"));
        }
    }
    Ok(())
}

fn push_filters(p: &mut Pred, f: &Filters) {
    if !f.folder_ids.is_empty() {
        p.and(&format!("d.folder_id IN {SUBFOLDERS}"), [json_ids(&f.folder_ids)]);
    }
    if !f.exclude_folder_ids.is_empty() {
        p.and(&format!("(d.folder_id IS NULL OR d.folder_id NOT IN {SUBFOLDERS})"), [json_ids(&f.exclude_folder_ids)]);
    }
    if !f.category_ids.is_empty() {
        p.and("d.category_id IN (SELECT value FROM json_each(?))", [json_ids(&f.category_ids)]);
    }
    if !f.exclude_category_ids.is_empty() {
        p.and(
            "(d.category_id IS NULL OR d.category_id NOT IN (SELECT value FROM json_each(?)))",
            [json_ids(&f.exclude_category_ids)],
        );
    }
    for (ids, all, table, column) in [
        (&f.tag_ids, f.match_all_tags, "document_tag", "tag_id"),
        (&f.person_ids, f.match_all_people, "document_person", "person_id"),
    ] {
        if ids.is_empty() {
            continue;
        }
        if all {
            for id in ids {
                p.and(&format!("d.id IN (SELECT document_id FROM {table} WHERE {column} = ?)"), [id.clone().into()]);
            }
        } else {
            p.and(
                &format!("d.id IN (SELECT document_id FROM {table} WHERE {column} IN (SELECT value FROM json_each(?)))"),
                [json_ids(ids)],
            );
        }
    }
    for (ids, table, column) in [
        (&f.exclude_tag_ids, "document_tag", "tag_id"),
        (&f.exclude_person_ids, "document_person", "person_id"),
    ] {
        if !ids.is_empty() {
            p.and(
                &format!("d.id NOT IN (SELECT document_id FROM {table} WHERE {column} IN (SELECT value FROM json_each(?)))"),
                [json_ids(ids)],
            );
        }
    }
    if f.unfiled_only {
        p.and("d.folder_id IS NULL", []);
    }
    if f.uncategorized_only {
        p.and("d.category_id IS NULL", []);
    }
    if f.undated_only {
        p.and("d.doc_date IS NULL", []);
    }
    if f.has_notes {
        p.and("EXISTS (SELECT 1 FROM document_note n WHERE n.document_id = d.id)", []);
    }
    if f.starred_only {
        p.and("d.starred = 1", []);
    }
    // A dated document covers a range (a month, a year); it matches when that range overlaps
    // the bounds. Undated documents never satisfy a date bound.
    if let Some(from) = &f.date_from {
        p.and(
            "d.doc_date IS NOT NULL AND (CASE d.doc_date_precision \
               WHEN 'year' THEN substr(d.doc_date, 1, 4) || '-12-31' \
               WHEN 'month' THEN date(d.doc_date, 'start of month', '+1 month', '-1 day') \
               ELSE d.doc_date END) >= ?",
            [from.clone().into()],
        );
    }
    if let Some(to) = &f.date_to {
        p.and("d.doc_date IS NOT NULL AND d.doc_date <= ?", [to.clone().into()]);
    }
}

fn json_ids(ids: &[String]) -> Value {
    Value::Text(serde_json::to_string(ids).unwrap_or_else(|_| "[]".into()))
}

/// `(expression, descending)` sort keys over `document d`; `d.id` ascending always follows.
pub(crate) fn sort_keys(sort: &SortOrder) -> &'static [(&'static str, bool)] {
    match sort {
        // Undated documents last in both directions; same date (or none, like a fresh Inbox) by when added.
        SortOrder::Relevance | SortOrder::Newest => {
            &[("(d.doc_date IS NULL)", false), ("coalesce(d.doc_date, '')", true), ("d.added_at", true)]
        }
        SortOrder::Oldest => &[("(d.doc_date IS NULL)", false), ("coalesce(d.doc_date, '')", false), ("d.added_at", false)],
        SortOrder::RecentlyAdded => &[("d.added_at", true)],
        // ponytail: NOCASE folds ASCII only; use a fold()-keyed column if Turkish titles sort oddly.
        SortOrder::Title => &[("d.title COLLATE NOCASE", false)],
    }
}

pub(crate) fn order_by(keys: &[(&str, bool)]) -> String {
    let mut parts: Vec<String> = keys.iter().map(|(k, desc)| format!("{k} {}", if *desc { "DESC" } else { "ASC" })).collect();
    parts.push("d.id ASC".into());
    parts.join(", ")
}

/// Rows strictly after `(values, id)` in `order_by(keys)` order. Values bind in text order.
pub(crate) fn after(keys: &[(&str, bool)], values: &[Value], id: &str) -> Pred {
    let mut sql = "d.id > ?".to_string();
    let mut params = vec![Value::Text(id.into())];
    for ((k, desc), v) in keys.iter().zip(values).rev() {
        let op = if *desc { "<" } else { ">" };
        sql = format!("({k} {op} ? OR ({k} = ? AND {sql}))");
        let mut p = vec![v.clone(), v.clone()];
        p.extend(params);
        params = p;
    }
    Pred { sql, params }
}

/// Stable within a build; a cursor from another query or build is simply stale.
pub(crate) fn query_hash(parts: &impl Serialize) -> String {
    let mut h = std::collections::hash_map::DefaultHasher::new();
    serde_json::to_string(parts).unwrap_or_default().hash(&mut h);
    format!("{:016x}", h.finish())
}

pub(crate) fn encode_cursor(c: &impl Serialize) -> String {
    serde_json::to_vec(c).unwrap_or_default().iter().map(|b| format!("{b:02x}")).collect()
}

pub(crate) fn decode_cursor<T: DeserializeOwned>(s: &str) -> Result<T, FolioError> {
    let stale = || FolioError::StaleCursor("cursor does not match this query; start from the top".into());
    if s.len() % 2 != 0 || s.len() > 8192 {
        return Err(stale());
    }
    let bytes = (0..s.len())
        .step_by(2)
        .map(|i| s.get(i..i + 2).and_then(|b| u8::from_str_radix(b, 16).ok()))
        .collect::<Option<Vec<u8>>>()
        .ok_or_else(stale)?;
    serde_json::from_slice(&bytes).map_err(|_| stale())
}

pub(crate) fn json_value(v: &Value) -> serde_json::Value {
    match v {
        Value::Integer(i) => (*i).into(),
        Value::Real(f) => (*f).into(),
        Value::Text(s) => s.clone().into(),
        Value::Null | Value::Blob(_) => serde_json::Value::Null,
    }
}

pub(crate) fn sql_value(v: &serde_json::Value) -> Value {
    match v {
        serde_json::Value::Number(n) => n.as_i64().map_or_else(|| Value::Real(n.as_f64().unwrap_or(0.0)), Value::Integer),
        serde_json::Value::String(s) => Value::Text(s.clone()),
        _ => Value::Null,
    }
}
