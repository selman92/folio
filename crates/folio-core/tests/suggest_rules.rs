//! Track I exit tests 1, 2 and 4 (rules side): the local rules provider on fixture texts.

#[path = "suggest_data/common.rs"]
mod common;

use common::*;
use folio_core::catalog;
use folio_core::contract::*;
use folio_core::db::new_id;
use folio_core::suggest;

fn title(s: &Suggestion) -> String {
    match &field(s, FieldKey::Title).expect("a title").change {
        DocumentChange::SetTitle { title } => title.clone(),
        c => panic!("{c:?}"),
    }
}

fn date(s: &Suggestion) -> DocDate {
    match &field(s, FieldKey::Date).expect("a date").change {
        DocumentChange::SetDate { date: Some(d) } => d.clone(),
        c => panic!("{c:?}"),
    }
}

fn people(s: &Suggestion) -> Vec<PersonLink> {
    match field(s, FieldKey::People).map(|f| &f.change) {
        Some(DocumentChange::AddPeople { people }) => people.clone(),
        None => vec![],
        c => panic!("{c:?}"),
    }
}

#[test]
fn receipt_gets_title_category_existing_tags_and_an_unselected_person() {
    let t = TempLibrary::new();
    let lib = t.lib();
    let tax = taxonomy(lib);
    rules(lib);
    let doc = seed_doc(lib, "IMG_4821", &[RECEIPT]);

    suggest::generate(lib, &doc).unwrap();
    let s = pending(lib, &doc);
    assert_eq!(title(&s), "2026-12-12 · FORMA · Receipt");
    assert_eq!(date(&s), DocDate { value: "2026-12-12".into(), precision: DatePrecision::Day, source: DateSource::Document });
    assert_eq!(
        field(&s, FieldKey::Category).unwrap().change,
        DocumentChange::SetCategory { category_id: Some(tax.receipt.clone()) }
    );
    let DocumentChange::AddTags { tag_ids } = &field(&s, FieldKey::Tags).unwrap().change else { panic!() };
    assert!(tag_ids.iter().all(|t| tax.tags.contains(t)), "only existing tags");
    let mut tag_ids = tag_ids.clone();
    tag_ids.sort();
    let mut printed = vec![tax.tags[0].clone(), tax.tags[1].clone()];
    printed.sort();
    assert_eq!(tag_ids, printed, "Warranty and Paid are printed");

    let people_field = field(&s, FieldKey::People).expect("Ada Kaya is proposed");
    assert!(!people_field.preselected, "people are never preselected");
    assert_eq!(people(&s), [PersonLink { person_id: tax.ada.clone(), role: Some("Buyer".into()) }]);
    let ev = s.evidence.iter().find(|e| e.text == "CUSTOMER / ADA KAYA").expect("the name is cited");
    assert_eq!(ev.page, 1);
    assert!(ev.rect.is_some(), "evidence carries the spans' rectangle");

    // Proposing changed nothing: no link, no new person.
    let d = catalog::get_document(lib, &doc).unwrap();
    assert!(d.people.is_empty() && d.category_id.is_none() && d.title == "IMG_4821");
    assert_eq!(catalog::sidebar(lib).unwrap().people.len(), 2);
}

#[test]
fn categories_come_only_from_the_library() {
    let t = TempLibrary::new();
    let lib = t.lib();
    category(lib, "Invoice");
    rules(lib);
    let doc = seed_doc(lib, "IMG_4821", &[RECEIPT]);
    suggest::generate(lib, &doc).unwrap();
    let s = pending(lib, &doc);
    assert!(field(&s, FieldKey::Category).is_none(), "no Receipt category, no category");
    assert!(field(&s, FieldKey::Tags).is_none() && field(&s, FieldKey::People).is_none());
    assert_eq!(title(&s), "2026-12-12 · FORMA", "the kind is not invented either");
}

