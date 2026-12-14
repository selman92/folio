//! The change log behind undo, idempotent mutations and event `seq`s.
//!
//! Every change row describes one entity as field maps: `old_json` before, `new_json` after,
//! NULL meaning "did not exist". Document rows hold only the fields that changed; links are
//! fields too (`tag/<tagId>`, `person/<personId>/<role>`, value = linked). Catalog rows hold
//! the changed fields, or the full snapshot when the entity was created or deleted. Document
//! notes are logged the same way (`documentNote`) but count as document changes for events.
//!
//! Undo walks a group newest-first and reverts a field only while it still holds the value
//! the action set; anything changed since is left alone and reported as skipped.

use std::collections::BTreeSet;

use rusqlite::{Connection, ErrorCode, OptionalExtension};
use serde::{Serialize, de::DeserializeOwned};
use serde_json::{Map, Value, json};

use crate::contract::{ChangeReceipt, DocDate, DocumentRecord, Filters, FolioEvent, Skipped};
use crate::db::{Library, enum_to_sql, load_documents, name_key, new_id, now_ms};
use crate::error::FolioError;
use crate::search;

pub(super) type Fields = Map<String, Value>;

// ponytail: count-based retention (whole groups beyond the newest 100k change rows); groups
// that changed nothing keep their replay record for 30 days. Make both settings if users ask
// for longer undo.
const KEEP_CHANGES: i64 = 100_000;
const MUTATION_TTL_MS: i64 = 30 * 24 * 60 * 60 * 1000;

pub(super) fn fields<const N: usize>(pairs: [(&str, Value); N]) -> Fields {
    pairs.into_iter().map(|(k, v)| (k.to_owned(), v)).collect()
}

/// One user action: its change rows share `group` (the undo ID).
pub(super) struct Log {
    pub lib: String,
    pub group: String,
    mutation: String,
    /// Documents whose own fields changed: version bump, reindex, `DocumentsChanged`.
    pub docs: BTreeSet<String>,
    /// Documents whose search labels changed through a renamed catalog entity.
    reindex: BTreeSet<String>,
    /// Documents whose notes changed: reindex and `DocumentsChanged`, but no version bump.
    note_docs: BTreeSet<String>,
    doc_seq: i64,
    cat_seq: i64,
    /// Store the response for replay (false for conflicts, which applied nothing).
    pub keep: bool,
    pub skipped: Vec<Skipped>,
}

impl Log {
    pub fn new(lib: &str, mutation: Option<&str>) -> Self {
        let group = new_id("u");
        Self {
            lib: lib.to_owned(),
            mutation: mutation.map_or_else(|| group.clone(), str::to_owned),
            group,
            docs: BTreeSet::new(),
            reindex: BTreeSet::new(),
            note_docs: BTreeSet::new(),
            doc_seq: 0,
            cat_seq: 0,
            keep: true,
            skipped: Vec::new(),
        }
    }

    fn record(&mut self, tx: &Connection, kind: &str, id: &str, old: Option<&Fields>, new: Option<&Fields>) -> Result<(), FolioError> {
        let json = |f: Option<&Fields>| f.map(|f| Value::Object(f.clone()).to_string());
        tx.prepare_cached(
            "INSERT INTO change (library_id, group_id, mutation_id, entity_kind, entity_id, old_json, new_json, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
        )?
        .execute((&self.lib, &self.group, &self.mutation, kind, id, json(old), json(new), now_ms()))?;
        let seq = tx.last_insert_rowid();
        match kind {
            "document" => {
                self.docs.insert(id.to_owned());
                self.doc_seq = seq;
            }
            "suggestion" => {}
            "documentNote" => {
                // An edit records only the changed fields; the note's row names its document.
                let doc = [new, old].into_iter().flatten().find_map(|f| f.get("documentId")?.as_str()).map(str::to_owned);
                let doc = match doc {
                    Some(doc) => Some(doc),
                    None => tx
                        .query_row("SELECT document_id FROM document_note WHERE id = ?1", [id], |r| r.get(0))
                        .optional()?,
                };
                if let Some(doc) = doc {
                    self.reindex.insert(doc.clone());
                    self.note_docs.insert(doc);
                }
                self.doc_seq = seq;
            }
            _ => {
                self.cat_seq = seq;
                self.reindex.extend(referencing_docs(tx, kind, id)?);
            }
        }
        Ok(())
    }

