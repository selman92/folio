//! Track D exit tests: filing, undo, catalog edits, trash and suggestion review.

use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use folio_core::catalog::{self, undo};
use folio_core::contract::*;
use folio_core::db::{Library, new_id, now_ms};
use folio_core::error::FolioError;
use rusqlite::params;

struct TempLibrary {
    lib: Option<Library>,
    dir: PathBuf,
}

impl TempLibrary {
    fn new() -> Self {
        let dir = std::env::temp_dir().join(new_id("folio-catalog-test"));
        Self { lib: Some(Library::open(&dir).unwrap()), dir }
    }
    fn lib(&self) -> &Library {
        self.lib.as_ref().unwrap()
    }
}

impl Drop for TempLibrary {
    fn drop(&mut self) {
        self.lib.take();
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

/// An imported document in the Inbox (what track A leaves behind).
fn seed_doc(lib: &Library, title: &str) -> String {
    let l = lib.id().to_owned();
    lib.write(|c| {
        let (blob, doc, rev) = (new_id("b"), new_id("d"), new_id("r"));
        let sha = blob[2..].repeat(2);
        c.execute(
            "INSERT INTO blob (id, library_id, sha256, size, media_type, created_at) VALUES (?1, ?2, ?3, 10, 'application/pdf', 0)",
            params![blob, l, sha],
        )?;
        c.execute(
            "INSERT INTO document (id, library_id, title, added_at, current_revision_id) VALUES (?1, ?2, ?3, ?4, ?5)",
            params![doc, l, title, now_ms(), rev],
        )?;
        c.execute(
            "INSERT INTO revision (id, library_id, document_id, blob_id, original_filename, capture_source, created_at)
             VALUES (?1, ?2, ?3, ?4, 'scan.pdf', 'import', 0)",
            params![rev, l, doc, blob],
        )?;
        folio_core::search::index_metadata(c, std::slice::from_ref(&doc))?;
        Ok(doc)
    })
    .unwrap()
}

fn folder(lib: &Library, name: &str, parent: Option<&str>) -> String {
    catalog::save_folder(lib, FolderInput { id: None, name: name.into(), parent_id: parent.map(Into::into) }).unwrap().id
}
fn tag(lib: &Library, name: &str) -> String {
    catalog::save_tag(lib, TagInput { id: None, name: name.into() }).unwrap().id
}
fn category(lib: &Library, name: &str) -> String {
    catalog::save_category(lib, CategoryInput { id: None, name: name.into(), color: None }).unwrap().id
}
fn person(lib: &Library, name: &str, note: Option<&str>) -> String {
    catalog::save_person(lib, PersonInput { id: None, name: name.into(), note: note.map(Into::into), aliases: vec![] })
        .unwrap()
        .id
}
fn link(id: &str, role: Option<&str>) -> PersonLink {
    PersonLink { person_id: id.into(), role: role.map(Into::into) }
}

fn doc(lib: &Library, id: &str) -> DocumentRecord {
    catalog::get_document(lib, id).unwrap()
}

/// The record without its version, for before/after comparisons.
fn state(lib: &Library, id: &str) -> DocumentRecord {
    let mut d = doc(lib, id);
    d.version = 0;
    d.tag_ids.sort();
    d.people.sort_by(|a, b| (&a.person_id, &a.role).cmp(&(&b.person_id, &b.role)));
    d
}

fn update(lib: &Library, id: &str, changes: Vec<DocumentChange>) -> UpdateOutcome {
    let expected_version = doc(lib, id).version;
    catalog::update_document(
        lib,
        UpdateDocumentRequest { document_id: id.into(), expected_version, changes, mutation_id: new_id("m") },
    )
    .unwrap()
}

fn undo_id(o: &UpdateOutcome) -> String {
    match o {
        UpdateOutcome::Updated { undo_id, .. } => undo_id.clone(),
        UpdateOutcome::Conflict { .. } => panic!("unexpected conflict"),
    }
}

fn delete(lib: &Library, kind: CatalogKind, id: &str, replace_with: Option<&str>, dry_run: bool) -> ChangeReceipt {
    catalog::delete_entity(
        lib,
        DeleteEntityRequest { kind, id: id.into(), replace_with: replace_with.map(Into::into), dry_run, mutation_id: new_id("m") },
    )
    .unwrap()
}

fn people_counts(lib: &Library) -> Vec<(String, u32)> {
    catalog::sidebar(lib).unwrap().people.into_iter().map(|p| (p.id, p.document_count)).collect()
}

fn count_of<T>(items: &[T], id: &str, f: impl Fn(&T) -> (&str, u32)) -> u32 {
    items.iter().map(f).find(|(i, _)| *i == id).map(|(_, n)| n).unwrap()
}

/// Documents the real search returns in the Library scope (trashed ones stay indexed for the
/// Trash scope, so the raw index is not the thing to assert on).
fn fts_hits(lib: &Library, query: &str) -> Vec<String> {
    let req = SearchRequest {
        request_id: "t".into(),
        text: query.into(),
        scope: Scope::Library,
        filters: Filters::default(),
        sort: SortOrder::Relevance,
        cursor: None,
        limit: 50,
    };
    folio_core::search::search(lib, req).unwrap().hits.into_iter().map(|h| h.document.id).collect()
}

// 1 -----------------------------------------------------------------------------------

#[test]
fn shared_lease_is_one_record_under_two_people() {
    let t = TempLibrary::new();
    let lib = t.lib();
    let home = folder(lib, "Home", None);
    let apartment = folder(lib, "Apartment", Some(&home));
    let contract = category(lib, "Contract");
    let (rent, signed) = (tag(lib, "Rent"), tag(lib, "Signed"));
    let (selman, ada) = (person(lib, "Selman", None), person(lib, "Ada", None));
    let lease = seed_doc(lib, "Apartment lease");

    update(
        lib,
        &lease,
        vec![
            DocumentChange::SetFolder { folder_id: Some(apartment.clone()) },
            DocumentChange::SetCategory { category_id: Some(contract.clone()) },
            DocumentChange::AddTags { tag_ids: vec![rent.clone(), signed.clone()] },
            DocumentChange::AddPeople { people: vec![link(&selman, Some("Tenant")), link(&ada, Some("Tenant"))] },
        ],
    );
    // A second role for Ada still counts the lease once under her.
    update(lib, &lease, vec![DocumentChange::AddPeople { people: vec![link(&ada, Some("Guarantor"))] }]);

    let s = catalog::sidebar(lib).unwrap();
    assert_eq!(s.status.document_count, 1);
    assert_eq!(count_of(&s.people, &selman, |p| (&p.id, p.document_count)), 1);
    assert_eq!(count_of(&s.people, &ada, |p| (&p.id, p.document_count)), 1);
    assert_eq!(count_of(&s.folders, &apartment, |f| (&f.id, f.document_count)), 1);
    assert_eq!(count_of(&s.folders, &home, |f| (&f.id, f.document_count)), 1, "a folder counts its subfolders");
    assert_eq!(s.folders.iter().find(|f| f.id == apartment).unwrap().parent_id.as_deref(), Some(home.as_str()));
    assert_eq!(count_of(&s.categories, &contract, |c| (&c.id, c.document_count)), 1);
    assert_eq!(count_of(&s.tags, &rent, |c| (&c.id, c.document_count)), 1);
    assert_eq!(count_of(&s.tags, &signed, |c| (&c.id, c.document_count)), 1);
    assert_eq!(s.inbox_count, 1);
    assert_eq!(s.trash_count, 0);
    assert_eq!(doc(lib, &lease).people.len(), 3);
    // People come back in the order they were added, whatever their link keys sort to.
    let other = seed_doc(lib, "Other");
    let mut ids = [selman.clone(), ada.clone()];
    ids.sort();
    ids.reverse();
    let added = update(lib, &other, vec![DocumentChange::AddPeople { people: ids.iter().map(|p| link(p, Some("Tenant"))).collect() }]);
    let order: Vec<String> = doc(lib, &other).people.into_iter().map(|p| p.person_id).collect();
    assert_eq!(order, ids);
    undo(lib, &undo_id(&added)).unwrap();
    assert!(doc(lib, &other).people.is_empty(), "undo unlinks both");
    // The metadata index sees folder, category, tags and people.
    assert_eq!(fts_hits(lib, "apartment contract rent signed selman ada"), vec![lease]);
}

// 2 -----------------------------------------------------------------------------------

#[test]
fn every_change_applies_and_undoes() {
    let t = TempLibrary::new();
    let lib = t.lib();
    let (f, c) = (folder(lib, "Taxes", None), category(lib, "Invoice"));
    let (t1, t2) = (tag(lib, "Paid"), tag(lib, "Q4"));
    let (p1, p2) = (person(lib, "Selman", None), person(lib, "Ada", None));
    let d = seed_doc(lib, "scan");
    update(
        lib,
        &d,
        vec![DocumentChange::AddTags { tag_ids: vec![t1.clone()] }, DocumentChange::AddPeople { people: vec![link(&p1, None)] }],
    );

    let date = DocDate { value: "2026-12-01".into(), precision: DatePrecision::Month, source: DateSource::User };
    let variants = vec![
        DocumentChange::SetTitle { title: "Northline invoice".into() },
        DocumentChange::SetFolder { folder_id: Some(f.clone()) },
        DocumentChange::SetCategory { category_id: Some(c.clone()) },
        DocumentChange::SetDate { date: Some(date) },
        DocumentChange::SetStarred { starred: true },
        DocumentChange::SetReviewState { review_state: ReviewState::Reviewed },
        DocumentChange::AddTags { tag_ids: vec![t2.clone()] },
        DocumentChange::RemoveTags { tag_ids: vec![t1.clone()] },
        DocumentChange::AddPeople { people: vec![link(&p2, Some("Owner"))] },
        DocumentChange::RemovePeople { people: vec![link(&p1, None)] },
    ];
    for change in variants {
        let before = state(lib, &d);
        let v = doc(lib, &d).version;
        let out = update(lib, &d, vec![change.clone()]);
        assert_ne!(state(lib, &d), before, "{change:?} changed nothing");
        assert_eq!(doc(lib, &d).version, v + 1);
        let receipt = undo(lib, &undo_id(&out)).unwrap();
        assert_eq!(receipt.receipt.document_ids, vec![d.clone()]);
        assert_eq!(state(lib, &d), before, "{change:?} did not undo");
        assert_eq!(doc(lib, &d).version, v + 2, "undo is a change too");
    }

    // Search index follows the title and its undo.
    let out = update(lib, &d, vec![DocumentChange::SetTitle { title: "Northline".into() }]);
    assert_eq!(fts_hits(lib, "northline"), vec![d.clone()]);
    undo(lib, &undo_id(&out)).unwrap();
    assert!(fts_hits(lib, "northline").is_empty());

    // Stale version: conflict, nothing applied.
    let before = doc(lib, &d);
    let stale = catalog::update_document(
        lib,
        UpdateDocumentRequest {
            document_id: d.clone(),
            expected_version: before.version - 1,
            changes: vec![DocumentChange::SetTitle { title: "Lost".into() }, DocumentChange::SetStarred { starred: true }],
            mutation_id: new_id("m"),
        },
    )
    .unwrap();
    assert_eq!(stale, UpdateOutcome::Conflict { current: before.clone() });
    assert_eq!(doc(lib, &d), before);

    // Validation: unknown IDs, empty titles and impossible dates apply nothing.
    for bad in [
        DocumentChange::AddTags { tag_ids: vec!["t_missing".into()] },
        DocumentChange::SetFolder { folder_id: Some("f_missing".into()) },
        DocumentChange::AddPeople { people: vec![link("p_missing", None)] },
        DocumentChange::SetTitle { title: "  ".into() },
        DocumentChange::SetDate {
            date: Some(DocDate { value: "2026-02-30".into(), precision: DatePrecision::Day, source: DateSource::User }),
        },
    ] {
        let err = catalog::update_document(
            lib,
            UpdateDocumentRequest {
                document_id: d.clone(),
                expected_version: before.version,
                changes: vec![DocumentChange::SetStarred { starred: true }, bad],
                mutation_id: new_id("m"),
            },
        )
        .unwrap_err();
        assert_eq!(err.class(), "invalid");
        assert_eq!(doc(lib, &d), before);
    }

    // Replaying a mutation ID applies once and returns the same outcome.
    let req = UpdateDocumentRequest {
        document_id: d.clone(),
        expected_version: before.version,
        changes: vec![DocumentChange::SetStarred { starred: true }],
        mutation_id: new_id("m"),
    };
    let first = catalog::update_document(lib, req.clone()).unwrap();
    let second = catalog::update_document(lib, req.clone()).unwrap();
    assert_eq!(first, second);
    assert_eq!(doc(lib, &d).version, before.version + 1);
    let mut other = req.clone();
    other.changes = vec![DocumentChange::SetStarred { starred: false }];
    assert_eq!(catalog::update_document(lib, other).unwrap_err().class(), "invalid");
}

#[test]
fn bulk_edit_is_one_undo_with_accurate_count() {
    let t = TempLibrary::new();
    let lib = t.lib();
    let paid = tag(lib, "Paid");
    let docs: Vec<String> = (0..3).map(|i| seed_doc(lib, &format!("receipt {i}"))).collect();
    update(lib, &docs[0], vec![DocumentChange::AddTags { tag_ids: vec![paid.clone()] }]);
    let before: Vec<_> = docs.iter().map(|d| state(lib, d)).collect();

    let req = BulkUpdateRequest {
        document_ids: docs.clone(),
        changes: vec![DocumentChange::AddTags { tag_ids: vec![paid.clone()] }],
        mutation_id: new_id("m"),
    };
    let r = catalog::bulk_update(lib, req.clone()).unwrap();
    assert_eq!(r.affected, 2, "the already-tagged document does not count");
    assert_eq!(catalog::bulk_update(lib, req).unwrap(), r, "replay returns the same receipt");
    assert!(docs.iter().all(|d| doc(lib, d).tag_ids == vec![paid.clone()]));

    let r2 = catalog::bulk_update(
        lib,
        BulkUpdateRequest {
            document_ids: docs.clone(),
            changes: vec![DocumentChange::SetStarred { starred: true }],
            mutation_id: new_id("m"),
        },
    )
    .unwrap();
    assert_eq!(r2.affected, 3);

    undo(lib, r2.undo_id.as_ref().unwrap()).unwrap();
    let back = undo(lib, r.undo_id.as_ref().unwrap()).unwrap();
    assert_eq!(back.receipt.affected, 2);
    assert_eq!(docs.iter().map(|d| state(lib, d)).collect::<Vec<_>>(), before);

    let err = catalog::bulk_update(
        lib,
        BulkUpdateRequest { document_ids: vec![docs[0].clone(), "d_missing".into()], changes: vec![DocumentChange::SetStarred { starred: true }], mutation_id: new_id("m") },
    )
    .unwrap_err();
    assert_eq!(err.class(), "notFound");
    assert_eq!(docs.iter().map(|d| state(lib, d)).collect::<Vec<_>>(), before);
}

#[test]
fn undo_never_clobbers_newer_values() {
    let t = TempLibrary::new();
    let lib = t.lib();
    let rent = tag(lib, "Rent");
    let d = seed_doc(lib, "A");
    let g1 = undo_id(&update(
        lib,
        &d,
        vec![
            DocumentChange::SetTitle { title: "B".into() },
            DocumentChange::SetStarred { starred: true },
            DocumentChange::AddTags { tag_ids: vec![rent.clone()] },
        ],
    ));
    update(lib, &d, vec![DocumentChange::SetTitle { title: "C".into() }]);

    let report = undo(lib, &g1).unwrap();
    let rec = doc(lib, &d);
    assert_eq!(rec.title, "C", "a later edit wins over undo");
    assert!(!rec.starred);
    assert!(rec.tag_ids.is_empty());
    assert_eq!(
        report.skipped,
        vec![Skipped { entity_kind: "document".into(), entity_id: d.clone(), field: "title".into() }]
    );

    // Retrying the same undo returns the first result and changes nothing.
    let v = rec.version;
    assert_eq!(undo(lib, &g1).unwrap(), report);
    assert_eq!(doc(lib, &d).version, v);

    // Undoing the undo is redo.
    undo(lib, report.receipt.undo_id.as_ref().unwrap()).unwrap();
    let rec = doc(lib, &d);
    assert!(rec.starred);
    assert_eq!(rec.tag_ids, vec![rent]);
    assert_eq!(rec.title, "C");

    assert_eq!(undo(lib, "u_unknown").unwrap_err().class(), "notFound");
}

/// Track A's conventions: imports log `{"op":"import"}` rows under the batch ID; purge deletes
/// a document's change rows and leaves a payload-less tombstone.
#[test]
fn foreign_change_rows_and_purged_documents_are_tolerated() {
    let t = TempLibrary::new();
    let lib = t.lib();
    let (a, b) = (seed_doc(lib, "a"), seed_doc(lib, "b"));
    let l = lib.id().to_owned();
    lib.write(|c| {
        Ok(c.execute(
            "INSERT INTO change (library_id, group_id, mutation_id, entity_kind, entity_id, new_json, created_at)
             VALUES (?1, 'batch_1', 'idem_1', 'document', ?2, '{\"op\":\"import\"}', 0)",
            params![l, a],
        )?)
    })
    .unwrap();
    assert_eq!(undo(lib, "batch_1").unwrap_err().class(), "notFound", "imports are not undoable actions");

    let r = catalog::bulk_update(
        lib,
        BulkUpdateRequest { document_ids: vec![a.clone(), b.clone()], changes: vec![DocumentChange::SetStarred { starred: true }], mutation_id: new_id("m") },
    )
    .unwrap();
    // Purge `a` the way track A does.
    lib.write(|c| {
        c.execute("DELETE FROM change WHERE entity_id = ?1", [&a])?;
        c.execute("DELETE FROM document WHERE id = ?1", [&a])?;
        c.execute(
            "INSERT INTO change (library_id, group_id, mutation_id, entity_kind, entity_id, created_at)
             VALUES (?1, 'purge_1', 'purge_1', 'document', ?2, 0)",
            params![l, a],
        )?;
        Ok(())
    })
    .unwrap();
    let report = undo(lib, r.undo_id.as_ref().unwrap()).unwrap();
    assert_eq!(report.receipt.document_ids, vec![b.clone()]);
    assert_eq!(report.skipped, vec![Skipped { entity_kind: "document".into(), entity_id: a, field: "*".into() }]);
    assert!(!doc(lib, &b).starred);
    assert_eq!(undo(lib, "purge_1").unwrap_err().class(), "notFound");
}

#[test]
fn history_retention_is_bounded() {
    let t = TempLibrary::new();
    let lib = t.lib();
    let d = seed_doc(lib, "A");
    let old = undo_id(&update(lib, &d, vec![DocumentChange::SetStarred { starred: true }]));
    // Pretend 300k changes happened since.
    lib.write(|c| {
        Ok(c.execute(
            "INSERT INTO change (seq, library_id, group_id, mutation_id, entity_kind, entity_id, created_at)
             VALUES (300000, ?1, 'u_far', 'm_far', 'document', 'd_far', 0)",
            [lib.id()],
        )?)
    })
    .unwrap();
    let recent = undo_id(&update(lib, &d, vec![DocumentChange::SetTitle { title: "B".into() }]));
    assert_eq!(undo(lib, &old).unwrap_err().class(), "notFound", "expired history");
    undo(lib, &recent).unwrap();
    assert_eq!(doc(lib, &d).title, "A");
    assert!(doc(lib, &d).starred);
}

// 3 -----------------------------------------------------------------------------------

#[test]
fn folder_delete_reparents_and_cycles_are_refused() {
    let t = TempLibrary::new();
    let lib = t.lib();
    let home = folder(lib, "Home", None);
    let apartment = folder(lib, "Apartment", Some(&home));
    let kitchen = folder(lib, "Kitchen", Some(&apartment));
    let (lease, manual) = (seed_doc(lib, "Lease"), seed_doc(lib, "Oven manual"));
    update(lib, &lease, vec![DocumentChange::SetFolder { folder_id: Some(apartment.clone()) }]);
    update(lib, &manual, vec![DocumentChange::SetFolder { folder_id: Some(kitchen.clone()) }]);

    // Cycles.
    for (id, parent) in [(&home, &kitchen), (&home, &home), (&apartment, &kitchen)] {
        let err = catalog::save_folder(lib, FolderInput { id: Some(id.clone()), name: "X".into(), parent_id: Some(parent.clone()) })
            .unwrap_err();
        assert_eq!(err.class(), "invalid", "{id} under {parent}");
    }
    let merge_into_child = catalog::delete_entity(
        lib,
        DeleteEntityRequest { kind: CatalogKind::Folder, id: home.clone(), replace_with: Some(kitchen.clone()), dry_run: false, mutation_id: new_id("m") },
    );
    assert_eq!(merge_into_child.unwrap_err().class(), "invalid");
    // Sibling names are unique ignoring case.
    let dup = catalog::save_folder(lib, FolderInput { id: None, name: "apartment".into(), parent_id: Some(home.clone()) });
    assert_eq!(dup.unwrap_err().class(), "invalid");

    let before = catalog::sidebar(lib).unwrap();
    let preview = delete(lib, CatalogKind::Folder, &apartment, None, true);
    assert_eq!((preview.affected, preview.undo_id.clone()), (1, None));
    assert_eq!(catalog::sidebar(lib).unwrap(), before, "dry run changes nothing");

    let r = delete(lib, CatalogKind::Folder, &apartment, None, false);
    assert_eq!(r.affected, preview.affected);
    assert_eq!(r.document_ids, preview.document_ids);
    let s = catalog::sidebar(lib).unwrap();
    assert_eq!(s.status.document_count, 2, "documents are never deleted with a folder");
    assert!(s.folders.iter().all(|f| f.id != apartment));
    assert_eq!(doc(lib, &lease).folder_id.as_deref(), Some(home.as_str()));
    assert_eq!(doc(lib, &manual).folder_id.as_deref(), Some(kitchen.as_str()));
    assert_eq!(s.folders.iter().find(|f| f.id == kitchen).unwrap().parent_id.as_deref(), Some(home.as_str()));

    undo(lib, r.undo_id.as_ref().unwrap()).unwrap();
    assert_eq!(catalog::sidebar(lib).unwrap(), before, "undo restores the folder, its subfolder and its documents");
    assert_eq!(doc(lib, &lease).folder_id.as_deref(), Some(apartment.as_str()));
}

#[test]
fn tag_merge_preview_matches_and_undo_restores_links() {
    let t = TempLibrary::new();
    let lib = t.lib();
    let (rent, lease) = (tag(lib, "Rent"), tag(lib, "Lease payments"));
    // Uniqueness ignores case and spacing; display casing is kept.
    assert_eq!(tag(lib, "  rent "), rent);
    assert_eq!(catalog::sidebar(lib).unwrap().tags.iter().find(|t| t.id == rent).unwrap().name, "Rent");
    let rename = catalog::save_tag(lib, TagInput { id: Some(lease.clone()), name: "RENT".into() });
    assert_eq!(rename.unwrap_err().class(), "invalid");

    let docs: Vec<String> = (0..3).map(|i| seed_doc(lib, &format!("d{i}"))).collect();
    update(lib, &docs[0], vec![DocumentChange::AddTags { tag_ids: vec![lease.clone()] }]);
    update(lib, &docs[1], vec![DocumentChange::AddTags { tag_ids: vec![lease.clone(), rent.clone()] }]);
    update(lib, &docs[2], vec![DocumentChange::AddTags { tag_ids: vec![rent.clone()] }]);
    let before: Vec<_> = docs.iter().map(|d| state(lib, d)).collect();

    let preview = delete(lib, CatalogKind::Tag, &lease, Some(&rent), true);
    let r = delete(lib, CatalogKind::Tag, &lease, Some(&rent), false);
    assert_eq!((preview.affected, &preview.document_ids), (r.affected, &r.document_ids));
    assert_eq!(r.affected, 2);
    for d in &docs {
        assert_eq!(doc(lib, d).tag_ids, vec![rent.clone()], "duplicates collapse");
    }
    let s = catalog::sidebar(lib).unwrap();
    assert_eq!(s.tags.len(), 1);
    assert_eq!(s.tags[0].document_count, 3);

    undo(lib, r.undo_id.as_ref().unwrap()).unwrap();
    assert_eq!(docs.iter().map(|d| state(lib, d)).collect::<Vec<_>>(), before);
    assert_eq!(catalog::sidebar(lib).unwrap().tags.len(), 2);

    // Plain delete unlinks without touching the documents otherwise.
    let r = delete(lib, CatalogKind::Tag, &lease, None, false);
    assert_eq!(r.affected, 2);
    assert_eq!(doc(lib, &docs[1]).tag_ids, vec![rent.clone()]);
    undo(lib, r.undo_id.as_ref().unwrap()).unwrap();
    assert_eq!(docs.iter().map(|d| state(lib, d)).collect::<Vec<_>>(), before);
}

#[test]
fn people_share_names_and_merge_reversibly() {
    let t = TempLibrary::new();
    let lib = t.lib();
    let ada = person(lib, "Ada Kaya", Some("sister"));
    let ada2 = person(lib, "Ada Kaya", Some("colleague"));
    assert_ne!(ada, ada2, "identical names stay distinct");
    let dup = catalog::save_person(lib, PersonInput { id: None, name: "Ada K.".into(), note: None, aliases: vec!["A. Kaya".into(), "a. kaya ".into()] })
        .unwrap();
    assert_eq!(dup.aliases, vec!["A. Kaya".to_owned()], "aliases dedupe ignoring case and spacing");

    let docs: Vec<String> = (0..4).map(|i| seed_doc(lib, &format!("d{i}"))).collect();
    update(lib, &docs[0], vec![DocumentChange::AddPeople { people: vec![link(&dup.id, Some("Tenant"))] }]);
    update(lib, &docs[1], vec![DocumentChange::AddPeople { people: vec![link(&ada, Some("Tenant")), link(&dup.id, Some("Tenant"))] }]);
    update(lib, &docs[2], vec![DocumentChange::AddPeople { people: vec![link(&dup.id, Some("Owner"))] }]);
    update(lib, &docs[3], vec![DocumentChange::AddPeople { people: vec![link(&ada2, None)] }]);
    let counts = people_counts(lib);
    let before: Vec<_> = docs.iter().map(|d| state(lib, d)).collect();
    let sidebar_before = catalog::sidebar(lib).unwrap();

    let preview = delete(lib, CatalogKind::Person, &dup.id, Some(&ada), true);
    let r = delete(lib, CatalogKind::Person, &dup.id, Some(&ada), false);
    assert_eq!((preview.affected, &preview.document_ids), (r.affected, &r.document_ids));
    assert_eq!(r.affected, 3);
    assert_eq!(doc(lib, &docs[1]).people, vec![link(&ada, Some("Tenant"))], "duplicate link collapses");
    assert_eq!(doc(lib, &docs[2]).people, vec![link(&ada, Some("Owner"))], "role is kept");
    assert_eq!(doc(lib, &docs[3]).people, vec![link(&ada2, None)], "the namesake is untouched");
    let s = catalog::sidebar(lib).unwrap();
    let merged = s.people.iter().find(|p| p.id == ada).unwrap();
    assert_eq!(merged.document_count, 3);
    assert_eq!(merged.aliases, vec!["Ada K.".to_owned(), "A. Kaya".to_owned()]);
    assert_eq!(fts_hits(lib, "\"a. kaya\"").len(), 3, "merged names stay searchable");

    undo(lib, r.undo_id.as_ref().unwrap()).unwrap();
    assert_eq!(docs.iter().map(|d| state(lib, d)).collect::<Vec<_>>(), before);
    assert_eq!(people_counts(lib), counts);
    assert_eq!(catalog::sidebar(lib).unwrap().people, sidebar_before.people);
}

// 4 -----------------------------------------------------------------------------------

#[test]
fn saved_view_breaks_on_delete_and_recovers_on_undo() {
    let t = TempLibrary::new();
    let lib = t.lib();
    let (ada, rent) = (person(lib, "Ada", None), tag(lib, "Rent"));
    let contract = category(lib, "Contract");
    let filters = Filters { person_ids: vec![ada.clone()], category_ids: vec![contract.clone()], tag_ids: vec![rent.clone()], ..Default::default() };
    let view = catalog::save_saved_view(lib, SavedViewInput { id: None, name: "Ada's active contracts".into(), filters: filters.clone() }).unwrap();
    assert!(!view.broken);
    let unknown = Filters { tag_ids: vec!["t_missing".into()], ..Default::default() };
    let err = catalog::save_saved_view(lib, SavedViewInput { id: None, name: "Bad".into(), filters: unknown }).unwrap_err();
    assert_eq!(err.class(), "invalid");

    let r = delete(lib, CatalogKind::Tag, &rent, None, false);
    let v = &catalog::sidebar(lib).unwrap().saved_views[0];
    assert!(v.broken);
    assert_eq!(v.filters, filters, "the filter keeps its IDs instead of broadening");

    undo(lib, r.undo_id.as_ref().unwrap()).unwrap();
    assert!(!catalog::sidebar(lib).unwrap().saved_views[0].broken);

    // A merge points the view at the replacement instead of breaking it.
    let contracts = category(lib, "Contracts");
    let r = delete(lib, CatalogKind::Category, &contract, Some(&contracts), false);
    let v = &catalog::sidebar(lib).unwrap().saved_views[0];
    assert!(!v.broken);
    assert_eq!(v.filters.category_ids, vec![contracts.clone()]);
    undo(lib, r.undo_id.as_ref().unwrap()).unwrap();
    assert_eq!(catalog::sidebar(lib).unwrap().saved_views[0].filters, filters);
}

// 5 -----------------------------------------------------------------------------------

#[test]
fn trash_and_restore_round_trip_and_star_survives() {
    let t = TempLibrary::new();
    let lib = t.lib();
    let (home, work) = (folder(lib, "Home", None), folder(lib, "Work", None));
    let (rent, ada) = (tag(lib, "Rent"), person(lib, "Ada", None));
    let d = seed_doc(lib, "lease_scan_final_v2");
    let other = seed_doc(lib, "receipt");
    update(
        lib,
        &d,
        vec![
            DocumentChange::SetStarred { starred: true },
            DocumentChange::SetFolder { folder_id: Some(home.clone()) },
            DocumentChange::AddTags { tag_ids: vec![rent.clone()] },
            DocumentChange::AddPeople { people: vec![link(&ada, Some("Tenant"))] },
        ],
    );
    update(lib, &d, vec![DocumentChange::SetTitle { title: "Apartment lease".into() }]);
    update(lib, &d, vec![DocumentChange::SetFolder { folder_id: Some(work.clone()) }]);
    assert!(doc(lib, &d).starred, "star survives rename and move");
    let before = state(lib, &d);
    let sidebar_before = catalog::sidebar(lib).unwrap();

    let ids = |v: Vec<String>| DocumentIdsRequest { document_ids: v, mutation_id: new_id("m") };
    let r = catalog::trash_documents(lib, ids(vec![d.clone()])).unwrap();
    assert_eq!(r.affected, 1);
    let s = catalog::sidebar(lib).unwrap();
    assert_eq!((s.status.document_count, s.trash_count, s.inbox_count), (1, 1, 1));
    assert_eq!(s.tags[0].document_count, 0);
    assert_eq!(s.people[0].document_count, 0);
    assert_eq!(count_of(&s.folders, &work, |f| (&f.id, f.document_count)), 0);
    assert!(fts_hits(lib, "apartment").is_empty(), "trashed records leave search");
    // Trashing again changes nothing.
    assert_eq!(catalog::trash_documents(lib, ids(vec![d.clone()])).unwrap().affected, 0);

    let r2 = catalog::restore_documents(lib, ids(vec![d.clone(), other.clone()])).unwrap();
    assert_eq!(r2.document_ids, vec![d.clone()]);
    assert_eq!(state(lib, &d), before, "star, tags, people and filing all come back");
    assert_eq!(catalog::sidebar(lib).unwrap(), sidebar_before);
    assert_eq!(fts_hits(lib, "apartment"), vec![d.clone()]);

    // Trash is undoable too.
    let r3 = catalog::trash_documents(lib, ids(vec![d.clone()])).unwrap();
    undo(lib, r3.undo_id.as_ref().unwrap()).unwrap();
    assert_eq!(state(lib, &d), before);
}

// 6 -----------------------------------------------------------------------------------

fn seed_suggestion(lib: &Library, doc: &str, version: u32, fields: &[SuggestedField], hash: &str) -> String {
    let id = new_id("s");
    let l = lib.id().to_owned();
    let fields = serde_json::to_string(fields).unwrap();
    let evidence = serde_json::to_string(&[Evidence { page: 1, text: "Northline".into(), rect: None }]).unwrap();
    lib.write(|c| {
        c.execute(
            "INSERT INTO suggestion (id, library_id, document_id, source_version, provider, input_hash, fields_json, evidence_json, created_at)
             VALUES (?1, ?2, ?3, ?4, 'rules', ?5, ?6, ?7, ?8)",
            params![id, l, doc, version, hash, fields, evidence, now_ms()],
        )?;
        Ok(())
    })
    .unwrap();
    id
}

fn field(key: FieldKey, change: DocumentChange) -> SuggestedField {
    SuggestedField { key, change, preselected: true, note: None, create_names: Vec::new() }
}

fn review(lib: &Library, s: &str, expected_version: u32, keys: Vec<FieldKey>, edits: Vec<DocumentChange>, mark_reviewed: bool) -> Result<UpdateOutcome, FolioError> {
    catalog::review_suggestion(
        lib,
        ReviewSuggestionRequest { suggestion_id: s.into(), expected_version, accepted_keys: keys, edits, mark_reviewed, mutation_id: new_id("m") },
    )
}

#[test]
fn suggestion_review_applies_only_what_was_accepted() {
    let t = TempLibrary::new();
    let lib = t.lib();
    let (receipt, paid, ada) = (category(lib, "Receipt"), tag(lib, "Paid"), person(lib, "Ada", None));
    let d = seed_doc(lib, "IMG_4821");
    let fields = vec![
        field(FieldKey::Title, DocumentChange::SetTitle { title: "2026-12-11 · Northline · Studio equipment".into() }),
        field(FieldKey::Category, DocumentChange::SetCategory { category_id: Some(receipt.clone()) }),
        field(FieldKey::Tags, DocumentChange::AddTags { tag_ids: vec![paid.clone()] }),
        field(FieldKey::People, DocumentChange::AddPeople { people: vec![link(&ada, None)] }),
    ];
    let s = seed_suggestion(lib, &d, 1, &fields, "h1");

    let got = catalog::get_suggestion(lib, &d).unwrap().unwrap();
    assert_eq!((got.id.as_str(), got.document_version, got.evidence.len()), (s.as_str(), 1, 1));
    assert!(!got.fields.iter().find(|f| f.key == FieldKey::People).unwrap().preselected, "people are never preselected");

    // The user starred the scan meanwhile: the proposal's version is stale.
    update(lib, &d, vec![DocumentChange::SetStarred { starred: true }]);
    let original = state(lib, &d);
    assert!(matches!(review(lib, &s, 1, vec![FieldKey::Title], vec![], true).unwrap(), UpdateOutcome::Conflict { .. }));
    assert_eq!(state(lib, &d), original);
    assert!(catalog::get_suggestion(lib, &d).unwrap().is_some(), "still pending, to be reviewed again");

    // A person cannot slip in through edits without accepting People.
    let sneaky = review(lib, &s, 2, vec![FieldKey::Title], vec![DocumentChange::AddPeople { people: vec![link(&ada, None)] }], true);
    assert_eq!(sneaky.unwrap_err().class(), "invalid");
    assert_eq!(state(lib, &d), original);

    // Partial acceptance, with a user edit, reviewed against the current version.
    let out = review(lib, &s, 2, vec![FieldKey::Title, FieldKey::Tags], vec![DocumentChange::SetTitle { title: "Northline receipt".into() }], true).unwrap();
    let rec = doc(lib, &d);
    assert_eq!(rec.title, "Northline receipt");
    assert_eq!(rec.tag_ids, vec![paid.clone()]);
    assert_eq!(rec.category_id, None, "unaccepted fields stay untouched");
    assert!(rec.people.is_empty(), "no person link without explicit acceptance");
    assert_eq!(rec.review_state, ReviewState::Reviewed);
    assert!(rec.starred);
    assert!(catalog::get_suggestion(lib, &d).unwrap().is_none());
    let (state_col, decision): (String, String) = lib
        .read(|c| Ok(c.query_row("SELECT state, decision_json FROM suggestion WHERE id = ?1", [&s], |r| Ok((r.get(0)?, r.get(1)?)))?))
        .unwrap();
    assert_eq!(state_col, "applied");
    assert!(decision.contains("\"acceptedKeys\":[\"title\",\"tags\"]"), "{decision}");
    assert_eq!(catalog::sidebar(lib).unwrap().inbox_count, 0);

    // The whole apply is one undo, and the proposal is back for review.
    undo(lib, &undo_id(&out)).unwrap();
    assert_eq!(state(lib, &d), original);
    assert!(catalog::get_suggestion(lib, &d).unwrap().is_some());

    // An edit only counts for an accepted field: an edited person without People is refused.
    let emre = person(lib, "Emre", None);
    let v = doc(lib, &d).version;
    let edit = || vec![DocumentChange::AddPeople { people: vec![link(&emre, Some("Buyer"))] }];
    assert_eq!(review(lib, &s, v, vec![FieldKey::Title], edit(), true).unwrap_err().class(), "invalid");
    assert_eq!(state(lib, &d), original);

    // With People accepted, the edited person replaces the proposed one.
    review(lib, &s, v, vec![FieldKey::People], edit(), true).unwrap();
    assert_eq!(doc(lib, &d).people, vec![link(&emre, Some("Buyer"))], "the edit replaces the suggestion's change");
    assert_eq!(review(lib, &s, v + 1, vec![], vec![], true).unwrap_err().class(), "invalid", "already decided");

    // Explicitly accepting People unedited links the proposed person.
    let s2 = seed_suggestion(lib, &d, v + 1, &fields, "h2");
    review(lib, &s2, v + 1, vec![FieldKey::People], vec![], true).unwrap();
    assert!(doc(lib, &d).people.contains(&link(&ada, None)));
}

#[test]
fn skipped_suggestion_stays_skipped_and_malformed_ones_are_refused() {
    let t = TempLibrary::new();
    let lib = t.lib();
    let ada = person(lib, "Ada", None);
    let d = seed_doc(lib, "IMG_0001");
    let fields = vec![field(FieldKey::Title, DocumentChange::SetTitle { title: "Better".into() })];
    let s = seed_suggestion(lib, &d, 1, &fields, "h1");
    let before = state(lib, &d);

    // Skip needs no version match and changes nothing on the document.
    review(lib, &s, 99, vec![], vec![], false).unwrap();
    assert_eq!(state(lib, &d), before);
    assert_eq!(doc(lib, &d).review_state, ReviewState::Inbox);
    assert!(catalog::get_suggestion(lib, &d).unwrap().is_none(), "a skipped proposal does not come back");
    let again = lib.write(|c| {
        Ok(c.execute(
            "INSERT INTO suggestion (id, library_id, document_id, source_version, provider, input_hash, fields_json, evidence_json, created_at)
             VALUES ('s_again', ?1, ?2, 1, 'rules', 'h1', '[]', '[]', 0)",
            params![lib.id(), d],
        )?)
    });
    assert!(again.is_err(), "the same proposal cannot be stored again");

    // A field whose change does not match its key would sneak a person in: refused.
    let bad = vec![field(FieldKey::Tags, DocumentChange::AddPeople { people: vec![link(&ada, None)] })];
    let s2 = seed_suggestion(lib, &d, 1, &bad, "h2");
    assert_eq!(review(lib, &s2, 1, vec![FieldKey::Tags], vec![], true).unwrap_err().class(), "invalid");
    assert!(doc(lib, &d).people.is_empty());

    // Trashed documents have no suggestions.
    let s3 = seed_suggestion(lib, &d, 1, &fields, "h3");
    catalog::trash_documents(lib, DocumentIdsRequest { document_ids: vec![d.clone()], mutation_id: new_id("m") }).unwrap();
    assert!(catalog::get_suggestion(lib, &d).unwrap().is_none());
    assert_eq!(review(lib, &s3, 2, vec![FieldKey::Title], vec![], true).unwrap_err().class(), "invalid");
}

// 7 -----------------------------------------------------------------------------------

#[test]
fn events_carry_increasing_seq() {
    let t = TempLibrary::new();
    let lib = t.lib();
    let events = Arc::new(Mutex::new(Vec::new()));
    let sink = events.clone();
    lib.set_event_sink(move |e| sink.lock().unwrap().push(e.clone()));

    let rent = tag(lib, "Rent");
    let d = seed_doc(lib, "lease");
    let out = update(lib, &d, vec![DocumentChange::AddTags { tag_ids: vec![rent.clone()] }]);
    let r = delete(lib, CatalogKind::Tag, &rent, None, false);
    delete(lib, CatalogKind::Tag, &tag(lib, "Spare"), None, true); // dry run: no events
    undo(lib, r.undo_id.as_ref().unwrap()).unwrap();
    undo(lib, &undo_id(&out)).unwrap();

    let events = events.lock().unwrap();
    let seqs: Vec<u64> = events
        .iter()
        .map(|e| match e {
            FolioEvent::DocumentsChanged { seq, .. } | FolioEvent::CatalogChanged { seq } => *seq,
            other => panic!("unexpected {other:?}"),
        })
        .collect();
    assert!(seqs.windows(2).all(|w| w[0] < w[1]), "{seqs:?}");
    let kinds: Vec<&str> = events
        .iter()
        .map(|e| match e {
            FolioEvent::DocumentsChanged { document_ids, .. } => {
                assert_eq!(document_ids, &vec![d.clone()]);
                "docs"
            }
            _ => "catalog",
        })
        .collect();
    // tag, update, delete (unlink then tag), Spare tag, undo delete (tag then relink), undo update.
    assert_eq!(kinds, ["catalog", "docs", "docs", "catalog", "catalog", "catalog", "docs", "docs"]);
}

fn seed_suggestion_with_provider(
    lib: &Library,
    doc: &str,
    version: u32,
    provider: &str,
    fields: &[SuggestedField],
    hash: &str,
) -> String {
    let id = new_id("s");
    let l = lib.id().to_owned();
    let fields = serde_json::to_string(fields).unwrap();
    let evidence = serde_json::to_string(&[Evidence { page: 1, text: "Northline".into(), rect: None }]).unwrap();
    lib.write(|c| {
        c.execute(
            "INSERT INTO suggestion (id, library_id, document_id, source_version, provider, input_hash, fields_json, evidence_json, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
            params![id, l, doc, version, provider, hash, fields, evidence, now_ms()],
        )?;
        Ok(())
    })
    .unwrap();
    id
}

#[test]
fn batch_apply_inbox_suggestions_respects_ai_readiness_and_undoes_in_one_shot() {
    let t = TempLibrary::new();
    let lib = t.lib();
    let (receipt, paid, ada) = (category(lib, "Receipt"), tag(lib, "Paid"), person(lib, "Ada", None));

    // Switch settings to CLI AI mode directly in DB so `ready_inbox_suggestions` filters to `cli:%`.
    let mut cfg = folio_core::settings::get(lib).unwrap();
    cfg.ai.provider = AiProvider::Cli;
    lib.write(|c| {
        c.execute(
            "INSERT INTO settings (library_id, json, updated_at) VALUES (?1, ?2, ?3)
             ON CONFLICT (library_id) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at",
            params![lib.id(), serde_json::to_string(&cfg).unwrap(), now_ms()],
        )?;
        Ok(())
    })
    .unwrap();

    let d_ready_1 = seed_doc(lib, "IMG_001");
    let d_ready_2 = seed_doc(lib, "IMG_002");
    let d_rules_only = seed_doc(lib, "IMG_003_rules");
    let d_processing = seed_doc(lib, "IMG_004_busy");
    let d_unanalyzed = seed_doc(lib, "IMG_005_none");

    // Ready doc 1: CLI-analyzed with Title, Category, Tags, verified Date, and People (People must NOT be linked).
    seed_suggestion_with_provider(
        lib,
        &d_ready_1,
        1,
        "cli:claude",
        &[
            SuggestedField {
                key: FieldKey::Title,
                change: DocumentChange::SetTitle { title: "Northline Receipt".into() },
                preselected: false,
                note: None,
                create_names: Vec::new(),
            },
            SuggestedField {
                key: FieldKey::Category,
                change: DocumentChange::SetCategory { category_id: Some(receipt.clone()) },
                preselected: false,
                note: None,
                create_names: Vec::new(),
            },
            SuggestedField {
                key: FieldKey::Tags,
                change: DocumentChange::AddTags { tag_ids: vec![paid.clone()] },
                preselected: false,
                note: None,
                create_names: vec!["Grocery".into()],
            },
            SuggestedField {
                key: FieldKey::Date,
                change: DocumentChange::SetDate {
                    date: Some(DocDate { value: "2026-12-10".into(), precision: DatePrecision::Day, source: DateSource::Document }),
                },
                preselected: true,
                note: None,
                create_names: Vec::new(),
            },
            SuggestedField {
                key: FieldKey::People,
                change: DocumentChange::AddPeople { people: vec![link(&ada, None)] },
                preselected: false,
                note: None,
                create_names: Vec::new(),
            },
        ],
        "batch_h1",
    );

    // Ready doc 2: CLI-analyzed with new nested folder and an UNVERIFIED date (unverified date must be skipped).
    seed_suggestion_with_provider(
        lib,
        &d_ready_2,
        1,
        "cli:claude",
        &[
            SuggestedField {
                key: FieldKey::Folder,
                change: DocumentChange::SetFolder { folder_id: None },
                preselected: false,
                note: Some("New subfolder".into()),
                create_names: vec!["Finance / Receipts".into()],
            },
            SuggestedField {
                key: FieldKey::Date,
                change: DocumentChange::SetDate {
                    date: Some(DocDate { value: "2026-01-01".into(), precision: DatePrecision::Day, source: DateSource::Document }),
                },
                preselected: false,
                note: Some("Verify date".into()),
                create_names: Vec::new(),
            },
        ],
        "batch_h2",
    );

    // Rules fallback: must be skipped while CLI AI is enabled.
    seed_suggestion_with_provider(
        lib,
        &d_rules_only,
        1,
        "rules",
        &[field(FieldKey::Title, DocumentChange::SetTitle { title: "Rules Title".into() })],
        "batch_h3",
    );

    // Currently running suggest job: must be skipped until processing finishes.
    seed_suggestion_with_provider(
        lib,
        &d_processing,
        1,
        "cli:claude",
        &[field(FieldKey::Title, DocumentChange::SetTitle { title: "Still Processing".into() })],
        "batch_h4",
    );
    let busy_rev = doc(lib, &d_processing).revision_id;
    lib.write(|c| {
        c.execute(
            "INSERT INTO job (library_id, stage, revision_id, ordinal, state, created_at, updated_at)
             VALUES (?1, 'suggest', ?2, 0, 'running', 0, 0)",
            params![lib.id(), busy_rev],
        )?;
        Ok(())
    })
    .unwrap();

    // Sidebar reports only the 2 processed & CLI-analyzed docs as ready.
    let before_sidebar = catalog::sidebar(lib).unwrap();
    assert_eq!(before_sidebar.inbox_count, 5);
    assert_eq!(before_sidebar.inbox_ready_suggestions, 2);

    // Apply all ready suggestions in one transaction.
    let res = catalog::apply_inbox_suggestions(
        lib,
        ApplyInboxSuggestionsRequest { mutation_id: new_id("m"), document_ids: None },
    )
    .unwrap();
    assert_eq!(res.affected, 2);
    assert!(res.undo_id.is_some());

    // Doc 1 applied Title, Category, existing+new Tags, verified Date, marked Reviewed, did NOT link People.
    let d1 = doc(lib, &d_ready_1);
    assert_eq!(d1.title, "Northline Receipt");
    assert_eq!(d1.category_id.as_deref(), Some(receipt.as_str()));
    assert_eq!(d1.tag_ids.len(), 2);
    assert_eq!(d1.date.as_ref().map(|x| x.value.as_str()), Some("2026-12-10"));
    assert_eq!(d1.review_state, ReviewState::Reviewed);
    assert!(d1.people.is_empty(), "people must never be auto-linked in batch");
    assert!(catalog::get_suggestion(lib, &d_ready_1).unwrap().is_none());

    // Doc 2 created nested folder and skipped unverified date.
    let d2 = doc(lib, &d_ready_2);
    assert!(d2.folder_id.is_some());
    assert!(d2.date.is_none(), "unverified date must not be auto-applied");
    assert_eq!(d2.review_state, ReviewState::Reviewed);

    // Rules-only, mid-processing, and unanalyzed docs stay untouched in Inbox.
    assert_eq!(doc(lib, &d_rules_only).review_state, ReviewState::Inbox);
    assert_eq!(doc(lib, &d_rules_only).title, "IMG_003_rules");
    assert_eq!(doc(lib, &d_processing).review_state, ReviewState::Inbox);
    assert_eq!(doc(lib, &d_unanalyzed).review_state, ReviewState::Inbox);

    let after_sidebar = catalog::sidebar(lib).unwrap();
    assert_eq!(after_sidebar.inbox_count, 3);
    assert_eq!(after_sidebar.inbox_ready_suggestions, 0);

    // Single Undo reverts BOTH documents and restores their pending suggestions.
    undo(lib, res.undo_id.as_ref().unwrap()).unwrap();
    assert_eq!(doc(lib, &d_ready_1).review_state, ReviewState::Inbox);
    assert_eq!(doc(lib, &d_ready_1).title, "IMG_001");
    assert_eq!(doc(lib, &d_ready_2).review_state, ReviewState::Inbox);
    assert!(doc(lib, &d_ready_2).folder_id.is_none());
    assert_eq!(catalog::sidebar(lib).unwrap().inbox_ready_suggestions, 2);
}
