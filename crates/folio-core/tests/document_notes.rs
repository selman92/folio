//! Document notes: CRUD and ordering, validation, idempotent retries, version stability and
//! events, undo and redo, search (FTS5, excerpts, UTF-16 offsets), trash, restore and purge.

mod search_common;

use std::fmt::Debug;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use folio_core::catalog::{self, undo};
use folio_core::contract::*;
use folio_core::db::{Library, new_id};
use folio_core::error::FolioError;
use folio_core::{search, store};
use search_common::{Doc, TempLibrary, add_doc, find, search_in};

const EFT_NOTE: &str = "Paid via EFT ref #99412 on Dec 4";

fn seed(lib: &Library, doc: Doc) -> String {
    let l = lib.id().to_owned();
    lib.write(|c| Ok(add_doc(c, &l, &doc))).unwrap()
}

fn add(lib: &Library, doc: &str, body: &str) -> NoteOutcome {
    catalog::add_note(lib, AddNoteRequest { document_id: doc.into(), body: body.into(), mutation_id: new_id("m") }).unwrap()
}

fn edit(lib: &Library, note: &str, body: &str) -> NoteOutcome {
    catalog::update_note(lib, UpdateNoteRequest { note_id: note.into(), body: body.into(), mutation_id: new_id("m") }).unwrap()
}

fn remove(lib: &Library, note: &str) -> ChangeReceipt {
    catalog::delete_note(lib, DeleteNoteRequest { note_id: note.into(), mutation_id: new_id("m") }).unwrap()
}

fn notes(lib: &Library, doc: &str) -> Vec<DocumentNote> {
    catalog::list_notes(lib, doc).unwrap()
}

fn record(lib: &Library, doc: &str) -> DocumentRecord {
    catalog::get_document(lib, doc).unwrap()
}

fn docs(ids: &[&str]) -> DocumentIdsRequest {
    DocumentIdsRequest { document_ids: ids.iter().map(|s| s.to_string()).collect(), mutation_id: new_id("m") }
}

fn class<T: Debug>(r: Result<T, FolioError>) -> &'static str {
    r.unwrap_err().class()
}

fn count(lib: &Library, sql: &str) -> i64 {
    lib.read(|c| Ok(c.query_row(sql, [], |r| r.get(0))?)).unwrap()
}

/// Rows of `document_fts` holding `word`: the index itself, not the search on top of it.
fn indexed(lib: &Library, word: &str) -> i64 {
    lib.read(|c| {
        Ok(c.query_row("SELECT count(*) FROM document_fts WHERE document_fts MATCH ?1", [format!("\"{word}\"")], |r| r.get(0))?)
    })
    .unwrap()
}

fn hit_ids(res: &SearchResponse) -> Vec<String> {
    res.hits.iter().map(|h| h.document.id.clone()).collect()
}

fn slice16(s: &str, (a, b): (u32, u32)) -> String {
    String::from_utf16(&s.encode_utf16().collect::<Vec<_>>()[a as usize..b as usize]).unwrap()
}

/// The highlighted spans of the hit's excerpt.
fn marked(hit: &SearchHit) -> Vec<String> {
    hit.match_offsets.iter().map(|r| slice16(&hit.excerpt, *r)).collect()
}

/// Timestamps are milliseconds: step past the current one.
fn tick() {
    std::thread::sleep(Duration::from_millis(3));
}

fn events(lib: &Library) -> Arc<Mutex<Vec<FolioEvent>>> {
    let seen = Arc::new(Mutex::new(Vec::new()));
    let sink = seen.clone();
    lib.set_event_sink(move |e| sink.lock().unwrap().push(e.clone()));
    seen
}

// ---------------------------------------------------------------------------
// CRUD and ordering
// ---------------------------------------------------------------------------