    fn skip(&mut self, kind: &str, id: &str, field: &str) {
        self.skipped.push(Skipped { entity_kind: kind.into(), entity_id: id.into(), field: field.into() });
    }

    /// Bumps versions, refreshes search rows and saved-view health, prunes old history.
    /// Call once, inside the transaction, after the last change.
    pub fn finish(&self, tx: &Connection) -> Result<(), FolioError> {
        let mut bump = tx.prepare_cached("UPDATE document SET version = version + 1 WHERE id = ?1")?;
        for d in &self.docs {
            bump.execute([d])?;
        }
        let ids: Vec<String> = self.docs.union(&self.reindex).cloned().collect();
        search::index_metadata(tx, &ids)?;
        if self.cat_seq > 0 {
            refresh_saved_views(tx, &self.lib)?;
        }
        prune(tx, &self.group)
    }

    /// Documents changed themselves or through their notes.
    fn changed_docs(&self) -> Vec<String> {
        self.docs.union(&self.note_docs).cloned().collect()
    }

    pub fn receipt(&self) -> ChangeReceipt {
        let document_ids = self.changed_docs();
        ChangeReceipt { affected: document_ids.len() as u32, document_ids, undo_id: Some(self.group.clone()) }
    }

    fn emit(&self, lib: &Library) {
        let mut events = Vec::new();
        let document_ids = self.changed_docs();
        if !document_ids.is_empty() {
            events.push((self.doc_seq, FolioEvent::DocumentsChanged { seq: self.doc_seq as u64, document_ids }));
        }
        if self.cat_seq > 0 {
            events.push((self.cat_seq, FolioEvent::CatalogChanged { seq: self.cat_seq as u64 }));
        }
        events.sort_by_key(|e| e.0);
        for (_, e) in events {
            lib.emit(e);
        }
    }
}

