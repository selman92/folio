//! Track I exit tests 7 and 8: skipped proposals stay away, edits supersede, review applies
//! and undoes; `request_suggestion` runs through the job queue.

#[path = "suggest_data/common.rs"]
mod common;

use common::*;
use folio_core::catalog::{self, undo};
use folio_core::contract::*;
use folio_core::db::{Library, new_id};
use folio_core::{jobs, suggest};

fn review(lib: &Library, s: &Suggestion, accepted_keys: Vec<FieldKey>, mark_reviewed: bool) -> UpdateOutcome {
    catalog::review_suggestion(
        lib,
        ReviewSuggestionRequest {
            suggestion_id: s.id.clone(),
            expected_version: s.document_version,
            accepted_keys,
            edits: vec![],
            mark_reviewed,
            mutation_id: new_id("m"),
        },
    )
    .unwrap()
}

fn edit(lib: &Library, doc: &str, change: DocumentChange) {
    let v = catalog::get_document(lib, doc).unwrap().version;
    catalog::update_document(
        lib,
        UpdateDocumentRequest { document_id: doc.into(), expected_version: v, changes: vec![change], mutation_id: new_id("m") },
    )
    .unwrap();
}

#[test]
fn a_skipped_proposal_does_not_come_back_unchanged() {
    let mut t = TempLibrary::new();
    taxonomy(t.lib());
    rules(t.lib());
    let doc = seed_doc(t.lib(), "IMG_4821", &[RECEIPT]);
    suggest::generate(t.lib(), &doc).unwrap();
    let s = pending(t.lib(), &doc);
    review(t.lib(), &s, vec![], false);

    suggest::generate(t.lib(), &doc).unwrap();
    assert!(catalog::get_suggestion(t.lib(), &doc).unwrap().is_none());

    // Not after a restart either.
    t.reopen();
    suggest::generate(t.lib(), &doc).unwrap();
    assert!(catalog::get_suggestion(t.lib(), &doc).unwrap().is_none());

    // Nor after an unrelated edit: the proposal would be identical.
    edit(t.lib(), &doc, DocumentChange::SetStarred { starred: true });
    suggest::generate(t.lib(), &doc).unwrap();
    assert!(catalog::get_suggestion(t.lib(), &doc).unwrap().is_none());
    let states: Vec<String> = rows(t.lib(), &doc).into_iter().map(|r| r.1).collect();
    assert_eq!(states, ["skipped"]);
}

#[test]
fn an_edit_supersedes_the_old_proposal() {
    let t = TempLibrary::new();
    let lib = t.lib();
    taxonomy(lib);
    rules(lib);
    let doc = seed_doc(lib, "IMG_4821", &[RECEIPT]);
    suggest::generate(lib, &doc).unwrap();
    let old = pending(lib, &doc);

    edit(lib, &doc, DocumentChange::SetTitle { title: "Desk".into() });
    suggest::generate(lib, &doc).unwrap();
    let new = pending(lib, &doc);
    assert_ne!(new.id, old.id);
    assert_eq!(new.document_version, catalog::get_document(lib, &doc).unwrap().version);
    let states: Vec<String> = rows(lib, &doc).into_iter().map(|r| r.1).collect();
    assert_eq!(states, ["stale", "pending"]);
    assert!(review_err(lib, &old).contains("stale"), "the superseded proposal cannot be applied");
}

fn review_err(lib: &Library, s: &Suggestion) -> String {
    catalog::review_suggestion(
        lib,
        ReviewSuggestionRequest {
            suggestion_id: s.id.clone(),
            expected_version: s.document_version,
            accepted_keys: vec![FieldKey::Title],
            edits: vec![],
            mark_reviewed: true,
            mutation_id: new_id("m"),
        },
    )
    .unwrap_err()
    .to_string()
}

#[test]
fn review_applies_accepted_fields_and_undoes() {
    let t = TempLibrary::new();
    let lib = t.lib();
    let tax = taxonomy(lib);
    rules(lib);
    let doc = seed_doc(lib, "IMG_4821", &[RECEIPT]);
    suggest::generate(lib, &doc).unwrap();
    let s = pending(lib, &doc);
    let before = catalog::get_document(lib, &doc).unwrap();

    // Accept what is preselected: People is not, so nobody is linked.
    let keys: Vec<FieldKey> = s.fields.iter().filter(|f| f.preselected).map(|f| f.key.clone()).collect();
    assert!(keys.contains(&FieldKey::Title) && keys.contains(&FieldKey::Date) && !keys.contains(&FieldKey::People));
    let UpdateOutcome::Updated { document, undo_id } = review(lib, &s, keys, true) else { panic!("conflict") };
    assert_eq!(document.title, "2026-12-12 · FORMA · Receipt");
    assert_eq!(document.date.as_ref().unwrap().value, "2026-12-12");
    assert_eq!(document.review_state, ReviewState::Reviewed);
    assert!(document.people.is_empty(), "no unconfirmed person link");

    undo(lib, &undo_id).unwrap();
    let mut restored = catalog::get_document(lib, &doc).unwrap();
    restored.version = before.version;
    assert_eq!(restored, before);

    // Linking Ada takes an explicit People acceptance.
    suggest::generate(lib, &doc).unwrap();
    let s = pending(lib, &doc);
    let UpdateOutcome::Updated { document, .. } = review(lib, &s, vec![FieldKey::People], false) else { panic!() };
    assert_eq!(document.people, [PersonLink { person_id: tax.ada, role: Some("Buyer".into()) }]);
}

#[test]
fn request_suggestion_runs_through_the_job_queue() {
    let t = TempLibrary::new();
    let lib = t.lib();
    taxonomy(lib);
    rules(lib);
    let doc = seed_doc(lib, "INV-2026-0031", &[INVOICE]);
    suggest::request_suggestion(lib, &doc).unwrap();
    assert!(jobs::run_next(lib).unwrap());
    assert!(catalog::get_suggestion(lib, &doc).unwrap().is_some());
    suggest::request_suggestion(lib, &doc).unwrap();
    assert!(!jobs::run_next(lib).unwrap(), "same version: nothing to redo");
}

#[test]
fn empty_text_emits_diagnostic_detail_and_allows_retry() {
    use std::sync::{Arc, Mutex};

    let t = TempLibrary::new();
    let lib = t.lib();
    taxonomy(lib);
    rules(lib);
    let doc = seed_doc(lib, "Blank scan", &[""]);

    let events: Arc<Mutex<Vec<DocumentStageEvent>>> = Arc::new(Mutex::new(Vec::new()));
    let sink = Arc::clone(&events);
    lib.set_event_sink(move |e| {
        if let FolioEvent::DocumentStage(ev) = e {
            sink.lock().unwrap().push(ev.clone());
        }
    });

    suggest::request_suggestion(lib, &doc).unwrap();
    assert!(jobs::run_next(lib).unwrap());
    assert!(catalog::get_suggestion(lib, &doc).unwrap().is_none());

    {
        let evs = events.lock().unwrap();
        let done = evs.iter().find(|e| e.stage == JobStage::Suggest && e.state == DocumentStageState::Done).unwrap();
        assert!(done.detail.as_deref().is_some_and(|d| d.contains("No readable text")), "{:?}", done.detail);
    }

    // Because no pending suggestion exists, clicking Suggest again re-queues the job.
    suggest::request_suggestion(lib, &doc).unwrap();
    assert!(jobs::run_next(lib).unwrap(), "manual retry re-runs when no pending suggestion exists");
}