#[test]
fn notes_are_listed_newest_first_and_edits_keep_the_creation_time() {
    let t = TempLibrary::new();
    let lib = t.lib();
    let doc = seed(lib, Doc::new("Lease", &["Rent is due monthly."]));
    let other = seed(lib, Doc::new("Passport", &["Republic."]));
    assert!(notes(lib, &doc).is_empty());

    let first = add(lib, &doc, "first").note;
    tick();
    let second = add(lib, &doc, "second").note;
    tick();
    let third = add(lib, &doc, "third").note;
    add(lib, &other, "elsewhere");
    assert!(first.id.starts_with("n_") && first.id != second.id);
    assert_eq!((first.document_id.as_str(), first.body.as_str()), (doc.as_str(), "first"));
    assert_eq!(first.created_at, first.updated_at);
    assert!(first.created_at < second.created_at && second.created_at < third.created_at);
    assert_eq!(notes(lib, &doc), [third.clone(), second.clone(), first.clone()], "newest first, this document only");
    assert_eq!((record(lib, &doc).note_count, record(lib, &other).note_count), (3, 1));

    // The order is `created_at DESC, id DESC`, whatever order the rows were written in.
    let stamp = |times: [i64; 3]| {
        lib.write(|c| {
            for (note, at) in [&first, &second, &third].into_iter().zip(times) {
                c.execute("UPDATE document_note SET created_at = ?2 WHERE id = ?1", (&note.id, at))?;
            }
            Ok(())
        })
        .unwrap();
    };
    let listed = || notes(lib, &doc).into_iter().map(|n| n.id).collect::<Vec<_>>();
    stamp([3000, 1000, 2000]);
    assert_eq!(listed(), [first.id.clone(), third.id.clone(), second.id.clone()]);
    stamp([5000, 5000, 5000]);
    let mut by_id = vec![first.id.clone(), second.id.clone(), third.id.clone()];
    by_id.sort_by(|a, b| b.cmp(a));
    assert_eq!(listed(), by_id, "a tie goes to the higher id");
    stamp([first.created_at, second.created_at, third.created_at]);

    // Editing: new text and `updatedAt`, the same `createdAt`, the same place in the list.
    tick();
    let edited = edit(lib, &second.id, "second, revised").note;
    assert_eq!((edited.id.as_str(), edited.body.as_str()), (second.id.as_str(), "second, revised"));
    assert_eq!(edited.created_at, second.created_at);
    assert!(edited.updated_at > second.updated_at, "{} > {}", edited.updated_at, second.updated_at);
    assert_eq!(notes(lib, &doc), [third.clone(), edited.clone(), first.clone()]);

    // Saving the text it already has (trimmed) changes nothing, `updatedAt` included.
    tick();
    assert_eq!(edit(lib, &second.id, "second, revised").note, edited);
    assert_eq!(edit(lib, &second.id, "  second, revised\n").note, edited);
    assert_eq!(notes(lib, &doc)[1], edited);

    // Deleting.
    let receipt = remove(lib, &second.id);
    assert_eq!((receipt.document_ids, receipt.affected), (vec![doc.clone()], 1));
    assert!(receipt.undo_id.is_some());
    assert_eq!(notes(lib, &doc), [third, first]);
    assert_eq!((record(lib, &doc).note_count, record(lib, &other).note_count), (2, 1));
}

// ---------------------------------------------------------------------------
// Validation and errors
// ---------------------------------------------------------------------------

