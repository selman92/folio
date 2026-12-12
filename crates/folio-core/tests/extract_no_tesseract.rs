//! Without an OCR engine a page is flagged, not failed, and earlier OCR text survives.
//! Its own test binary because it changes the process environment.

mod extract_common;

use extract_common::*;
use folio_core::extract::{FLAG_ENGINE, extract_revision};
use rusqlite::params;

#[test]
fn missing_tesseract_flags_the_page_and_keeps_earlier_text() {
    let t = TempLibrary::new();
    let lib = t.lib();
    let (_, rev) = seed(lib, "IMG_4821.jpg");
    extract_revision(lib, &rev).unwrap();
    let before = page(lib, &rev, 1).text;
    assert!(before.contains("ADA KAYA"));

    // SAFETY: the only test in this binary, and no other thread reads the environment now.
    unsafe { std::env::set_var("FOLIO_TESSERACT", t.dir.join("no-such-tesseract.exe")) };
    extract_revision(lib, &rev).unwrap();
    assert_eq!(page(lib, &rev, 1).text, before);
    let (fresh_doc, fresh) = seed(lib, "kira_sozlesmesi_tarama.png");
    extract_revision(lib, &fresh).unwrap();
    assert_eq!(page_count(lib, &fresh), Some(1));
    assert_eq!(page(lib, &fresh, 1).origin, "none");

    for r in [&rev, &fresh] {
        let flag: (String, u32, String) = lib
            .read(|c| {
                Ok(c.query_row(
                    "SELECT stage, ordinal, error_class FROM job WHERE revision_id = ?1 AND engine_version = ?2 AND state = 'failed'",
                    params![r, FLAG_ENGINE],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
                )?)
            })
            .unwrap();
        assert_eq!(flag, ("ocr".into(), 1, "unsupported".into()));
    }
    // Shown as "OCR unavailable" on the document; a recovery state, not a failed job.
    let rec = lib.read(|c| folio_core::db::load_documents(c, std::slice::from_ref(&fresh_doc))).unwrap().remove(0);
    assert_eq!(rec.flags, vec![folio_core::contract::DocumentFlag::OcrUnavailable]);
    assert_eq!(folio_core::store::library_status(lib).unwrap().failed_jobs, 0);

    // Once the engine is back, a re-run clears the flag.
    unsafe { std::env::remove_var("FOLIO_TESSERACT") };
    extract_revision(lib, &fresh).unwrap();
    assert!(page(lib, &fresh, 1).text.contains("depozito"));
    let left: i64 = lib
        .read(|c| Ok(c.query_row("SELECT count(*) FROM job WHERE revision_id = ?1", [&fresh], |r| r.get(0))?))
        .unwrap();
    assert_eq!(left, 0);
}
