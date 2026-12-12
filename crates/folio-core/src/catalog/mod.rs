//! Catalog (track D): document metadata edits with expected versions, bulk edits, trash
//! and restore, the change log and undo, folders, categories, tags, people, saved views,
//! the sidebar summary and suggestion review. Every edit records `change` rows under one
//! `group_id` (the undo ID), refreshes `search::index_metadata` in the same transaction and
//! emits `DocumentsChanged` / `CatalogChanged` after commit.
//!
//! Undo semantics: a field is reverted only while it still holds the value the action set.
//! Fields changed since are left as they are and reported by `undo_with_report`.

mod log;

use std::collections::{BTreeMap, BTreeSet};

use rusqlite::{Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::contract::{
    BulkUpdateRequest, Category, CategoryInput, ChangeReceipt, DatePrecision, DeleteEntityRequest, DocDate,
    DocumentChange, DocumentIdsRequest, DocumentRecord, FieldKey, Filters, Folder, FolderInput, LibraryStatus, Person,
    PersonInput, ReviewState, ReviewSuggestionRequest, SavedView, SavedViewInput, SidebarSummary, SuggestedField,
    Suggestion, Tag, TagInput, UpdateDocumentRequest, UpdateOutcome,
};
use crate::db::{Library, enum_to_sql, load_documents, name_key, new_id, now_ms};
use crate::error::FolioError;
use log::{
    Fields, Log, change_doc, create_entity, exists, fields, ids, load_one, missing_ref, read_entity, remove_entity,
    run, update_entity,
};

/// A field undo left alone because a later edit changed it. `field` is a document field
/// (`title`, `tag/<id>`, `person/<id>/<role>`, ...), an entity field, or `*` for the whole
/// entity.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Skipped {
    pub entity_kind: String,
    pub entity_id: String,
    pub field: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UndoReport {
    pub receipt: ChangeReceipt,
    pub skipped: Vec<Skipped>,
}

pub fn get_document(lib: &Library, document_id: &str) -> Result<DocumentRecord, FolioError> {
    lib.read(|c| load_documents(c, &[document_id.to_owned()])).map(|mut docs| docs.remove(0))
}

fn request<'a, T: Serialize>(mutation_id: &'a str, req: &T) -> Result<Option<(&'a str, String)>, FolioError> {
    Ok(Some((mutation_id, serde_json::to_string(req)?)))
}

/// Applies all changes or none. A version mismatch returns `Conflict` with current values.
pub fn update_document(lib: &Library, req: UpdateDocumentRequest) -> Result<UpdateOutcome, FolioError> {
    run(lib, request(&req.mutation_id, &req)?, |tx, log| {
        let version = doc_version(tx, &log.lib, &req.document_id)?;
        if version != req.expected_version {
            log.keep = false;
            return Ok(UpdateOutcome::Conflict { current: load_one(tx, &req.document_id)? });
        }
        let targets = targets(tx, &log.lib, &req.changes)?;
        change_doc(tx, log, &req.document_id, &targets)?;
        log.finish(tx)?;
        Ok(UpdateOutcome::Updated { document: load_one(tx, &req.document_id)?, undo_id: log.group.clone() })
    })
}

/// One undoable action across many documents.
pub fn bulk_update(lib: &Library, req: BulkUpdateRequest) -> Result<ChangeReceipt, FolioError> {
    run(lib, request(&req.mutation_id, &req)?, |tx, log| {
        let targets = targets(tx, &log.lib, &req.changes)?;
        for id in req.document_ids.iter().collect::<BTreeSet<_>>() {
            doc_version(tx, &log.lib, id)?;
            change_doc(tx, log, id, &targets)?;
        }
        log.finish(tx)?;
        Ok(log.receipt())
    })
}

/// Excludes documents from every ordinary query and suggestion. Undoable.
pub fn trash_documents(lib: &Library, req: DocumentIdsRequest) -> Result<ChangeReceipt, FolioError> {
    set_trashed(lib, req, true)
}

pub fn restore_documents(lib: &Library, req: DocumentIdsRequest) -> Result<ChangeReceipt, FolioError> {
    set_trashed(lib, req, false)
}

