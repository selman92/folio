//! Plan §11 "Recommended first build", headless: a scanned two-page lease with an unhelpful
//! name is imported, found by "security deposit" on page 2 with highlight boxes, linked to
//! two tenants, survives a restart, and a backup restored into a clean directory answers the
//! same search.

mod e2e_common;

use e2e_common::*;
use folio_core::contract::{
    BackupRequest, DocumentChange, DuplicatePolicy, GetPageRequest, PersonInput, PersonLink, RestoreRequest,
    ScaleBucket, UpdateDocumentRequest, UpdateOutcome,
};
use folio_core::db::{Library, new_id};
use folio_core::{backup, catalog, extract};

const PASSPHRASE: &str = "correct horse battery staple";

/// The search finds the lease on page 2 and the tenants are linked.
fn assert_demo_holds(lib: &Library, doc: &str, people: &[String]) {
    let res = search(lib, "security deposit");
    let hit = res.hits.first().unwrap_or_else(|| panic!("no hits for \"security deposit\": {res:?}"));
    assert_eq!(hit.document.id, doc, "the lease is the first hit");
    assert_eq!(hit.page, Some(2), "best page is page 2");
    assert_eq!(hit.document.original_filename, "lease_scanned.pdf");
    // Links come back in link-key order, not the order they were added.
    let mut linked: Vec<&str> = hit.document.people.iter().map(|p| p.person_id.as_str()).collect();
    let mut expected: Vec<&str> = people.iter().map(String::as_str).collect();
    linked.sort();
    expected.sort();
    assert_eq!(linked, expected);
    assert!(hit.document.people.iter().all(|p| p.role.as_deref() == Some("Tenant")));

    let view = extract::get_page(
        lib,
        GetPageRequest {
            revision_id: hit.document.revision_id.clone(),
            page: 2,
            scale: ScaleBucket::X1,
            highlight: Some("security deposit".into()),
        },
    )
    .unwrap();
    assert!(!view.highlights.is_empty(), "page 2 has highlight rectangles");
    assert!(view.highlights.iter().all(|r| (0.0..=1.0).contains(&r.x) && (0.0..=1.0).contains(&r.y) && r.w > 0.0 && r.h > 0.0));
}

#[test]
fn first_build_demonstration() {
    let tmp = TempDir::new("demo");
    let lib_dir = tmp.path("library");

    // Import the scan (no text layer, unhelpful name) and run the real pipeline.
    let (doc, people) = {
        let lib = open(&lib_dir);
        let receipt = import(&lib, &[fixture("lease_scanned.pdf")], DuplicatePolicy::Skip);
        assert_eq!(receipt.document_ids.len(), 1);
        let doc = receipt.document_ids[0].clone();
        let ran = drain(&lib);
        let record = catalog::get_document(&lib, &doc).unwrap();
        println!("jobs run: {ran}; pages: {}; flags: {:?}", record.page_count, record.flags);
        assert_eq!(record.page_count, 2);
        assert!(record.flags.is_empty(), "no recovery state after OCR: {:?}", record.flags);

        // Link two people as tenants.
        let people: Vec<String> = ["Selman Kaya", "Ada Kaya"]
            .iter()
            .map(|name| {
                catalog::save_person(&lib, PersonInput { id: None, name: (*name).into(), note: None, aliases: vec![] }).unwrap().id
            })
            .collect();
        let outcome = catalog::update_document(
            &lib,
            UpdateDocumentRequest {
                document_id: doc.clone(),
                expected_version: record.version,
                changes: vec![DocumentChange::AddPeople {
                    people: people.iter().map(|p| PersonLink { person_id: p.clone(), role: Some("Tenant".into()) }).collect(),
                }],
                mutation_id: new_id("m"),
            },
        )
        .unwrap();
        assert!(matches!(outcome, UpdateOutcome::Updated { .. }), "{outcome:?}");
        assert_demo_holds(&lib, &doc, &people);
        (doc, people)
    }; // library closed

    // Restart: reopen and repeat.
    let lib = open(&lib_dir);
    assert_demo_holds(&lib, &doc, &people);

    // Back up, restore into a clean directory, repeat there.
    let backups = tmp.path("backups");
    std::fs::create_dir_all(&backups).unwrap();
    let receipt = backup::backup_now(&lib, BackupRequest { destination_dir: backups.to_string_lossy().into(), passphrase: PASSPHRASE.into() }).unwrap();
    assert!(receipt.verified);
    assert_eq!(receipt.documents, 1);
    drop(lib);

    let target = tmp.path("restored");
    std::fs::create_dir_all(&target).unwrap();
    let restored = backup::restore_backup(RestoreRequest {
        archive_path: receipt.path.clone(),
        target_dir: target.to_string_lossy().into(),
        passphrase: PASSPHRASE.into(),
    })
    .unwrap();
    assert!(restored.verified);
    assert_eq!(restored.documents, 1);
    let lib = open(std::path::Path::new(&restored.library_dir));
    assert_demo_holds(&lib, &doc, &people);
}
