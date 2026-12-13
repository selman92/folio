//! Receipt OCR picks the script model. Needs the OCR models with the optional script models
//! (`node scripts/fetch-ocr-models.mjs`); `cargo test` builds `folio-worker` next to the tests.

mod extract_common;

use std::sync::{Arc, Mutex};

use extract_common::*;
use folio_core::contract::{FolioEvent, ParseReceiptRequest, ParsedReceipt, ReceiptProgress, ReceiptStage};
use folio_core::scan;

/// Parses `files` with AI off (a new library has no CLI consent), recording progress events.
fn parse(files: &[&str]) -> (ParsedReceipt, Vec<ReceiptProgress>) {
    let t = TempLibrary::new();
    let lib = t.lib();
    let events = Arc::new(Mutex::new(Vec::new()));
    let sink = events.clone();
    lib.set_event_sink(move |e| {
        if let FolioEvent::ReceiptProgress(p) = e {
            sink.lock().unwrap().push(p.clone());
        }
    });
    let paths = files.iter().map(|f| fixture(f).to_string_lossy().into_owned()).collect();
    let req = ParseReceiptRequest { paths, translate_to: None, source_language: None, request_id: Some("r1".into()) };
    let parsed = scan::parse_receipt(lib, req).unwrap();
    let events = events.lock().unwrap().clone();
    (parsed, events)
}

fn stages(events: &[ReceiptProgress]) -> Vec<(ReceiptStage, u32, Option<&str>)> {
    events.iter().map(|e| (e.stage.clone(), e.photo, e.script.as_deref())).collect()
}

#[test]
fn a_bulgarian_receipt_is_read_as_cyrillic() {
    let (parsed, events) = parse(&["receipt_bg.jpg"]);
    for word in ["ФАНТАСТИКО", "Хляб", "БЛАГОДАРИМ"] {
        assert!(parsed.raw_text.contains(word), "{word} missing from:\n{}", parsed.raw_text);
    }
    assert_eq!(
        stages(&events),
        [(ReceiptStage::Reading, 1, None), (ReceiptStage::Read, 1, Some("cyrillic")), (ReceiptStage::Local, 0, None)]
    );
    assert!(events[1].lines > 20 && events[1].preview.len() == 4, "{:?}", events[1]);
}

#[test]
fn latin_receipts_stay_latin_photo_by_photo() {
    let (parsed, events) = parse(&["IMG_4821.jpg", "IMG_4821.jpg"]);
    assert!(parsed.raw_text.contains("ISTANBUL STORE"), "{}", parsed.raw_text);
    assert_eq!(
        stages(&events),
        [
            (ReceiptStage::Reading, 1, None),
            (ReceiptStage::Read, 1, Some("latin")),
            (ReceiptStage::Reading, 2, None),
            (ReceiptStage::Read, 2, Some("latin")),
            (ReceiptStage::Local, 0, None),
        ]
    );
    assert!(events.iter().all(|e| e.request_id == "r1" && e.photos == 2));
}