/// Trash only stamps `trashed_at`: star, tags, people and filing stay, so restore is exact.
fn set_trashed(lib: &Library, req: DocumentIdsRequest, trash: bool) -> Result<ChangeReceipt, FolioError> {
    run(lib, request(&req.mutation_id, &req)?, |tx, log| {
        let target = fields([("trashedAt", if trash { json!(now_ms()) } else { Value::Null })]);
        for id in req.document_ids.iter().collect::<BTreeSet<_>>() {
            doc_version(tx, &log.lib, id)?;
            let trashed: bool = tx.query_row("SELECT trashed_at IS NOT NULL FROM document WHERE id = ?1", [id], |r| r.get(0))?;
            if trashed != trash {
                change_doc(tx, log, id, &target)?;
            }
        }
        log.finish(tx)?;
        Ok(log.receipt())
    })
}

/// Reverts the change group `undo_id` and records the reversal as a new group.
pub fn undo(lib: &Library, undo_id: &str) -> Result<ChangeReceipt, FolioError> {
    Ok(undo_with_report(lib, undo_id)?.receipt)
}

/// `undo`, plus the fields it left alone because later edits overwrote them. The receipt's
/// `undo_id` reverts the undo (redo). Retrying returns the first result.
pub fn undo_with_report(lib: &Library, undo_id: &str) -> Result<UndoReport, FolioError> {
    let mutation = format!("undo:{undo_id}");
    run(lib, Some((mutation.as_str(), serde_json::to_string(undo_id)?)), |tx, log| {
        log::revert_group(tx, log, undo_id)?;
        log.finish(tx)?;
        Ok(UndoReport { receipt: log.receipt(), skipped: log.skipped.clone() })
    })
}

/// Folders, people and categories with counts, saved views, Inbox and Trash counts, status.
/// Counts exclude trash; a document counts once per person however many roles it holds.
pub fn sidebar(lib: &Library) -> Result<SidebarSummary, FolioError> {
    let l = lib.id();
    lib.read(|c| {
        let count = |sql: &str| -> Result<u32, FolioError> { Ok(c.query_row(sql, [l], |r| r.get(0))?) };
        let folders = c
            .prepare(
                "SELECT f.id, f.name, f.parent_id,
                        (SELECT count(*) FROM document d WHERE d.folder_id = f.id AND d.trashed_at IS NULL)
                 FROM folder f WHERE f.library_id = ?1 ORDER BY f.name COLLATE NOCASE, f.id",
            )?
            .query_map([l], |r| Ok(Folder { id: r.get(0)?, name: r.get(1)?, parent_id: r.get(2)?, document_count: r.get(3)? }))?
            .collect::<Result<_, _>>()?;
        let categories = c
            .prepare(
                "SELECT k.id, k.name, k.color,
                        (SELECT count(*) FROM document d WHERE d.category_id = k.id AND d.trashed_at IS NULL)
                 FROM category k WHERE k.library_id = ?1 ORDER BY k.name_key, k.id",
            )?
            .query_map([l], |r| Ok(Category { id: r.get(0)?, name: r.get(1)?, color: r.get(2)?, document_count: r.get(3)? }))?
            .collect::<Result<_, _>>()?;
        let tags = c
            .prepare(
                "SELECT t.id, t.name,
                        (SELECT count(*) FROM document_tag dt JOIN document d ON d.id = dt.document_id
                          WHERE dt.tag_id = t.id AND d.trashed_at IS NULL)
                 FROM tag t WHERE t.library_id = ?1 ORDER BY t.name_key, t.id",
            )?
            .query_map([l], |r| Ok(Tag { id: r.get(0)?, name: r.get(1)?, document_count: r.get(2)? }))?
            .collect::<Result<_, _>>()?;
        let mut people: Vec<Person> = c
            .prepare(
                "SELECT p.id, p.name, p.note,
                        (SELECT count(DISTINCT dp.document_id) FROM document_person dp JOIN document d ON d.id = dp.document_id
                          WHERE dp.person_id = p.id AND d.trashed_at IS NULL)
                 FROM person p WHERE p.library_id = ?1 ORDER BY p.name COLLATE NOCASE, p.id",
            )?
            .query_map([l], |r| {
                Ok(Person { id: r.get(0)?, name: r.get(1)?, note: r.get(2)?, aliases: Vec::new(), document_count: r.get(3)? })
            })?
            .collect::<Result<_, _>>()?;
        for p in &mut people {
            p.aliases = ids(c, "SELECT alias FROM alias WHERE person_id = ?1 ORDER BY rowid", &p.id)?;
        }
        let views: Vec<(String, String, String, bool)> = c
            .prepare("SELECT id, name, filter_json, broken FROM saved_view WHERE library_id = ?1 ORDER BY name COLLATE NOCASE, id")?
            .query_map([l], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))?
            .collect::<Result<_, _>>()?;
        let saved_views = views
            .into_iter()
            .map(|(id, name, json, broken)| {
                let filters = serde_json::from_str(&json).ok();
                let broken = broken || filters.is_none();
                SavedView { id, name, filters: filters.unwrap_or_default(), broken }
            })
            .collect();
        // ponytail: same query as store::library_status, duplicated because tracks may not call
        // each other; switch to the shared function once the orchestrator allows it.
        let (pending_jobs, failed_jobs) = c.query_row(
            "SELECT count(*) FILTER (WHERE state IN ('queued', 'running')), count(*) FILTER (WHERE state = 'failed')
             FROM job WHERE library_id = ?1",
            [l],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        Ok(SidebarSummary {
            folders,
            categories,
            tags,
            people,
            saved_views,
            inbox_count: count(
                "SELECT count(*) FROM document WHERE library_id = ?1 AND review_state = 'inbox' AND trashed_at IS NULL",
            )?,
            trash_count: count("SELECT count(*) FROM document WHERE library_id = ?1 AND trashed_at IS NOT NULL")?,
            status: LibraryStatus {
                library_id: l.to_owned(),
                document_count: count("SELECT count(*) FROM document WHERE library_id = ?1 AND trashed_at IS NULL")?,
                pending_jobs,
                failed_jobs,
                low_disk_space: false,
            },
        })
    })
}