#[test]
fn empty_oversized_and_unknown_notes_are_refused() {
    let t = TempLibrary::new();
    let lib = t.lib();
    let doc = seed(lib, Doc::new("Lease", &["Rent is due monthly."]));
    let seen = events(lib);
    let try_add = |doc: &str, body: &str| {
        catalog::add_note(lib, AddNoteRequest { document_id: doc.into(), body: body.into(), mutation_id: new_id("m") })
    };
    let try_edit = |note: &str, body: &str| {
        catalog::update_note(lib, UpdateNoteRequest { note_id: note.into(), body: body.into(), mutation_id: new_id("m") })
    };

    let longest = "x".repeat(16_384);
    for body in ["", "   ", " \n\t\r\n ", &format!("{longest}x"), &"ş".repeat(8_193)] {
        assert_eq!(class(try_add(&doc, body)), "invalid", "{:?}…", body.chars().take(8).collect::<String>());
    }
    assert_eq!(class(try_add("d_missing", "hello")), "notFound");
    assert_eq!(class(catalog::list_notes(lib, "d_missing")), "notFound");
    assert_eq!(class(try_edit("n_missing", "hello")), "notFound");
    assert_eq!(
        class(catalog::delete_note(lib, DeleteNoteRequest { note_id: "n_missing".into(), mutation_id: new_id("m") })),
        "notFound"
    );
    let blank_id = AddNoteRequest { document_id: doc.clone(), body: "hello".into(), mutation_id: " ".into() };
    assert_eq!(class(catalog::add_note(lib, blank_id)), "invalid");
    assert_eq!(count(lib, "SELECT count(*) FROM document_note"), 0);
    assert!(seen.lock().unwrap().is_empty(), "a refused note changes nothing");

    // The limit is 16384 bytes of trimmed text; line breaks and spacing inside are kept.
    assert_eq!(try_add(&doc, &format!("  {longest}\n")).unwrap().note.body, longest);
    let kept = try_add(&doc, "  line one\n\n  line two\t\n").unwrap().note;
    assert_eq!(kept.body, "line one\n\n  line two");
    assert_eq!(notes(lib, &doc).iter().find(|n| n.id == kept.id).unwrap().body, "line one\n\n  line two");

    // An edit is held to the same rules and leaves the note alone when refused.
    for body in ["", " \n ", &format!("{longest}x")] {
        assert_eq!(class(try_edit(&kept.id, body)), "invalid");
    }
    assert_eq!(try_edit(&kept.id, " a\r\n  b ").unwrap().note.body, "a\r\n  b");
    assert_eq!(count(lib, "SELECT count(*) FROM document_note"), 2);
}

// ---------------------------------------------------------------------------
// Idempotency
// ---------------------------------------------------------------------------

#[test]
fn a_retry_applies_once_and_a_reused_mutation_id_is_refused() {
    let t = TempLibrary::new();
    let lib = t.lib();
    let doc = seed(lib, Doc::new("Lease", &["Rent is due monthly."]));
    let other = seed(lib, Doc::new("Passport", &["Republic."]));
    let seen = events(lib);
    let add_as = |doc: &str, body: &str, m: &str| {
        catalog::add_note(lib, AddNoteRequest { document_id: doc.into(), body: body.into(), mutation_id: m.into() })
    };
    let edit_as = |note: &str, body: &str, m: &str| {
        catalog::update_note(lib, UpdateNoteRequest { note_id: note.into(), body: body.into(), mutation_id: m.into() })
    };
    let delete_as =
        |note: &str, m: &str| catalog::delete_note(lib, DeleteNoteRequest { note_id: note.into(), mutation_id: m.into() });

    let added = add_as(&doc, "Deposit paid", "m-add").unwrap();
    tick();
    assert_eq!(add_as(&doc, "Deposit paid", "m-add").unwrap(), added);
    assert_eq!(class(add_as(&doc, "Deposit returned", "m-add")), "invalid");
    assert_eq!(class(add_as(&other, "Deposit paid", "m-add")), "invalid");
    assert_eq!(notes(lib, &doc), std::slice::from_ref(&added.note), "one row, the first text");
    assert!(notes(lib, &other).is_empty());

    let note = added.note.id.as_str();
    tick();
    let edited = edit_as(note, "Deposit returned", "m-edit").unwrap();
    tick();
    assert_eq!(edit_as(note, "Deposit returned", "m-edit").unwrap(), edited, "the stored answer, the first timestamp");
    assert_eq!(class(edit_as(note, "Deposit kept", "m-edit")), "invalid");
    assert_eq!(notes(lib, &doc), std::slice::from_ref(&edited.note));

    let keep = add_as(&doc, "Keys handed over", "m-keep").unwrap().note;
    let deleted = delete_as(note, "m-delete").unwrap();
    assert_eq!(delete_as(note, "m-delete").unwrap(), deleted, "a retry is not a notFound");
    assert_eq!(class(delete_as(&keep.id, "m-delete")), "invalid");
    assert_eq!(notes(lib, &doc), [keep]);

    // Four requests were applied: four change rows and four events, however often they were sent.
    assert_eq!(count(lib, "SELECT count(*) FROM change WHERE entity_kind = 'documentNote'"), 4);
    assert_eq!(seen.lock().unwrap().len(), 4);
}