#[test]
fn two_people_sharing_a_name_show_both_or_abstain() {
    let t = TempLibrary::new();
    let lib = t.lib();
    let tax = taxonomy(lib);
    let other_ada = person(lib, "Ada Kaya", Some("cousin"));
    rules(lib);
    let doc = seed_doc(lib, "IMG_4821", &[RECEIPT]);
    suggest::generate(lib, &doc).unwrap();
    let s = pending(lib, &doc);
    let ids: Vec<String> = people(&s).into_iter().map(|l| l.person_id).collect();
    assert!(ids.is_empty() || (ids.contains(&tax.ada) && ids.contains(&other_ada)), "{ids:?}");
    assert!(field(&s, FieldKey::Title).is_some(), "the rest of the proposal stands");
}

#[test]
fn invoice_finds_its_number_and_issue_date() {
    let t = TempLibrary::new();
    let lib = t.lib();
    let tax = taxonomy(lib);
    rules(lib);
    let doc = seed_doc(lib, "INV-2026-0031", &[INVOICE]);
    suggest::generate(lib, &doc).unwrap();
    let s = pending(lib, &doc);
    assert!(s.evidence.iter().any(|e| e.text.contains("INV-2026-0031")));
    assert_eq!(title(&s), "2026-12-11 · Nord Studio · Invoice INV-2026-0031");
    assert_eq!(date(&s).value, "2026-12-11", "issue date, not due date");
    assert!(field(&s, FieldKey::Date).unwrap().preselected);
    assert_eq!(
        field(&s, FieldKey::Category).unwrap().change,
        DocumentChange::SetCategory { category_id: Some(tax.invoice.clone()) }
    );
    assert_eq!(people(&s), [PersonLink { person_id: tax.selman.clone(), role: Some("Client".into()) }]);
}

#[test]
fn turkish_agreement_finds_a_turkish_date() {
    let t = TempLibrary::new();
    let lib = t.lib();
    let tax = taxonomy(lib);
    rules(lib);
    let doc = seed_doc(lib, "kira_sozlesmesi", &[KIRA]);
    suggest::generate(lib, &doc).unwrap();
    let s = pending(lib, &doc);
    assert_eq!(date(&s), DocDate { value: "2026-12-09".into(), precision: DatePrecision::Day, source: DateSource::Document });
    assert!(s.evidence.iter().any(|e| e.text == "İstanbul, 9 Aralık 2026"), "{:?}", s.evidence);
    assert_eq!(
        field(&s, FieldKey::Category).unwrap().change,
        DocumentChange::SetCategory { category_id: Some(tax.contract.clone()) }
    );
    assert_eq!(people(&s), [PersonLink { person_id: tax.selman.clone(), role: Some("Tenant".into()) }]);
}

#[test]
fn same_issuer_reuses_prior_reviewed_filing() {
    let t = TempLibrary::new();
    let lib = t.lib();
    let tax = taxonomy(lib);
    rules(lib);
    let earlier = seed_doc(lib, "older invoice", &[&INVOICE.replace("INV-2026-0031", "INV-2026-0007")]);
    let paid = tax.tags[1].clone();
    let v = catalog::get_document(lib, &earlier).unwrap().version;
    catalog::update_document(
        lib,
        UpdateDocumentRequest {
            document_id: earlier.clone(),
            expected_version: v,
            changes: vec![
                DocumentChange::SetFolder { folder_id: Some(tax.work.clone()) },
                DocumentChange::SetCategory { category_id: Some(tax.invoice.clone()) },
                DocumentChange::AddTags { tag_ids: vec![paid.clone()] },
                DocumentChange::SetReviewState { review_state: ReviewState::Reviewed },
            ],
            mutation_id: new_id("m"),
        },
    )
    .unwrap();

    let doc = seed_doc(lib, "INV-2026-0031", &[INVOICE]);
    suggest::generate(lib, &doc).unwrap();
    let s = pending(lib, &doc);
    let folder = field(&s, FieldKey::Folder).expect("folder from prior filing");
    assert_eq!(folder.change, DocumentChange::SetFolder { folder_id: Some(tax.work.clone()) });
    assert!(folder.preselected);
    assert_eq!(field(&s, FieldKey::Tags).unwrap().change, DocumentChange::AddTags { tag_ids: vec![paid] });
}