// ---------------------------------------------------------------------------
// Catalog entities
// ---------------------------------------------------------------------------

fn required_name(name: &str, what: &str) -> Result<String, FolioError> {
    let name = name.split_whitespace().collect::<Vec<_>>().join(" ");
    if name.is_empty() {
        return Err(FolioError::Invalid(format!("{what} name cannot be empty")));
    }
    Ok(name)
}

fn active_count(c: &Connection, sql: &str, id: &str) -> Result<u32, FolioError> {
    Ok(c.prepare_cached(sql)?.query_row([id], |r| r.get(0))?)
}

/// Creates or renames/moves. Moving under itself or a descendant fails with `Invalid`.
pub fn save_folder(lib: &Library, input: FolderInput) -> Result<Folder, FolioError> {
    let name = required_name(&input.name, "folder")?;
    run(lib, None, |tx, log| {
        if let Some(p) = &input.parent_id
            && !exists(tx, &log.lib, "folder", p)?
        {
            return Err(FolioError::Invalid(format!("unknown folder {p}")));
        }
        let f = fields([("name", json!(name)), ("parentId", json!(input.parent_id))]);
        let (id, ok) = match &input.id {
            None => {
                let id = new_id("f");
                let ok = create_entity(tx, log, "folder", &id, &f)?;
                (id, ok)
            }
            Some(id) => {
                if let Some(p) = &input.parent_id
                    && is_within(tx, p, id)?
                {
                    return Err(FolioError::Invalid("a folder cannot move into itself or its subfolders".into()));
                }
                (id.clone(), update_entity(tx, log, "folder", id, &f)?)
            }
        };
        if !ok {
            return Err(FolioError::Invalid(format!("a folder named {name} already exists there")));
        }
        log.finish(tx)?;
        Ok(Folder {
            document_count: active_count(tx, "SELECT count(*) FROM document WHERE folder_id = ?1 AND trashed_at IS NULL", &id)?,
            id,
            name,
            parent_id: input.parent_id.clone(),
        })
    })
}

/// `candidate` is `ancestor` or one of its descendants.
fn is_within(tx: &Connection, candidate: &str, ancestor: &str) -> Result<bool, FolioError> {
    Ok(tx.query_row(
        "WITH RECURSIVE up(id) AS (
           SELECT ?1 UNION SELECT f.parent_id FROM folder f JOIN up ON f.id = up.id WHERE f.parent_id IS NOT NULL
         ) SELECT EXISTS(SELECT 1 FROM up WHERE id = ?2)",
        (candidate, ancestor),
        |r| r.get(0),
    )?)
}