// ---------------------------------------------------------------------------
// Version stability and events
// ---------------------------------------------------------------------------

#[test]
fn notes_never_bump_the_version_and_report_the_document_as_changed() {
    let t = TempLibrary::new();
    let lib = t.lib();
    let doc = seed(lib, Doc::new("Lease", &["Rent is due monthly."]));
    let version = record(lib, &doc).version;
    let seen = events(lib);
    let state = |notes: u32| assert_eq!((record(lib, &doc).version, record(lib, &doc).note_count), (version, notes));

    let added = add(lib, &doc, "Ask about the boiler");
    state(1);
    let second = add(lib, &doc, "Meter read on arrival");
    state(2);
    let edited = edit(lib, &added.note.id, "Boiler replaced");
    state(2);
    let deleted = remove(lib, &second.note.id);
    state(1);
    let undone = undo(lib, deleted.undo_id.as_deref().unwrap()).unwrap();
    assert_eq!(undone.receipt.document_ids, std::slice::from_ref(&doc));
    state(2);
    undo(lib, &edited.undo_id).unwrap();
    state(2);
    assert_eq!(find(lib, "lease").hits[0].document.note_count, 2, "search hits carry the count");

    // One DocumentsChanged per action, in order, naming the document; never CatalogChanged.
    let seen = seen.lock().unwrap().clone();
    let mut last = 0;
    for e in &seen {
        let FolioEvent::DocumentsChanged { seq, document_ids } = e else { panic!("unexpected {e:?}") };
        assert_eq!(document_ids, std::slice::from_ref(&doc));
        assert!(*seq > last, "{seen:?}");
        last = *seq;
    }
    assert_eq!(seen.len(), 6);

    // So an inspector opened before the notes were written can still save its metadata edit.
    let out = catalog::update_document(
        lib,
        UpdateDocumentRequest {
            document_id: doc.clone(),
            expected_version: version,
            changes: vec![DocumentChange::SetTitle { title: "Apartment lease".into() }],
            mutation_id: new_id("m"),
        },
    )
    .unwrap();
    assert!(matches!(out, UpdateOutcome::Updated { .. }), "{out:?}");
    assert_eq!((record(lib, &doc).version, record(lib, &doc).note_count), (version + 1, 2));
}

// ---------------------------------------------------------------------------
// Undo and redo
// ---------------------------------------------------------------------------

