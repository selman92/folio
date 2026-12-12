//! Without OCR models a page is flagged OCR-unavailable, not failed, and earlier OCR text
//! survives. Its own test binary because it changes the process environment.

mod extract_common;

use extract_common::*;
use folio_core::contract::DocumentFlag;
use folio_core::extract::extract_revision;

#[test]
fn missing_models_flag_the_page_and_keep_earlier_text() {
    let t = TempLibrary::new();
    let lib = t.lib();
    let (doc, rev) = seed(lib, "IMG_4821.jpg");
    extract_revision(lib, &rev).unwrap();
    let before = page(lib, &rev, 1).text;
    assert!(before.contains("ADA KAYA"));

    // An empty models directory: the worker inherits the variable.
    let empty = t.dir.join("no-models");
    std::fs::create_dir_all(&empty).unwrap();
    // SAFETY: the only test in this binary, and no other thread reads the environment now.
    unsafe { std::env::set_var("FOLIO_OCR_MODELS", &empty) };
    extract_revision(lib, &rev).unwrap();
    assert_eq!(page(lib, &rev, 1).text, before);
    assert_eq!(flags(lib, &doc), vec![DocumentFlag::OcrUnavailable]);

    let (fresh_doc, fresh) = seed(lib, "kira_sozlesmesi_tarama.png");
    extract_revision(lib, &fresh).unwrap();
    assert_eq!(page_count(lib, &fresh), Some(1));
    assert_eq!(page(lib, &fresh, 1).origin, "none");
    assert_eq!(flags(lib, &fresh_doc), vec![DocumentFlag::OcrUnavailable]);

    // Once the models are back, a re-run reads the page and clears the flag.
    unsafe { std::env::remove_var("FOLIO_OCR_MODELS") };
    extract_revision(lib, &fresh).unwrap();
    assert!(page(lib, &fresh, 1).text.contains("depozito"));
    assert!(flags(lib, &fresh_doc).is_empty());
}