/// Saves a name-keyed entity (tag or category). Creating a name that exists (ignoring case
/// and spacing) returns the existing one; renaming onto another's name is `Invalid`.
fn save_named(tx: &Connection, log: &mut Log, kind: &str, id: Option<&str>, f: &Fields) -> Result<String, FolioError> {
    let name = f["name"].as_str().unwrap_or_default();
    let sql = format!("SELECT id FROM {kind} WHERE library_id = ?1 AND name_key = ?2");
    let existing: Option<String> = tx.query_row(&sql, (&log.lib, name_key(name)), |r| r.get(0)).optional()?;
    let ok = match (id, &existing) {
        (None, Some(e)) => return Ok(e.clone()),
        (None, None) => {
            let id = new_id(&kind[..1]);
            if !create_entity(tx, log, kind, &id, f)? {
                return Err(FolioError::Invalid(format!("cannot create {kind} {name}")));
            }
            return Ok(id);
        }
        (Some(id), Some(e)) if e != id => false,
        (Some(id), _) => update_entity(tx, log, kind, id, f)?,
    };
    if !ok {
        return Err(FolioError::Invalid(format!("a {kind} named {name} already exists; merge instead")));
    }
    Ok(id.unwrap_or_default().to_owned())
}

pub fn save_category(lib: &Library, input: CategoryInput) -> Result<Category, FolioError> {
    let name = required_name(&input.name, "category")?;
    let color = input.color.as_deref().map(str::trim).filter(|c| !c.is_empty()).map(str::to_owned);
    if let Some(c) = &color
        && !(c.len() == 7 && c.starts_with('#') && c[1..].bytes().all(|b| b.is_ascii_hexdigit()))
    {
        return Err(FolioError::Invalid(format!("color {c} is not #RRGGBB")));
    }
    run(lib, None, |tx, log| {
        let id = save_named(tx, log, "category", input.id.as_deref(), &fields([("name", json!(name)), ("color", json!(color))]))?;
        log.finish(tx)?;
        let (name, color) = tx.query_row("SELECT name, color FROM category WHERE id = ?1", [&id], |r| Ok((r.get(0)?, r.get(1)?)))?;
        let document_count = active_count(tx, "SELECT count(*) FROM document WHERE category_id = ?1 AND trashed_at IS NULL", &id)?;
        Ok(Category { id, name, color, document_count })
    })
}

pub fn save_tag(lib: &Library, input: TagInput) -> Result<Tag, FolioError> {
    let name = required_name(&input.name, "tag")?;
    run(lib, None, |tx, log| {
        let id = save_named(tx, log, "tag", input.id.as_deref(), &fields([("name", json!(name))]))?;
        log.finish(tx)?;
        let name = tx.query_row("SELECT name FROM tag WHERE id = ?1", [&id], |r| r.get(0))?;
        let document_count = active_count(
            tx,
            "SELECT count(*) FROM document_tag dt JOIN document d ON d.id = dt.document_id WHERE dt.tag_id = ?1 AND d.trashed_at IS NULL",
            &id,
        )?;
        Ok(Tag { id, name, document_count })
    })
}

/// People may share a name; aliases and the note tell them apart.
pub fn save_person(lib: &Library, input: PersonInput) -> Result<Person, FolioError> {
    let name = required_name(&input.name, "person")?;
    let note = input.note.as_deref().map(str::trim).filter(|n| !n.is_empty()).map(str::to_owned);
    let mut seen = BTreeSet::new();
    let aliases: Vec<String> = input
        .aliases
        .iter()
        .filter_map(|a| required_name(a, "alias").ok())
        .filter(|a| seen.insert(name_key(a)))
        .collect();
    run(lib, None, |tx, log| {
        let f = fields([("name", json!(name)), ("note", json!(note)), ("aliases", json!(aliases))]);
        let id = match &input.id {
            None => {
                let id = new_id("p");
                create_entity(tx, log, "person", &id, &f)?;
                id
            }
            Some(id) => {
                update_entity(tx, log, "person", id, &f)?;
                id.clone()
            }
        };
        log.finish(tx)?;
        let document_count = active_count(
            tx,
            "SELECT count(DISTINCT dp.document_id) FROM document_person dp JOIN document d ON d.id = dp.document_id
             WHERE dp.person_id = ?1 AND d.trashed_at IS NULL",
            &id,
        )?;
        Ok(Person { id, name, note, aliases, document_count })
    })
}