#[test]
fn undoing_an_add_removes_the_note_and_redo_brings_the_same_note_back() {
    let t = TempLibrary::new();
    let lib = t.lib();
    let doc = seed(lib, Doc::new("Lease", &["Rent is due monthly."]));
    let added = add(lib, &doc, "Ask about the boiler");
    assert_eq!((hit_ids(&find(lib, "boiler")), indexed(lib, "boiler")), (vec![doc.clone()], 1));

    let undone = undo(lib, &added.undo_id).unwrap();
    assert!(undone.skipped.is_empty(), "{:?}", undone.skipped);
    assert_eq!(undone.receipt.document_ids, std::slice::from_ref(&doc));
    assert!(notes(lib, &doc).is_empty());
    assert_eq!(record(lib, &doc).note_count, 0);
    assert!(find(lib, "boiler").hits.is_empty());
    assert_eq!(indexed(lib, "boiler"), 0, "gone from FTS5 too");
    assert_eq!(count(lib, "SELECT count(*) FROM document_search WHERE notes != ''"), 0);
    assert_eq!(hit_ids(&find(lib, "lease")), std::slice::from_ref(&doc), "the document itself is still indexed");

    let redone = undo(lib, undone.receipt.undo_id.as_deref().unwrap()).unwrap();
    assert!(redone.skipped.is_empty(), "{:?}", redone.skipped);
    assert_eq!(notes(lib, &doc), [added.note], "the same id and timestamps");
    let hits = find(lib, "boiler").hits;
    assert!(hits.len() == 1 && hits[0].matched_note);
    assert_eq!(indexed(lib, "boiler"), 1);
}

#[test]
fn undoing_an_edit_restores_the_text_and_its_timestamp() {
    let t = TempLibrary::new();
    let lib = t.lib();
    let doc = seed(lib, Doc::new("Lease", &["Rent is due monthly."]));
    let added = add(lib, &doc, "Ask about the boiler");
    tick();
    let edited = edit(lib, &added.note.id, "Radiator fixed");
    assert!(edited.note.updated_at > added.note.updated_at);

    let undone = undo(lib, &edited.undo_id).unwrap();
    assert!(undone.skipped.is_empty(), "{:?}", undone.skipped);
    assert_eq!(notes(lib, &doc), [added.note], "the earlier text and `updatedAt`");
    assert_eq!((find(lib, "boiler").hits.len(), find(lib, "radiator").hits.len()), (1, 0));

    undo(lib, undone.receipt.undo_id.as_deref().unwrap()).unwrap();
    assert_eq!(notes(lib, &doc), [edited.note], "redo: the edit and its timestamp");
    assert_eq!((find(lib, "boiler").hits.len(), find(lib, "radiator").hits.len()), (0, 1));
}

#[test]
fn undoing_a_delete_restores_the_note_as_it_was() {
    let t = TempLibrary::new();
    let lib = t.lib();
    let doc = seed(lib, Doc::new("Lease", &["Rent is due monthly."]));
    let added = add(lib, &doc, "Ask about the boiler");
    tick();
    let edited = edit(lib, &added.note.id, "Radiator fixed").note;
    assert_ne!(edited.created_at, edited.updated_at);
    tick();
    let deleted = remove(lib, &edited.id);
    assert_eq!((notes(lib, &doc).len(), indexed(lib, "radiator")), (0, 0));

    let undone = undo(lib, deleted.undo_id.as_deref().unwrap()).unwrap();
    assert!(undone.skipped.is_empty(), "{:?}", undone.skipped);
    assert_eq!(notes(lib, &doc), [edited], "the same id, `createdAt` and `updatedAt`");
    assert_eq!(record(lib, &doc).note_count, 1);
    let hits = find(lib, "radiator").hits;
    assert!(hits.len() == 1 && hits[0].matched_note);
    assert_eq!(indexed(lib, "radiator"), 1);
}

#[test]
fn undoing_an_add_after_an_edit_skips_and_keeps_the_edit() {
    let t = TempLibrary::new();
    let lib = t.lib();
    let doc = seed(lib, Doc::new("Lease", &["Rent is due monthly."]));
    let added = add(lib, &doc, "Ask about the boiler");
    tick();
    let edited = edit(lib, &added.note.id, "Radiator fixed").note;

    let undone = undo(lib, &added.undo_id).unwrap();
    let skipped = Skipped { entity_kind: "documentNote".into(), entity_id: edited.id.clone(), field: "*".into() };
    assert_eq!(undone.skipped, [skipped]);
    assert_eq!(notes(lib, &doc), [edited], "the edit is not clobbered");
    assert_eq!(find(lib, "radiator").hits.len(), 1);
}