/// Runs one write. With a mutation `(id, request_json)`, a replay of the same request returns
/// the stored response and applies nothing; reusing the ID for another request is `Invalid`.
/// Events go out after commit.
pub(super) fn run<T: Serialize + DeserializeOwned>(
    lib: &Library,
    mutation: Option<(&str, String)>,
    f: impl FnOnce(&Connection, &mut Log) -> Result<T, FolioError>,
) -> Result<T, FolioError> {
    let (out, log) = lib.write(|tx| {
        if let Some((id, request)) = &mutation {
            if id.trim().is_empty() {
                return Err(FolioError::Invalid("mutationId is required".into()));
            }
            let prev: Option<(String, String)> = tx
                .query_row(
                    "SELECT request_json, response_json FROM mutation WHERE library_id = ?1 AND mutation_id = ?2",
                    (lib.id(), id),
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()?;
            if let Some((req, resp)) = prev {
                if req != *request {
                    return Err(FolioError::Invalid(format!("mutation {id} was already used for a different request")));
                }
                return Ok((serde_json::from_str(&resp)?, None));
            }
        }
        let mut log = Log::new(lib.id(), mutation.as_ref().map(|m| m.0));
        let out = f(tx, &mut log)?;
        // Every group this module writes gets a mutation row (keyed by the group ID when the
        // request has no mutation ID): that row is what marks a group as undoable and prunable,
        // so change rows written by other tracks (imports, purge tombstones) are never touched.
        if log.keep {
            let (id, request) = mutation.as_ref().map_or((log.group.as_str(), "null"), |(i, r)| (*i, r.as_str()));
            tx.execute(
                "INSERT INTO mutation (library_id, mutation_id, request_json, response_json, group_id, created_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                (lib.id(), id, request, serde_json::to_string(&out)?, &log.group, now_ms()),
            )?;
        }
        Ok((out, Some(log)))
    })?;
    if let Some(log) = log {
        log.emit(lib);
    }
    Ok(out)
}

/// Drops this module's oldest groups once they fall `KEEP_CHANGES` rows behind (and empty
/// groups after `MUTATION_TTL_MS`). Rows of groups without a mutation row are not ours.
// ponytail: looks at the 64 oldest groups per write, relying on groups being created in seq
// order; a sweep job would be needed if writes ever outpace that.
fn prune(tx: &Connection, current_group: &str) -> Result<(), FolioError> {
    let cut: i64 = tx.query_row("SELECT coalesce(max(seq), 0) - ?1 FROM change", [KEEP_CHANGES], |r| r.get(0))?;
    let oldest: Vec<(String, Option<i64>, i64)> = tx
        .prepare_cached(
            "SELECT m.group_id, (SELECT min(seq) FROM change c WHERE c.group_id = m.group_id), m.created_at
             FROM mutation m WHERE m.group_id != ?1 ORDER BY m.created_at, m.rowid LIMIT 64",
        )?
        .query_map([current_group], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
        .collect::<Result<_, _>>()?;
    for (group, first_seq, at) in oldest {
        let expired = match first_seq {
            Some(seq) => seq <= cut,
            None => at < now_ms() - MUTATION_TTL_MS,
        };
        if expired {
            tx.execute("DELETE FROM change WHERE group_id = ?1", [&group])?;
            tx.execute("DELETE FROM mutation WHERE group_id = ?1", [&group])?;
        }
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Documents
// ---------------------------------------------------------------------------

pub(super) fn load_one(tx: &Connection, id: &str) -> Result<DocumentRecord, FolioError> {
    Ok(load_documents(tx, &[id.to_owned()])?.remove(0))
}

fn person_key(key: &str) -> Option<(&str, &str)> {
    key.strip_prefix("person/")?.split_once('/')
}

fn doc_value(rec: &DocumentRecord, key: &str) -> Result<Value, FolioError> {
    Ok(match key {
        "title" => json!(rec.title),
        "folderId" => json!(rec.folder_id),
        "categoryId" => json!(rec.category_id),
        "date" => serde_json::to_value(&rec.date)?,
        "starred" => json!(rec.starred),
        "reviewState" => json!(enum_to_sql(&rec.review_state)?),
        "trashedAt" => json!(rec.trashed_at),
        _ => {
            if let Some(tag) = key.strip_prefix("tag/") {
                json!(rec.tag_ids.iter().any(|t| t == tag))
            } else if let Some((person, role)) = person_key(key) {
                json!(rec.people.iter().any(|p| p.person_id == person && p.role.as_deref().unwrap_or("") == role))
            } else {
                return Err(FolioError::Internal(format!("unknown document field {key}")));
            }
        }
    })
}

/// `Ok(false)` when a constraint rejects the write (for example a link to a deleted tag).
fn constraint_ok(r: rusqlite::Result<usize>) -> Result<bool, FolioError> {
    match r {
        Ok(_) => Ok(true),
        Err(rusqlite::Error::SqliteFailure(e, _)) if e.code == ErrorCode::ConstraintViolation => Ok(false),
        Err(e) => Err(e.into()),
    }
}

fn set_doc_value(tx: &Connection, lib: &str, doc: &str, key: &str, v: &Value) -> Result<bool, FolioError> {
    let set = |col: &str, v: &dyn rusqlite::ToSql| {
        tx.execute(&format!("UPDATE document SET {col} = ?2 WHERE id = ?1"), (doc, v))
    };
    let r = match key {
        "title" => set("title", &v.as_str()),
        "folderId" => set("folder_id", &v.as_str()),
        "categoryId" => set("category_id", &v.as_str()),
        "starred" => set("starred", &v.as_bool()),
        "reviewState" => set("review_state", &v.as_str()),
        "trashedAt" => set("trashed_at", &v.as_i64()),
        "date" => {
            let d: Option<DocDate> = serde_json::from_value(v.clone())?;
            let (value, precision, source) = match &d {
                Some(d) => (Some(d.value.as_str()), Some(enum_to_sql(&d.precision)?), Some(enum_to_sql(&d.source)?)),
                None => (None, None, None),
            };
            tx.execute(
                "UPDATE document SET doc_date = ?2, doc_date_precision = ?3, doc_date_source = ?4 WHERE id = ?1",
                (doc, value, precision, source),
            )
        }
        _ => {
            let link = v.as_bool() == Some(true);
            if let Some(tag) = key.strip_prefix("tag/") {
                if link {
                    tx.execute(
                        "INSERT INTO document_tag (library_id, document_id, tag_id, created_at) VALUES (?1, ?2, ?3, ?4)",
                        (lib, doc, tag, now_ms()),
                    )
                } else {
                    tx.execute("DELETE FROM document_tag WHERE document_id = ?1 AND tag_id = ?2", (doc, tag))
                }
            } else if let Some((person, role)) = person_key(key) {
                if link {
                    tx.execute(
                        "INSERT INTO document_person (library_id, document_id, person_id, role, created_at) VALUES (?1, ?2, ?3, ?4, ?5)",
                        (lib, doc, person, role, now_ms()),
                    )
                } else {
                    tx.execute(
                        "DELETE FROM document_person WHERE document_id = ?1 AND person_id = ?2 AND role = ?3",
                        (doc, person, role),
                    )
                }
            } else {
                return Err(FolioError::Internal(format!("unknown document field {key}")));
            }
        }
    };
    constraint_ok(r)
}

/// Sets `targets` on one document and records the fields that actually changed. Returns
/// their previous values, or `None` when nothing changed. Targets must be validated.
pub(super) fn change_doc(tx: &Connection, log: &mut Log, doc: &str, targets: &Fields) -> Result<Option<Fields>, FolioError> {
    change_doc_ordered(tx, log, doc, targets, &[])
}

/// `change_doc` applying the keys in `order` first, in that order, so links made together
/// are stored (and read back) in the order they were asked for. The log is the same.
pub(super) fn change_doc_ordered(
    tx: &Connection,
    log: &mut Log,
    doc: &str,
    targets: &Fields,
    order: &[String],
) -> Result<Option<Fields>, FolioError> {
    let rec = load_one(tx, doc)?;
    let (mut old, mut new) = (Fields::new(), Fields::new());
    for k in order.iter().chain(targets.keys()) {
        let Some(v) = targets.get(k) else { continue };
        if new.contains_key(k) {
            continue; // applied already
        }
        let cur = doc_value(&rec, k)?;
        if &cur == v {
            continue;
        }
        if !set_doc_value(tx, &log.lib, doc, k, v)? {
            return Err(FolioError::Invalid(format!("{k} refers to something that no longer exists")));
        }
        old.insert(k.clone(), cur);
        new.insert(k.clone(), v.clone());
    }
    if new.is_empty() {
        return Ok(None);
    }
    log.record(tx, "document", doc, Some(&old), Some(&new))?;
    Ok(Some(old))
}

// ---------------------------------------------------------------------------
// Catalog entities (and suggestion state)
// ---------------------------------------------------------------------------

pub(super) fn table(kind: &str) -> Result<&'static str, FolioError> {
    Ok(match kind {
        "folder" => "folder",
        "category" => "category",
        "tag" => "tag",
        "person" => "person",
        "savedView" => "saved_view",
        "suggestion" => "suggestion",
        "documentNote" => "document_note",
        _ => return Err(FolioError::Internal(format!("unknown entity kind {kind}"))),
    })
}

pub(super) fn exists(tx: &Connection, lib: &str, table: &str, id: &str) -> Result<bool, FolioError> {
    let sql = format!("SELECT EXISTS(SELECT 1 FROM {table} WHERE id = ?1 AND library_id = ?2)");
    Ok(tx.prepare_cached(&sql)?.query_row((id, lib), |r| r.get(0))?)
}

pub(super) fn ids(tx: &Connection, sql: &str, param: &str) -> Result<Vec<String>, FolioError> {
    Ok(tx.prepare_cached(sql)?.query_map([param], |r| r.get(0))?.collect::<Result<_, _>>()?)
}

fn referencing_docs(tx: &Connection, kind: &str, id: &str) -> Result<Vec<String>, FolioError> {
    let sql = match kind {
        "folder" => "SELECT id FROM document WHERE folder_id = ?1",
        "category" => "SELECT id FROM document WHERE category_id = ?1",
        "tag" => "SELECT document_id FROM document_tag WHERE tag_id = ?1",
        "person" => "SELECT DISTINCT document_id FROM document_person WHERE person_id = ?1",
        _ => return Ok(Vec::new()),
    };
    ids(tx, sql, id)
}

/// Current fields of a catalog entity, `None` when it does not exist.
pub(super) fn read_entity(tx: &Connection, lib: &str, kind: &str, id: &str) -> Result<Option<Fields>, FolioError> {
    let one = |sql: &str, f: &dyn Fn(&rusqlite::Row) -> rusqlite::Result<Value>| -> Result<Option<Value>, FolioError> {
        Ok(tx.prepare_cached(sql)?.query_row((id, lib), |r| f(r)).optional()?)
    };
    let v = match kind {
        "folder" => one("SELECT name, parent_id FROM folder WHERE id = ?1 AND library_id = ?2", &|r| {
            Ok(json!({ "name": r.get::<_, String>(0)?, "parentId": r.get::<_, Option<String>>(1)? }))
        })?,
        "category" => one("SELECT name, color FROM category WHERE id = ?1 AND library_id = ?2", &|r| {
            Ok(json!({ "name": r.get::<_, String>(0)?, "color": r.get::<_, Option<String>>(1)? }))
        })?,
        "tag" => one("SELECT name FROM tag WHERE id = ?1 AND library_id = ?2", &|r| {
            Ok(json!({ "name": r.get::<_, String>(0)? }))
        })?,
        "person" => {
            let p = one("SELECT name, note FROM person WHERE id = ?1 AND library_id = ?2", &|r| {
                Ok(json!({ "name": r.get::<_, String>(0)?, "note": r.get::<_, Option<String>>(1)? }))
            })?;
            match p {
                Some(mut p) => {
                    p["aliases"] = json!(ids(tx, "SELECT alias FROM alias WHERE person_id = ?1 ORDER BY rowid", id)?);
                    Some(p)
                }
                None => None,
            }
        }
        "savedView" => {
            let v = one("SELECT name, filter_json FROM saved_view WHERE id = ?1 AND library_id = ?2", &|r| {
                Ok(json!({ "name": r.get::<_, String>(0)?, "filters": r.get::<_, String>(1)? }))
            })?;
            match v {
                Some(mut v) => {
                    v["filters"] = serde_json::from_str(v["filters"].as_str().unwrap_or("null"))?;
                    Some(v)
                }
                None => None,
            }
        }
        "suggestion" => one("SELECT state FROM suggestion WHERE id = ?1 AND library_id = ?2", &|r| {
            Ok(json!({ "state": r.get::<_, String>(0)? }))
        })?,
        "documentNote" => one(
            "SELECT document_id, body, created_at, updated_at FROM document_note WHERE id = ?1 AND library_id = ?2",
            &|r| {
                Ok(json!({
                    "documentId": r.get::<_, String>(0)?,
                    "body": r.get::<_, String>(1)?,
                    "createdAt": r.get::<_, i64>(2)?,
                    "updatedAt": r.get::<_, i64>(3)?,
                }))
            },
        )?,
        _ => return Err(FolioError::Internal(format!("unknown entity kind {kind}"))),
    };
    Ok(v.map(|v| match v {
        Value::Object(m) => m,
        _ => Fields::new(),
    }))
}

/// Upserts the full field set. `Ok(false)` when a constraint rejects it (name taken,
/// missing parent, folder cycle).
fn write_entity(tx: &Connection, lib: &str, kind: &str, id: &str, f: &Fields) -> Result<bool, FolioError> {
    let s = |k: &str| f.get(k).and_then(Value::as_str);
    let now = now_ms();
    let r = match kind {
        "folder" => tx.execute(
            "INSERT INTO folder (id, library_id, name, parent_id, created_at) VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT (id) DO UPDATE SET name = excluded.name, parent_id = excluded.parent_id",
            (id, lib, s("name"), s("parentId"), now),
        ),
        "category" => tx.execute(
            "INSERT INTO category (id, library_id, name, name_key, color, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
             ON CONFLICT (id) DO UPDATE SET name = excluded.name, name_key = excluded.name_key, color = excluded.color",
            (id, lib, s("name"), s("name").map(name_key), s("color"), now),
        ),
        "tag" => tx.execute(
            "INSERT INTO tag (id, library_id, name, name_key, created_at) VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT (id) DO UPDATE SET name = excluded.name, name_key = excluded.name_key",
            (id, lib, s("name"), s("name").map(name_key), now),
        ),
        "person" => {
            let r = tx.execute(
                "INSERT INTO person (id, library_id, name, note, created_at) VALUES (?1, ?2, ?3, ?4, ?5)
                 ON CONFLICT (id) DO UPDATE SET name = excluded.name, note = excluded.note",
                (id, lib, s("name"), s("note"), now),
            );
            if r.is_ok() {
                tx.execute("DELETE FROM alias WHERE person_id = ?1", [id])?;
                for a in f.get("aliases").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str) {
                    tx.execute(
                        "INSERT INTO alias (id, library_id, person_id, alias, alias_key) VALUES (?1, ?2, ?3, ?4, ?5)",
                        (new_id("a"), lib, id, a, name_key(a)),
                    )?;
                }
            }
            r
        }
        "savedView" => tx.execute(
            "INSERT INTO saved_view (id, library_id, name, filter_json, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?5)
             ON CONFLICT (id) DO UPDATE SET name = excluded.name, filter_json = excluded.filter_json, updated_at = excluded.updated_at",
            (id, lib, s("name"), f.get("filters").map(Value::to_string), now),
        ),
        "suggestion" => tx.execute("UPDATE suggestion SET state = ?2 WHERE id = ?1", (id, s("state"))),
        "documentNote" => {
            // Timestamps are fields, so undoing a delete or an edit brings the old ones back.
            let created = f.get("createdAt").and_then(Value::as_i64).unwrap_or(now);
            let updated = f.get("updatedAt").and_then(Value::as_i64).unwrap_or(created);
            tx.execute(
                "INSERT INTO document_note (id, library_id, document_id, body, created_at, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)
                 ON CONFLICT (id) DO UPDATE SET body = excluded.body, updated_at = excluded.updated_at",
                (id, lib, s("documentId"), s("body"), created, updated),
            )
        }
        _ => return Err(FolioError::Internal(format!("unknown entity kind {kind}"))),
    };
    constraint_ok(r)
}

/// Creates an entity with the full field set and records it. `Ok(false)` on a constraint.
pub(super) fn create_entity(tx: &Connection, log: &mut Log, kind: &str, id: &str, f: &Fields) -> Result<bool, FolioError> {
    if !write_entity(tx, &log.lib, kind, id, f)? {
        return Ok(false);
    }
    log.record(tx, kind, id, None, Some(f))?;
    Ok(true)
}

/// Applies `patch` to an existing entity and records the fields that changed.
/// `Ok(false)` on a constraint; nothing is written then.
pub(super) fn update_entity(tx: &Connection, log: &mut Log, kind: &str, id: &str, patch: &Fields) -> Result<bool, FolioError> {
    let Some(mut full) = read_entity(tx, &log.lib, kind, id)? else {
        return Err(FolioError::NotFound(format!("{kind} {id}")));
    };
    let (mut old, mut new) = (Fields::new(), Fields::new());
    for (k, v) in patch {
        let cur = full.get(k).cloned().unwrap_or(Value::Null);
        if &cur != v {
            old.insert(k.clone(), cur);
            new.insert(k.clone(), v.clone());
        }
    }
    if new.is_empty() {
        return Ok(true);
    }
    full.extend(new.clone());
    if !write_entity(tx, &log.lib, kind, id, &full)? {
        return Ok(false);
    }
    log.record(tx, kind, id, Some(&old), Some(&new))?;
    Ok(true)
}

/// Deletes an entity (references must already be moved) and records its full snapshot.
pub(super) fn remove_entity(tx: &Connection, log: &mut Log, kind: &str, id: &str) -> Result<(), FolioError> {
    let Some(cur) = read_entity(tx, &log.lib, kind, id)? else {
        return Err(FolioError::NotFound(format!("{kind} {id}")));
    };
    tx.execute(&format!("DELETE FROM {} WHERE id = ?1", table(kind)?), [id])?;
    log.record(tx, kind, id, Some(&cur), None)
}

fn in_use(tx: &Connection, kind: &str, id: &str) -> Result<bool, FolioError> {
    let sql = match kind {
        "folder" => {
            "SELECT EXISTS(SELECT 1 FROM document WHERE folder_id = ?1) OR EXISTS(SELECT 1 FROM folder WHERE parent_id = ?1)
                 OR EXISTS(SELECT 1 FROM import_batch WHERE target_folder_id = ?1)"
        }
        "category" => "SELECT EXISTS(SELECT 1 FROM document WHERE category_id = ?1)",
        "tag" => "SELECT EXISTS(SELECT 1 FROM document_tag WHERE tag_id = ?1)",
        "person" => "SELECT EXISTS(SELECT 1 FROM document_person WHERE person_id = ?1)",
        _ => return Ok(false),
    };
    Ok(tx.query_row(sql, [id], |r| r.get(0))?)
}

/// First filter ID that no longer exists in the library.
pub(super) fn missing_ref(tx: &Connection, lib: &str, f: &Filters) -> Result<Option<String>, FolioError> {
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
        for id in ids {
            if !exists(tx, lib, table, id)? {
                return Ok(Some(id.clone()));
            }
        }
    }
    Ok(None)
}

/// `broken` is derived: a view whose filter names a missing ID returns nothing, never more.
fn refresh_saved_views(tx: &Connection, lib: &str) -> Result<(), FolioError> {
    let views: Vec<(String, String)> = tx
        .prepare_cached("SELECT id, filter_json FROM saved_view WHERE library_id = ?1")?
        .query_map([lib], |r| Ok((r.get(0)?, r.get(1)?)))?
        .collect::<Result<_, _>>()?;
    for (id, json) in views {
        let broken = match serde_json::from_str::<Filters>(&json) {
            Ok(f) => missing_ref(tx, lib, &f)?.is_some(),
            Err(_) => true,
        };
        tx.execute("UPDATE saved_view SET broken = ?2 WHERE id = ?1 AND broken != ?2", (id, broken))?;
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Undo
// ---------------------------------------------------------------------------

type ChangeRow = (String, String, Option<String>, Option<String>, Option<i64>);

/// Documents named in a stored response (`documentIds`, `receipt.documentIds`, `document.id`,
/// `note.documentId`).
fn response_docs(response: &str) -> Result<BTreeSet<String>, FolioError> {
    let v: Value = serde_json::from_str(response)?;
    let mut out: BTreeSet<String> = [&v["documentIds"], &v["receipt"]["documentIds"]]
        .into_iter()
        .filter_map(Value::as_array)
        .flatten()
        .filter_map(Value::as_str)
        .map(str::to_owned)
        .collect();
    out.extend(v["document"]["id"].as_str().map(str::to_owned));
    out.extend(v["note"]["documentId"].as_str().map(str::to_owned));
    Ok(out)
}

/// Reverts every change of `group` newest-first, recording the reversal in `log`. Only groups
/// this module wrote are undoable. Documents purged since are skipped and reported as `*`.
pub(super) fn revert_group(tx: &Connection, log: &mut Log, group: &str) -> Result<(), FolioError> {
    let response: Option<String> = tx
        .query_row(
            "SELECT response_json FROM mutation WHERE library_id = ?1 AND group_id = ?2",
            (&log.lib, group),
            |r| r.get(0),
        )
        .optional()?;
    let Some(response) = response else {
        return Err(FolioError::NotFound(format!("no undo history for {group}")));
    };
    let rows: Vec<ChangeRow> = tx
        .prepare_cached(
            "SELECT entity_kind, entity_id, old_json, new_json, undone_at FROM change
             WHERE library_id = ?1 AND group_id = ?2 AND (old_json IS NOT NULL OR new_json IS NOT NULL)
             ORDER BY seq DESC",
        )?
        .query_map((&log.lib, group), |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)))?
        .collect::<Result<_, _>>()?;
    if rows.iter().any(|r| r.4.is_some()) {
        return Err(FolioError::Invalid(format!("{group} was already undone")));
    }
    let mut touched = response_docs(&response)?;
    touched.extend(rows.iter().filter(|r| r.0 == "document").map(|r| r.1.clone()));
    for d in touched {
        if !exists(tx, &log.lib, "document", &d)? {
            log.skip("document", &d, "*");
        }
    }
    let parse = |s: &Option<String>| -> Result<Option<Fields>, FolioError> {
        Ok(match s.as_deref().map(serde_json::from_str::<Value>).transpose()? {
            Some(Value::Object(m)) => Some(m),
            _ => None,
        })
    };
    for (kind, id, old, new, _) in &rows {
        let (old, new) = (parse(old)?, parse(new)?);
        if kind == "document" {
            revert_doc(tx, log, id, old.unwrap_or_default(), new.unwrap_or_default())?;
        } else {
            revert_entity(tx, log, kind, id, old, new)?;
        }
    }
    tx.execute(
        "UPDATE change SET undone_at = ?3 WHERE library_id = ?1 AND group_id = ?2",
        (&log.lib, group, now_ms()),
    )?;
    Ok(())
}

fn revert_doc(tx: &Connection, log: &mut Log, doc: &str, old: Fields, new: Fields) -> Result<(), FolioError> {
    if !exists(tx, &log.lib, "document", doc)? {
        return Ok(()); // purged; revert_group reports it once as `*`
    }
    let rec = load_one(tx, doc)?;
    let (mut from, mut to) = (Fields::new(), Fields::new());
    for (k, nv) in &new {
        let ov = old.get(k).cloned().unwrap_or(Value::Null);
        let cur = doc_value(&rec, k)?;
        if cur == ov {
            continue; // already holds the prior value
        }
        if &cur != nv || !set_doc_value(tx, &log.lib, doc, k, &ov)? {
            log.skip("document", doc, k);
            continue;
        }
        from.insert(k.clone(), cur);
        to.insert(k.clone(), ov);
    }
    if !to.is_empty() {
        log.record(tx, "document", doc, Some(&from), Some(&to))?;
    }
    Ok(())
}

fn revert_entity(tx: &Connection, log: &mut Log, kind: &str, id: &str, old: Option<Fields>, new: Option<Fields>) -> Result<(), FolioError> {
    let cur = read_entity(tx, &log.lib, kind, id)?;
    match (old, new, cur) {
        (Some(o), Some(n), Some(c)) => {
            let mut patch = Fields::new();
            for (k, nv) in &n {
                let ov = o.get(k).cloned().unwrap_or(Value::Null);
                let cv = c.get(k).cloned().unwrap_or(Value::Null);
                if cv == ov {
                    continue;
                }
                if &cv == nv {
                    patch.insert(k.clone(), ov);
                } else {
                    log.skip(kind, id, k);
                }
            }
            if !update_entity(tx, log, kind, id, &patch)? {
                for k in patch.keys() {
                    log.skip(kind, id, k);
                }
            }
        }
        // Created by the action: remove again unless edited or linked since.
        (None, Some(n), Some(c)) => {
            if c == n && !in_use(tx, kind, id)? {
                remove_entity(tx, log, kind, id)?;
            } else {
                log.skip(kind, id, "*");
            }
        }
        // Deleted by the action: recreate with the same ID unless its name is taken now.
        (Some(o), None, None) => {
            if !create_entity(tx, log, kind, id, &o)? {
                log.skip(kind, id, "*");
            }
        }
        (Some(_), _, None) | (None, None, Some(_)) | (Some(_), None, Some(_)) => log.skip(kind, id, "*"),
        (None, _, None) => {} // already absent, as before the action
    }
    Ok(())
}