/// A view stores filters over stable IDs; every ID must exist when saved.
pub fn save_saved_view(lib: &Library, input: SavedViewInput) -> Result<SavedView, FolioError> {
    let name = required_name(&input.name, "saved view")?;
    for d in [&input.filters.date_from, &input.filters.date_to].into_iter().flatten() {
        if ymd(d).is_none() {
            return Err(FolioError::Invalid(format!("invalid date {d}")));
        }
    }
    run(lib, None, |tx, log| {
        if let Some(id) = missing_ref(tx, &log.lib, &input.filters)? {
            return Err(FolioError::Invalid(format!("unknown ID {id} in filter")));
        }
        let f = fields([("name", json!(name)), ("filters", serde_json::to_value(&input.filters)?)]);
        let id = match &input.id {
            None => {
                let id = new_id("v");
                create_entity(tx, log, "savedView", &id, &f)?;
                id
            }
            Some(id) => {
                update_entity(tx, log, "savedView", id, &f)?;
                id.clone()
            }
        };
        log.finish(tx)?;
        Ok(SavedView { id, name, filters: input.filters.clone(), broken: false })
    })
}

/// Delete or merge (`replace_with`) any catalog entity; `dry_run` previews the count.
/// Documents are never deleted: a removed folder's documents and subfolders move to its
/// parent (or the replacement), links move to the replacement and duplicates collapse.
pub fn delete_entity(lib: &Library, req: DeleteEntityRequest) -> Result<ChangeReceipt, FolioError> {
    if req.dry_run {
        // The real operation inside a rolled-back savepoint: the preview cannot drift from it.
        return lib.write(|tx| {
            tx.execute_batch("SAVEPOINT dry_run")?;
            let mut log = Log::new(lib.id(), None);
            let out = delete_inner(tx, &mut log, &req).map(|()| ChangeReceipt { undo_id: None, ..log.receipt() });
            tx.execute_batch("ROLLBACK TO dry_run; RELEASE dry_run")?;
            out
        });
    }
    run(lib, request(&req.mutation_id, &req)?, |tx, log| {
        delete_inner(tx, log, &req)?;
        log.finish(tx)?;
        Ok(log.receipt())
    })
}