// ---------------------------------------------------------------------------
// Search and excerpts
// ---------------------------------------------------------------------------

#[test]
fn a_note_surfaces_its_document_with_an_excerpt_and_utf16_offsets() {
    let t = TempLibrary::new();
    let lib = t.lib();
    let invoice = seed(lib, Doc::new("Studio invoice", &["Invoice number INV-2026-0031, due 25 December."]));
    seed(lib, Doc::new("Studio lease", &["Rent is due monthly."]));
    add(lib, &invoice, EFT_NOTE);

    let res = find(lib, "EFT 99412");
    assert_eq!((hit_ids(&res), res.total), (vec![invoice.clone()], 1));
    let hit = &res.hits[0];
    assert!(hit.matched_note);
    assert_eq!(hit.page, None);
    assert!(hit.excerpt.contains(EFT_NOTE), "{}", hit.excerpt);
    assert_eq!(marked(hit), ["EFT", "99412"]);
    assert_eq!(hit.match_offsets, [(9, 12), (18, 23)]);
    assert_eq!(hit.document.note_count, 1);

    // One word from the title, one from the note.
    let res = find(lib, "studio 99412");
    assert_eq!(hit_ids(&res), std::slice::from_ref(&invoice));
    let hit = &res.hits[0];
    assert_eq!(hit.title_match_offsets.iter().map(|r| slice16(&hit.document.title, *r)).collect::<Vec<_>>(), ["Studio"]);
    assert!(hit.matched_note && hit.page.is_none());
    assert!(hit.excerpt.contains(EFT_NOTE), "{}", hit.excerpt);
    assert_eq!(marked(hit), ["99412"]);

    // A hit that owes nothing to a note says so.
    let res = find(lib, "invoice");
    assert!(!res.hits[0].matched_note && res.hits[0].page == Some(1));
}

/// As on pages, an identifier is one run of words: separators may differ, other words may not
/// come between (`EFT99412` does not find "EFT ref #99412").
#[test]
fn an_identifier_in_a_note_is_found_however_it_is_typed() {
    let t = TempLibrary::new();
    let lib = t.lib();
    let invoice = seed(lib, Doc::new("Studio invoice", &["Invoice number INV-2026-0031, due 25 December."]));
    add(lib, &invoice, "Paid via EFT #99412 on Dec 4");
    for q in ["EFT99412", "EFT-99412", "eft 99412", "EFT/99412"] {
        let res = find(lib, q);
        assert_eq!(hit_ids(&res), std::slice::from_ref(&invoice), "{q}");
        let hit = &res.hits[0];
        assert!(hit.matched_note && hit.page.is_none(), "{q}");
        assert_eq!(hit.excerpt, "Paid via EFT #99412 on Dec 4", "{q}");
        assert_eq!(marked(hit), ["EFT #99412"], "{q}");
    }
    assert!(find(lib, "EFT99413").hits.is_empty());
}

#[test]
fn turkish_spellings_find_a_note_and_highlight_the_original() {
    let t = TempLibrary::new();
    let lib = t.lib();
    let doc = seed(lib, Doc::new("Receipt", &["Total 450."]));
    let body = "Işık kliniği — ödeme onaylandı";
    add(lib, &doc, body);
    for (query, original) in [("isik", "Işık"), ("İsık", "Işık"), ("odeme", "ödeme"), ("onaylandi", "onaylandı")] {
        let res = find(lib, query);
        assert_eq!(hit_ids(&res), std::slice::from_ref(&doc), "{query}");
        let hit = &res.hits[0];
        assert!(hit.matched_note && hit.page.is_none(), "{query}");
        assert_eq!(hit.excerpt, body, "{query}");
        assert_eq!(marked(hit), [original], "{query}");
    }
    // The dash is three UTF-8 bytes and one UTF-16 unit: offsets count the latter.
    assert_eq!(find(lib, "odeme").hits[0].match_offsets, [(15, 20)]);
}