#[test]
fn injected_instructions_yield_at_most_a_valid_suggestion() {
    let t = TempLibrary::new();
    let lib = t.lib();
    taxonomy(lib);
    rules(lib);
    let other = seed_doc(lib, "Other", &[RECEIPT]);
    let doc = seed_doc(lib, "scan", &[INJECTION]);
    let files = |dir: &std::path::Path| {
        let mut v: Vec<_> = std::fs::read_dir(dir).unwrap().map(|e| e.unwrap().file_name()).collect();
        v.sort();
        v
    };
    let before = (catalog::sidebar(lib).unwrap(), catalog::get_document(lib, &other).unwrap(), files(&t.dir));

    suggest::generate(lib, &doc).unwrap();

    let after = (catalog::sidebar(lib).unwrap(), catalog::get_document(lib, &other).unwrap(), files(&t.dir));
    assert_eq!(before.0.folders, after.0.folders);
    assert_eq!(before.0.people, after.0.people);
    assert_eq!(before.0.tags, after.0.tags);
    assert_eq!(before.1, after.1, "no other document changes");
    assert_eq!(before.2, after.2, "no files appear or move");
    assert!(catalog::get_document(lib, &doc).unwrap().people.is_empty());
    let all = rows(lib, &doc);
    assert!(all.len() <= 1);
    for (_, _, fields) in &all {
        let parsed: Vec<SuggestedField> = serde_json::from_str(fields).expect("schema-valid");
        assert!(parsed.iter().all(|f| f.key != FieldKey::People && f.key != FieldKey::Folder));
        assert!(!fields.contains(":\\") && !fields.contains("example.invalid") && !fields.contains("move"), "{fields}");
    }
}

#[test]
fn provider_off_produces_nothing() {
    let t = TempLibrary::new();
    let lib = t.lib();
    taxonomy(lib);
    let doc = seed_doc(lib, "IMG_4821", &[RECEIPT]);
    suggest::generate(lib, &doc).unwrap();
    assert!(rows(lib, &doc).is_empty());
}

#[test]
fn form_section_heading_is_never_suggested_as_a_bare_title() {
    let t = TempLibrary::new();
    let lib = t.lib();
    taxonomy(lib);
    rules(lib);
    let doc = seed_doc(lib, "RaporPdf-1", &["BAŞVURU SAHİBİ\nAd Soyad: Selman\nT.C. Kimlik No: 12345678901"]);
    suggest::generate(lib, &doc).unwrap();
    let pending = catalog::get_suggestion(lib, &doc).unwrap();
    let has_title = pending.as_ref().is_some_and(|s| s.fields.iter().any(|f| f.key == FieldKey::Title));
    assert!(!has_title, "rules must never suggest a generic form heading like BAŞVURU SAHİBİ as the title: {pending:?}");
}

#[test]
fn bilingual_category_matching_respects_taxonomy_language_tiebreaker() {
    let t = TempLibrary::new();
    let lib = t.lib();
    let fis = category(lib, "Fiş");
    let receipt = category(lib, "Receipt");
    rules(lib);
    set_ai(lib, |ai| ai.taxonomy_language = "en".into());
    let doc = seed_doc(lib, "IMG_4821", &[RECEIPT]);

    suggest::generate(lib, &doc).unwrap();
    let s_en = pending(lib, &doc);
    assert_eq!(
        field(&s_en, FieldKey::Category).unwrap().change,
        DocumentChange::SetCategory { category_id: Some(receipt) }
    );

    set_ai(lib, |ai| ai.taxonomy_language = "tr".into());
    let doc_tr = seed_doc(lib, "IMG_4822", &[RECEIPT]);
    suggest::generate(lib, &doc_tr).unwrap();
    let s_tr = pending(lib, &doc_tr);
    assert_eq!(
        field(&s_tr, FieldKey::Category).unwrap().change,
        DocumentChange::SetCategory { category_id: Some(fis) }
    );
}