fn delete_inner(tx: &Connection, log: &mut Log, req: &DeleteEntityRequest) -> Result<(), FolioError> {
    let kind = enum_to_sql(&req.kind)?;
    let (kind, id, to) = (kind.as_str(), req.id.as_str(), req.replace_with.as_deref());
    let table = log::table(kind)?;
    if !exists(tx, &log.lib, table, id)? {
        return Err(FolioError::NotFound(format!("{kind} {id}")));
    }
    if let Some(r) = to {
        if kind == "savedView" {
            return Err(FolioError::Invalid("saved views cannot be merged".into()));
        }
        if r == id || !exists(tx, &log.lib, table, r)? {
            return Err(FolioError::Invalid(format!("cannot merge {kind} {id} into {r}")));
        }
    }
    match kind {
        "folder" => {
            if let Some(r) = to
                && is_within(tx, r, id)?
            {
                return Err(FolioError::Invalid("cannot merge a folder into its own subfolder".into()));
            }
            let parent: Option<String> = tx.query_row("SELECT parent_id FROM folder WHERE id = ?1", [id], |r| r.get(0))?;
            let target = to.map(str::to_owned).or(parent);
            let patch = fields([("folderId", json!(target))]);
            for d in ids(tx, "SELECT id FROM document WHERE folder_id = ?1", id)? {
                change_doc(tx, log, &d, &patch)?;
            }
            let patch = fields([("parentId", json!(target))]);
            for c in ids(tx, "SELECT id FROM folder WHERE parent_id = ?1", id)? {
                if !update_entity(tx, log, "folder", &c, &patch)? {
                    return Err(FolioError::Invalid("a subfolder's name is already taken in the destination".into()));
                }
            }
            // ponytail: import batches aimed at this folder follow its documents, outside undo.
            tx.execute("UPDATE import_batch SET target_folder_id = ?2 WHERE target_folder_id = ?1", (id, &target))?;
        }
        "category" => {
            let patch = fields([("categoryId", json!(to))]);
            for d in ids(tx, "SELECT id FROM document WHERE category_id = ?1", id)? {
                change_doc(tx, log, &d, &patch)?;
            }
        }
        "tag" => {
            for d in ids(tx, "SELECT document_id FROM document_tag WHERE tag_id = ?1", id)? {
                let mut patch = Fields::new();
                patch.insert(format!("tag/{id}"), json!(false));
                if let Some(r) = to {
                    patch.insert(format!("tag/{r}"), json!(true));
                }
                change_doc(tx, log, &d, &patch)?;
            }
        }
        "person" => {
            let links: Vec<(String, String)> = tx
                .prepare("SELECT document_id, role FROM document_person WHERE person_id = ?1")?
                .query_map([id], |r| Ok((r.get(0)?, r.get(1)?)))?
                .collect::<Result<_, _>>()?;
            let mut per_doc: BTreeMap<String, Fields> = BTreeMap::new();
            for (d, role) in links {
                let patch = per_doc.entry(d).or_default();
                patch.insert(format!("person/{id}/{role}"), json!(false));
                if let Some(r) = to {
                    patch.insert(format!("person/{r}/{role}"), json!(true));
                }
            }
            for (d, patch) in per_doc {
                change_doc(tx, log, &d, &patch)?;
            }
            if let Some(r) = to {
                // The merged name and aliases stay findable as aliases of the replacement.
                let from = read_entity(tx, &log.lib, "person", id)?.unwrap_or_default();
                let into = read_entity(tx, &log.lib, "person", r)?.unwrap_or_default();
                let strs = |f: &Fields, k: &str| -> Vec<String> {
                    match f.get(k) {
                        Some(Value::String(s)) => vec![s.clone()],
                        Some(Value::Array(a)) => a.iter().filter_map(Value::as_str).map(str::to_owned).collect(),
                        _ => Vec::new(),
                    }
                };
                let mut aliases = strs(&into, "aliases");
                let mut seen: BTreeSet<String> = strs(&into, "name").iter().chain(&aliases).map(|a| name_key(a)).collect();
                for a in strs(&from, "name").into_iter().chain(strs(&from, "aliases")) {
                    if seen.insert(name_key(&a)) {
                        aliases.push(a);
                    }
                }
                update_entity(tx, log, "person", r, &fields([("aliases", json!(aliases))]))?;
            }
        }
        _ => {}
    }
    if let Some(r) = to {
        retarget_saved_views(tx, log, kind, id, r)?;
    }
    remove_entity(tx, log, kind, id)
}