#[test]
fn a_matching_page_takes_precedence_over_a_matching_note() {
    let t = TempLibrary::new();
    let lib = t.lib();
    let doc = seed(lib, Doc::new("Bank letter", &["Cover sheet.", "Settled by EFT, reference 99412."]));
    add(lib, &doc, EFT_NOTE);
    let res = find(lib, "EFT 99412");
    assert_eq!(hit_ids(&res), std::slice::from_ref(&doc));
    let hit = &res.hits[0];
    assert_eq!((hit.page, hit.matched_note), (Some(2), false));
    assert_eq!(hit.excerpt, "Settled by EFT, reference 99412.");
    assert_eq!(marked(hit), ["EFT", "99412"]);
    // Only the note has this word.
    let hit = &find(lib, "paid").hits[0];
    assert_eq!((hit.page, hit.matched_note), (None, true));
}

#[test]
fn editing_or_deleting_a_note_updates_the_index_at_once() {
    let t = TempLibrary::new();
    let lib = t.lib();
    let doc = seed(lib, Doc::new("Lease", &["Rent is due monthly."]));
    let note = add(lib, &doc, "Ask about the boiler").note;
    let other = add(lib, &doc, "Meter read on arrival").note;
    assert_eq!((find(lib, "boiler").hits.len(), indexed(lib, "boiler")), (1, 1));

    edit(lib, &note.id, "Radiator fixed");
    assert_eq!((find(lib, "boiler").hits.len(), indexed(lib, "boiler")), (0, 0), "the old words stop matching");
    assert_eq!((find(lib, "radiator").hits.len(), indexed(lib, "radiator")), (1, 1));

    remove(lib, &note.id);
    assert_eq!((find(lib, "radiator").hits.len(), indexed(lib, "radiator")), (0, 0));
    let hits = find(lib, "meter").hits;
    assert!(hits.len() == 1 && hits[0].matched_note, "the other note is untouched");

    remove(lib, &other.id);
    assert_eq!((find(lib, "meter").hits.len(), indexed(lib, "meter")), (0, 0));
    let hits = find(lib, "lease").hits;
    assert!(hits.len() == 1 && !hits[0].matched_note, "the document is still found by its title");
}

#[test]
fn rebuild_keeps_notes_searchable() {
    let t = TempLibrary::new();
    let lib = t.lib();
    let doc = seed(lib, Doc::new("Studio invoice", &["Invoice number INV-2026-0031."]));
    add(lib, &doc, EFT_NOTE);
    lib.write(|c| Ok(c.execute_batch("INSERT INTO document_fts(document_fts) VALUES ('delete-all');")?)).unwrap();
    assert!(find(lib, "EFT 99412").hits.is_empty(), "the index is damaged");

    lib.write(|c| search::rebuild(c)).unwrap();
    let res = find(lib, "EFT 99412");
    assert_eq!(hit_ids(&res), std::slice::from_ref(&doc));
    assert!(res.hits[0].matched_note);
    assert_eq!(marked(&res.hits[0]), ["EFT", "99412"]);
    assert_eq!(notes(lib, &doc).len(), 1);
    lib.write(|c| Ok(c.execute_batch("INSERT INTO document_fts(document_fts) VALUES ('integrity-check');")?)).unwrap();
}

// ---------------------------------------------------------------------------
// Trash, restore and purge
// ---------------------------------------------------------------------------