/// A merge keeps views working: references to the merged entity point at the replacement.
fn retarget_saved_views(tx: &Connection, log: &mut Log, kind: &str, from: &str, to: &str) -> Result<(), FolioError> {
    let list: fn(&mut Filters) -> &mut Vec<String> = match kind {
        "folder" => |f| &mut f.folder_ids,
        "category" => |f| &mut f.category_ids,
        "tag" => |f| &mut f.tag_ids,
        _ => |f| &mut f.person_ids,
    };
    let views: Vec<(String, String)> = tx
        .prepare("SELECT id, filter_json FROM saved_view WHERE library_id = ?1")?
        .query_map([&log.lib], |r| Ok((r.get(0)?, r.get(1)?)))?
        .collect::<Result<_, _>>()?;
    for (view, json) in views {
        let Ok(mut f) = serde_json::from_str::<Filters>(&json) else { continue };
        let ids = list(&mut f);
        if !ids.iter().any(|i| i == from) {
            continue;
        }
        let mut seen = BTreeSet::new();
        *ids = ids.iter().map(|i| if i == from { to.to_owned() } else { i.clone() }).filter(|i| seen.insert(i.clone())).collect();
        update_entity(tx, log, "savedView", &view, &fields([("filters", serde_json::to_value(&f)?)]))?;
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Suggestions
// ---------------------------------------------------------------------------

/// The pending proposal for a document, if any. Trashed documents have none.
pub fn get_suggestion(lib: &Library, document_id: &str) -> Result<Option<Suggestion>, FolioError> {
    lib.read(|c| {
        let row: Option<(String, u32, String, String)> = c
            .query_row(
                "SELECT s.id, s.source_version, s.evidence_json, s.fields_json
                 FROM suggestion s JOIN document d ON d.id = s.document_id
                 WHERE s.document_id = ?1 AND s.library_id = ?2 AND s.state = 'pending' AND d.trashed_at IS NULL
                 ORDER BY s.created_at DESC, s.id LIMIT 1",
                (document_id, lib.id()),
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .optional()?;
        let Some((id, document_version, evidence, fields)) = row else { return Ok(None) };
        let mut fields: Vec<SuggestedField> = serde_json::from_str(&fields)?;
        for f in &mut fields {
            f.preselected &= f.key != FieldKey::People; // people are never preselected
        }
        Ok(Some(Suggestion {
            id,
            document_id: document_id.to_owned(),
            document_version,
            evidence: serde_json::from_str(&evidence)?,
            fields,
        }))
    })
}

fn field_key(c: &DocumentChange) -> Option<FieldKey> {
    Some(match c {
        DocumentChange::SetTitle { .. } => FieldKey::Title,
        DocumentChange::SetDate { .. } => FieldKey::Date,
        DocumentChange::SetFolder { .. } => FieldKey::Folder,
        DocumentChange::SetCategory { .. } => FieldKey::Category,
        DocumentChange::AddTags { .. } | DocumentChange::RemoveTags { .. } => FieldKey::Tags,
        DocumentChange::AddPeople { .. } | DocumentChange::RemovePeople { .. } => FieldKey::People,
        DocumentChange::SetStarred { .. } | DocumentChange::SetReviewState { .. } => return None,
    })
}

/// Applies accepted fields and edits in one transaction against the expected version.
/// People are linked only when `People` is among the accepted keys. The decision is stored
/// on the suggestion; a skipped one never comes back. The whole review is one undo.
pub fn review_suggestion(lib: &Library, req: ReviewSuggestionRequest) -> Result<UpdateOutcome, FolioError> {
    run(lib, request(&req.mutation_id, &req)?, |tx, log| {
        let id = &req.suggestion_id;
        let (doc, state, fields_json): (String, String, String) = tx
            .query_row(
                "SELECT document_id, state, fields_json FROM suggestion WHERE id = ?1 AND library_id = ?2",
                (id, &log.lib),
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()?
            .ok_or_else(|| FolioError::NotFound(format!("suggestion {id}")))?;
        if state != "pending" {
            return Err(FolioError::Invalid(format!("suggestion {id} is already {state}")));
        }
        let proposed: Vec<SuggestedField> = serde_json::from_str(&fields_json)?;
        if let Some(f) = proposed.iter().find(|f| field_key(&f.change).as_ref() != Some(&f.key)) {
            return Err(FolioError::Invalid(format!("suggestion {id}: field {:?} does not match its change", f.key)));
        }
        if let Some(k) = req.accepted_keys.iter().find(|k| !proposed.iter().any(|f| &f.key == *k)) {
            return Err(FolioError::Invalid(format!("{k:?} was not proposed")));
        }
        let people_accepted = req.accepted_keys.contains(&FieldKey::People);
        if !people_accepted && req.edits.iter().any(|e| matches!(e, DocumentChange::AddPeople { .. })) {
            return Err(FolioError::Invalid("linking a person requires accepting the People field".into()));
        }
        let trashed: bool = tx.query_row("SELECT trashed_at IS NOT NULL FROM document WHERE id = ?1", [&doc], |r| r.get(0))?;
        if trashed {
            return Err(FolioError::Invalid("the document is in the trash".into()));
        }

        let new_state = match (req.accepted_keys.is_empty() && req.edits.is_empty(), req.mark_reviewed) {
            (false, _) => "applied",
            (true, true) => "dismissed",
            (true, false) => "skipped",
        };
        if new_state != "skipped" && doc_version(tx, &log.lib, &doc)? != req.expected_version {
            log.keep = false;
            return Ok(UpdateOutcome::Conflict { current: load_one(tx, &doc)? });
        }
        let mut changes: Vec<DocumentChange> =
            proposed.into_iter().filter(|f| req.accepted_keys.contains(&f.key)).map(|f| f.change).collect();
        changes.extend(req.edits.iter().cloned());
        if req.mark_reviewed {
            changes.push(DocumentChange::SetReviewState { review_state: ReviewState::Reviewed });
        }
        let old = change_doc(tx, log, &doc, &targets(tx, &log.lib, &changes)?)?;
        update_entity(tx, log, "suggestion", id, &fields([("state", json!(new_state))]))?;
        let decision = json!({ "acceptedKeys": req.accepted_keys, "edits": req.edits, "markReviewed": req.mark_reviewed });
        tx.execute(
            "UPDATE suggestion SET decision_json = ?2, old_values_json = ?3, decided_at = ?4 WHERE id = ?1",
            (id, decision.to_string(), old.map(|o| Value::Object(o).to_string()), now_ms()),
        )?;
        log.finish(tx)?;
        Ok(UpdateOutcome::Updated { document: load_one(tx, &doc)?, undo_id: log.group.clone() })
    })
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

fn doc_version(tx: &Connection, lib: &str, id: &str) -> Result<u32, FolioError> {
    tx.query_row("SELECT version FROM document WHERE id = ?1 AND library_id = ?2", (id, lib), |r| r.get(0))
        .optional()?
        .ok_or_else(|| FolioError::NotFound(format!("document {id}")))
}

/// Validated document field targets for `changes`; later changes to the same field win.
fn targets(tx: &Connection, lib: &str, changes: &[DocumentChange]) -> Result<Fields, FolioError> {
    let need = |table: &str, id: &str| -> Result<(), FolioError> {
        if exists(tx, lib, table, id)? { Ok(()) } else { Err(FolioError::Invalid(format!("unknown {table} {id}"))) }
    };
    let mut t = Fields::new();
    for c in changes {
        match c {
            DocumentChange::SetTitle { title } => {
                let title = title.trim();
                if title.is_empty() {
                    return Err(FolioError::Invalid("title cannot be empty".into()));
                }
                t.insert("title".into(), json!(title));
            }
            DocumentChange::SetFolder { folder_id } => {
                if let Some(id) = folder_id {
                    need("folder", id)?;
                }
                t.insert("folderId".into(), json!(folder_id));
            }
            DocumentChange::SetCategory { category_id } => {
                if let Some(id) = category_id {
                    need("category", id)?;
                }
                t.insert("categoryId".into(), json!(category_id));
            }
            DocumentChange::SetDate { date } => {
                if let Some(d) = date {
                    validate_date(d)?;
                }
                t.insert("date".into(), serde_json::to_value(date)?);
            }
            DocumentChange::SetStarred { starred } => {
                t.insert("starred".into(), json!(starred));
            }
            DocumentChange::SetReviewState { review_state } => {
                t.insert("reviewState".into(), json!(enum_to_sql(review_state)?));
            }
            DocumentChange::AddTags { tag_ids } | DocumentChange::RemoveTags { tag_ids } => {
                let add = matches!(c, DocumentChange::AddTags { .. });
                for id in tag_ids {
                    if add {
                        need("tag", id)?;
                    }
                    t.insert(format!("tag/{id}"), json!(add));
                }
            }
            DocumentChange::AddPeople { people } | DocumentChange::RemovePeople { people } => {
                let add = matches!(c, DocumentChange::AddPeople { .. });
                for p in people {
                    if add || p.person_id.contains('/') {
                        need("person", &p.person_id)?;
                    }
                    let role = p.role.as_deref().unwrap_or("").trim();
                    t.insert(format!("person/{}/{role}", p.person_id), json!(add));
                }
            }
        }
    }
    Ok(t)
}

/// `(year, month, day)` of a real calendar date in `YYYY-MM-DD` form.
fn ymd(v: &str) -> Option<(u32, u32, u32)> {
    let b = v.as_bytes();
    if b.len() != 10 || b[4] != b'-' || b[7] != b'-' {
        return None;
    }
    let num = |r: std::ops::Range<usize>| v.get(r).filter(|s| s.bytes().all(|c| c.is_ascii_digit()))?.parse::<u32>().ok();
    let (y, m, d) = (num(0..4)?, num(5..7)?, num(8..10)?);
    let leap = y % 4 == 0 && (y % 100 != 0 || y % 400 == 0);
    let days = match m {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 if leap => 29,
        2 => 28,
        _ => return None,
    };
    (1..=days).contains(&d).then_some((y, m, d))
}

/// Parts beyond the precision must be `01`.
fn validate_date(d: &DocDate) -> Result<(), FolioError> {
    let ok = ymd(&d.value).is_some_and(|(_, m, day)| match d.precision {
        DatePrecision::Year => m == 1 && day == 1,
        DatePrecision::Month => day == 1,
        DatePrecision::Day => true,
    });
    if ok { Ok(()) } else { Err(FolioError::Invalid(format!("invalid date {} for its precision", d.value))) }
}