#[test]
fn trash_hides_note_hits_from_the_library_and_restore_returns_them() {
    let t = TempLibrary::new();
    let lib = t.lib();
    let doc = seed(lib, Doc::new("Studio invoice", &["Invoice number INV-2026-0031."]));
    let note = add(lib, &doc, EFT_NOTE).note;
    let in_trash = || search_in(lib, "EFT 99412", Scope::Trash, Filters::default());

    catalog::trash_documents(lib, docs(&[&doc])).unwrap();
    assert_eq!(notes(lib, &doc), std::slice::from_ref(&note), "the notes stay with the trashed document");
    assert_eq!(record(lib, &doc).note_count, 1);
    let res = find(lib, "EFT 99412");
    assert_eq!((res.hits.len(), res.total), (0, 0));
    let res = in_trash();
    assert_eq!(hit_ids(&res), std::slice::from_ref(&doc));
    assert!(res.hits[0].matched_note && res.hits[0].excerpt.contains(EFT_NOTE));

    catalog::restore_documents(lib, docs(&[&doc])).unwrap();
    let res = find(lib, "EFT 99412");
    assert_eq!(hit_ids(&res), std::slice::from_ref(&doc));
    assert!(res.hits[0].matched_note);
    assert!(in_trash().hits.is_empty());
    assert_eq!(notes(lib, &doc), [note]);
}

#[test]
fn purge_removes_every_trace_of_a_documents_notes() {
    let t = TempLibrary::new();
    let lib = t.lib();
    let doc = seed(lib, Doc::new("Lease", &["Rent is due monthly."]));
    let kept_doc = seed(lib, Doc::new("Passport", &["Republic."]));
    // One note still there, one edited and then deleted, and another document's note.
    add(lib, &doc, "Deposit wired to Halden");
    let gone = add(lib, &doc, "Keycode 4471 for the lobby").note;
    edit(lib, &gone.id, "Keycode 9902 for the garage");
    remove(lib, &gone.id);
    let kept = add(lib, &kept_doc, "Renewal booked at the consulate");
    let note_changes = || count(lib, "SELECT count(*) FROM change WHERE entity_kind = 'documentNote'");
    assert_eq!(note_changes(), 5);

    catalog::trash_documents(lib, docs(&[&doc])).unwrap();
    assert_eq!(class(store::purge_documents(lib, docs(&[&kept_doc]))), "invalid", "only from the trash");
    assert_eq!(indexed(lib, "halden"), 1, "trashed, not yet purged");
    store::purge_documents(lib, docs(&[&doc])).unwrap();

    // Rows, index entries and history payloads, for the live note and the deleted one.
    assert_eq!(count(lib, "SELECT count(*) FROM document_note"), 1);
    assert_eq!(count(lib, "SELECT count(*) FROM document_search"), 1);
    assert_eq!(note_changes(), 1);
    assert_eq!(count(lib, &format!("SELECT count(*) FROM change WHERE entity_id = '{}'", kept.note.id)), 1);
    for word in ["Halden", "Keycode", "4471", "9902", "lobby", "garage"] {
        assert_eq!(indexed(lib, &word.to_lowercase()), 0, "{word} in document_fts");
        let like = format!("'%{word}%'");
        let left = count(
            lib,
            &format!(
                "SELECT (SELECT count(*) FROM document_note WHERE body LIKE {like})
                      + (SELECT count(*) FROM document_search WHERE notes LIKE {like})
                      + (SELECT count(*) FROM change WHERE coalesce(old_json, '') || coalesce(new_json, '') LIKE {like})"
            ),
        );
        assert_eq!(left, 0, "{word} left in the catalog");
        assert!(find(lib, word).hits.is_empty(), "{word}");
        assert!(search_in(lib, word, Scope::Trash, Filters::default()).hits.is_empty(), "{word}");
    }
    assert_eq!(class(catalog::list_notes(lib, &doc)), "notFound");

    // The other document's note and its history are untouched.
    assert_eq!(notes(lib, &kept_doc), std::slice::from_ref(&kept.note));
    assert!(find(lib, "consulate").hits[0].matched_note);
    assert!(undo(lib, &kept.undo_id).unwrap().skipped.is_empty());
    assert!(notes(lib, &kept_doc).is_empty());
}
