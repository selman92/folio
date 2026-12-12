//! Track B exit tests against the fixture corpus. Needs PDFium (`node scripts/fetch-pdfium.mjs`)
//! and the OCR models (`node scripts/fetch-ocr-models.mjs`). Timings print with `--nocapture`.

mod extract_common;

use std::time::{Duration, Instant};

use extract_common::*;
use folio_core::contract::{DocumentFlag, GetPageRequest, ScaleBucket};
use folio_core::extract::{extract_revision, extract_revision_with_password, get_page, render_page, render_page_with_password};
use rusqlite::params;

fn get(lib: &folio_core::db::Library, rev: &str, page: u32, highlight: Option<&str>) -> folio_core::contract::PageView {
    get_page(lib, GetPageRequest { revision_id: rev.into(), page, scale: ScaleBucket::X1, highlight: highlight.map(Into::into) })
        .unwrap()
}

#[test]
fn searchable_lease_has_native_text_boxes_and_highlights() {
    let t = TempLibrary::new();
    let lib = t.lib();
    let (doc, rev) = seed(lib, "lease_scan_final_v2.pdf");
    let start = Instant::now();
    extract_revision(lib, &rev).unwrap();
    println!("timing: native extraction lease_scan_final_v2.pdf, 2 pages: {:?}", start.elapsed());

    assert_eq!(page_count(lib, &rev), Some(2));
    assert!(flags(lib, &doc).is_empty());
    assert!(get(lib, &rev, 1, None).text.is_none(), "a PDF page is shown as its image");
    let p1 = page(lib, &rev, 1);
    assert!(squash(&p1.text).contains("The term begins on 1 January 2027 and ends on 31 December 2027."));
    let p2 = page(lib, &rev, 2);
    assert_eq!(p2.origin, "native");
    let p2_text = squash(&p2.text);
    for snippet in [
        "The security deposit equals one month of rent. The landlord will return it within 14 days of handover after inspection.",
        "Tenant 1: Selman Kaya",
        "Tenant 2: Ada Kaya",
    ] {
        assert!(p2_text.contains(snippet), "page 2 lacks {snippet:?}:\n{p2_text}");
    }

    let view = get(lib, &rev, 2, Some("security deposit"));
    assert!((view.width - 594.96).abs() < 0.01 && (view.height - 841.92).abs() < 0.01, "A4, got {}x{}", view.width, view.height);
    assert!(view.text_boxes.len() > 50);
    assert!(view.highlights.len() >= 3, "three mentions on page 2, got {:?}", view.highlights);
    for r in view.text_boxes.iter().map(|b| &b.rect).chain(&view.highlights) {
        assert!(r.x >= 0.0 && r.y >= 0.0 && r.w > 0.0 && r.h > 0.0 && r.x + r.w <= 1.0 && r.y + r.h <= 1.0, "{r:?}");
    }
    // Every highlight covers the boxes of the words it marks.
    let security: Vec<_> = view.text_boxes.iter().filter(|b| b.text.eq_ignore_ascii_case("security")).collect();
    assert!(!security.is_empty());
    for b in security {
        assert!(view.highlights.iter().any(|h| h.x <= b.rect.x + 1e-9 && h.y <= b.rect.y + 1e-9 && h.x + h.w >= b.rect.x + b.rect.w - 1e-9));
    }
    // Reading order: "security" precedes "deposit" in the first highlight's line.
    assert!(view.text_boxes.iter().position(|b| b.text == "security").unwrap() < view.text_boxes.iter().position(|b| b.text == "deposit").unwrap());
    assert!(get(lib, &rev, 1, Some("security deposit")).highlights.len() >= 1);
    assert!(get(lib, &rev, 2, Some("nowhere-in-this-page")).highlights.is_empty());
}

#[test]
fn scanned_lease_is_ocred_with_boxes_and_confidence() {
    let t = TempLibrary::new();
    let lib = t.lib();
    let (doc, rev) = seed(lib, "lease_scanned.pdf");
    let start = Instant::now();
    extract_revision(lib, &rev).unwrap();
    println!("timing: OCR lease_scanned.pdf, 2 pages: {:?}", start.elapsed());

    assert_eq!(page_count(lib, &rev), Some(2));
    assert!(flags(lib, &doc).is_empty(), "{:?}", flags(lib, &doc));
    let p2 = page(lib, &rev, 2);
    assert_eq!(p2.origin, "ocr");
    assert!(p2.confidence.unwrap() > 0.8, "confidence {:?}", p2.confidence);
    let lower = squash(&p2.text).to_lowercase();
    assert!(lower.contains("security deposit"), "{lower}");
    let (missed, total) = missed_snippets(lib, &rev, "lease_scanned.pdf");
    println!("accuracy: lease_scanned.pdf {}/{total} manifest snippets, missed {missed:?}", total - missed.len());
    assert!(missed.is_empty());

    let (ocr_spans, with_conf): (i64, i64) = lib
        .read(|c| {
            Ok(c.query_row(
                "SELECT count(*), count(confidence) FROM text_span WHERE page_id = ?1 AND origin = 'ocr' AND x IS NOT NULL",
                [p2.id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )?)
        })
        .unwrap();
    assert!(ocr_spans > 50 && with_conf == ocr_spans);
    let view = get(lib, &rev, 2, Some("security deposit"));
    assert!(view.highlights.len() >= 3, "three mentions on page 2: {:?}", view.highlights);
    assert!(view.highlights.iter().all(|r| r.x >= 0.0 && r.y >= 0.0 && r.w > 0.0 && r.h > 0.0 && r.x + r.w <= 1.0 && r.y + r.h <= 1.0));
    // Word boxes come from the recogniser's time steps: one per word, left to right, and
    // a word's box is narrower than its line.
    let words: Vec<_> = view.text_boxes.iter().filter(|b| b.text == "security" || b.text == "deposit").collect();
    assert!(words.len() >= 4);
    for pair in view.text_boxes.windows(2).filter(|p| p[0].text == "security" && p[1].text == "deposit") {
        let (a, b) = (&pair[0].rect, &pair[1].rect);
        assert!(a.x + a.w <= b.x + 0.01 && a.w < 0.2 && b.w < 0.2, "{a:?} {b:?}");
        assert!((a.y - b.y).abs() < 0.01);
    }
}

#[test]
fn photos_and_turkish_scans_are_ocred() {
    let t = TempLibrary::new();
    let lib = t.lib();
    let (doc, receipt) = seed(lib, "IMG_4821.jpg");
    let start = Instant::now();
    extract_revision(lib, &receipt).unwrap();
    println!("timing: OCR IMG_4821.jpg, 1 page: {:?}", start.elapsed());
    assert_eq!(page_count(lib, &receipt), Some(1));
    assert!(flags(lib, &doc).is_empty());
    let p = page(lib, &receipt, 1);
    println!("receipt text:\n{}", p.text);
    assert!(p.text.contains("ADA KAYA") && p.text.contains("650.00"), "{}", p.text);
    assert_eq!(p.origin, "ocr");
    let (missed, total) = missed_snippets(lib, &receipt, "IMG_4821.jpg");
    println!("accuracy: IMG_4821.jpg {}/{total} manifest snippets, missed {missed:?}", total - missed.len());
    assert!(missed.is_empty());

    let (_, kira) = seed(lib, "kira_sozlesmesi_tarama.png");
    let start = Instant::now();
    extract_revision(lib, &kira).unwrap();
    println!("timing: OCR kira_sozlesmesi_tarama.png, 1 page: {:?}", start.elapsed());
    let p = page(lib, &kira, 1);
    println!("kira text:\n{}", p.text);
    assert!(p.text.contains("İstanbul") && p.text.contains("depozito"), "{}", p.text);
    // The dotted and dotless I words of the manifest (KİRA, Işık, İstanbul, Aylık), folded
    // as the manifest prescribes for OCR files.
    let (missed, total) = missed_snippets(lib, &kira, "kira_sozlesmesi_tarama.png");
    println!("accuracy: kira_sozlesmesi_tarama.png {}/{total} manifest snippets, missed {missed:?}", total - missed.len());
    assert!(missed.is_empty());
    assert!(p.text.contains("KİRA SÖZLEŞMESİ") && p.text.contains("Aylık kira bedeli"), "{}", p.text);
    // Highlights fold Turkish İ/ı like search does.
    assert!(!get(lib, &kira, 1, Some("istanbul")).highlights.is_empty());
    assert!(!get(lib, &kira, 1, Some("ISIK SOKAK")).highlights.is_empty());
}
#[test]
fn legacy_encoded_text_decodes_like_utf8() {
    let t = TempLibrary::new();
    let lib = t.lib();
    let (_, utf8) = seed(lib, "notes.txt");
    let (_, cp1254) = seed(lib, "notes_cp1254.txt");
    let (_, md) = seed(lib, "notes.md");
    let start = Instant::now();
    extract_revision(lib, &utf8).unwrap();
    println!("timing: worker start-up plus a small text file: {:?}", start.elapsed());
    extract_revision(lib, &cp1254).unwrap();
    extract_revision(lib, &md).unwrap();

    let a = page(lib, &utf8, 1).text;
    assert_eq!(a, page(lib, &cp1254, 1).text);
    assert!(a.contains("Kombi bakımı Çarşamba günü; teknisyen Güneş Bey arayacak."));
    // Markdown is stored as text: the script line is data, never run or rendered.
    let m = page(lib, &md, 1);
    assert!(m.text.contains("<script") && m.text.contains("| Bulaşık makinesi | Arçelik bayi | 2029-03 |"));
    let view = get(lib, &md, 1, None);
    assert_eq!((view.width, view.height, view.text_boxes.len()), (0.0, 0.0, 0));
    // No page image exists for text, so the reader gets the text itself.
    assert_eq!(view.text.as_deref(), Some(m.text.as_str()));
    assert!(render_page(lib, &md, 1, ScaleBucket::Thumb).is_err());
}

/// A minimal PDF with one page of the given MediaBox; PDFium rebuilds the missing xref.
fn pdf_with_media_box(media_box: &str) -> Vec<u8> {
    format!(
        "%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n\
         2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n\
         3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [{media_box}] >> endobj\n\
         trailer << /Root 1 0 R >>\n%%EOF\n"
    )
    .into_bytes()
}

/// A PNG whose header claims `w` x `h` pixels, with valid CRCs and no pixel data.
fn png_header_only(w: u32, h: u32) -> Vec<u8> {
    fn crc(data: &[u8]) -> u32 {
        let mut c = !0u32;
        for &b in data {
            c ^= b as u32;
            for _ in 0..8 {
                c = if c & 1 != 0 { 0xEDB8_8320 ^ (c >> 1) } else { c >> 1 };
            }
        }
        !c
    }
    let mut ihdr = b"IHDR".to_vec();
    ihdr.extend(w.to_be_bytes());
    ihdr.extend(h.to_be_bytes());
    ihdr.extend([8, 6, 0, 0, 0]);
    let mut png = b"\x89PNG\r\n\x1a\n".to_vec();
    png.extend(13u32.to_be_bytes());
    png.extend(&ihdr);
    png.extend(crc(&ihdr).to_be_bytes());
    png.extend(0u32.to_be_bytes());
    png.extend(b"IEND");
    png.extend(crc(b"IEND").to_be_bytes());
    png
}

#[test]
fn failures_end_in_flags_without_panics() {
    let t = TempLibrary::new();
    let lib = t.lib();
    let preview = vec![DocumentFlag::PreviewUnavailable];

    for name in ["broken.pdf", "empty.pdf"] {
        let (doc, rev) = seed(lib, name);
        extract_revision(lib, &rev).unwrap();
        assert_eq!(flags(lib, &doc), preview, "{name}");
        assert_eq!(page_count(lib, &rev), None, "{name}");
        assert!(render_page(lib, &rev, 1, ScaleBucket::Thumb).is_err(), "{name}");
    }

    let (doc, rev) = seed(lib, "statement_locked.pdf");
    extract_revision(lib, &rev).unwrap();
    assert_eq!(flags(lib, &doc), vec![DocumentFlag::NeedsPassword]);
    let err = render_page(lib, &rev, 1, ScaleBucket::Thumb).unwrap_err();
    assert_eq!(err.class(), "needsPassword");
    extract_revision_with_password(lib, &rev, "folio-test").unwrap();
    assert!(flags(lib, &doc).is_empty());
    // Pages render with the password only, and none is cached.
    assert_eq!(render_page_with_password(lib, &rev, 1, ScaleBucket::Thumb, "nope").unwrap_err().class(), "needsPassword");
    assert!(render_page_with_password(lib, &rev, 1, ScaleBucket::Thumb, "folio-test").unwrap().starts_with(b"\x89PNG"));
    assert_eq!(render_page(lib, &rev, 1, ScaleBucket::Thumb).unwrap_err().class(), "needsPassword");
    let cached: i64 =
        lib.read(|c| Ok(c.query_row("SELECT count(*) FROM artifact WHERE revision_id = ?1", [&rev], |r| r.get(0))?)).unwrap();
    assert_eq!(cached, 0);
    assert!(squash(&page(lib, &rev, 1).text).contains("Closing balance"));
    // A later pass without the password flags again but keeps the text.
    extract_revision(lib, &rev).unwrap();
    assert_eq!(flags(lib, &doc), vec![DocumentFlag::NeedsPassword]);
    assert!(squash(&page(lib, &rev, 1).text).contains("Closing balance"));

    let (doc, rev) = seed(lib, "unknown.xyz");
    extract_revision(lib, &rev).unwrap();
    assert!(flags(lib, &doc).is_empty());
    assert_eq!(page_count(lib, &rev), Some(0));
    assert_eq!(render_page(lib, &rev, 1, ScaleBucket::Thumb).unwrap_err().class(), "unsupported");

    // Hostile inputs: each ends flagged, quickly, with the host intact.
    let garbage: Vec<u8> = (0..4096u32).map(|i| (i.wrapping_mul(2_654_435_761) >> 13) as u8).collect();
    let hostile: [(&str, &str, Vec<u8>); 5] = [
        ("garbage.pdf", "application/pdf", [b"%PDF-1.7\n".as_slice(), &garbage].concat()),
        ("huge.pdf", "application/pdf", pdf_with_media_box("0 0 1000000000 1000000000")),
        ("sliver.pdf", "application/pdf", pdf_with_media_box("0 0 1 14400")),
        ("garbage.jpg", "image/jpeg", [b"\xFF\xD8\xFF\xE0".as_slice(), &garbage].concat()),
        ("bomb.png", "image/png", png_header_only(100_000, 100_000)),
    ];
    for (name, media_type, bytes) in hostile {
        let (doc, rev) = seed_bytes(lib, name, media_type, &bytes);
        let start = Instant::now();
        extract_revision(lib, &rev).unwrap();
        assert!(start.elapsed() < Duration::from_secs(20), "{name} took {:?}", start.elapsed());
        assert_eq!(flags(lib, &doc), preview, "{name}");
        assert!(render_page(lib, &rev, 1, ScaleBucket::X2).is_err(), "{name}");
    }
}

#[test]
fn renders_every_bucket_and_serves_the_cache() {
    let t = TempLibrary::new();
    let lib = t.lib();
    let (_, rev) = seed(lib, "lease_scan_final_v2.pdf");
    let (_, photo) = seed(lib, "IMG_4821.jpg");
    let png_size = |b: &[u8]| {
        assert!(b.starts_with(b"\x89PNG\r\n\x1a\n"));
        let be = |i: usize| u32::from_be_bytes(b[i..i + 4].try_into().unwrap());
        (be(16), be(20))
    };
    let mut first = Vec::new();
    for (scale, width) in [(ScaleBucket::Thumb, 200), (ScaleBucket::X1, 1000), (ScaleBucket::X2, 2000)] {
        let start = Instant::now();
        let bytes = render_page(lib, &rev, 2, scale.clone()).unwrap();
        println!("timing: render lease page 2 at {scale:?}: {:?}", start.elapsed());
        let (w, h) = png_size(&bytes);
        assert_eq!(w, width);
        assert!((h as f64 / w as f64 - 841.92 / 594.96).abs() < 0.01, "A4: {w}x{h}");
        first.push(bytes);
    }
    let (w, h) = png_size(&render_page(lib, &photo, 1, ScaleBucket::Thumb).unwrap());
    assert!(w == 200 && h > 200 && h < 600, "{w}x{h}");
    let (w, _) = png_size(&render_page(lib, &photo, 1, ScaleBucket::X2).unwrap());
    assert_eq!(w, 960, "images are not upscaled");
    assert!(render_page(lib, &rev, 3, ScaleBucket::Thumb).is_err());
    assert!(render_page(lib, "r_../../etc", 1, ScaleBucket::Thumb).is_err());

    // With the original gone, only the cache can answer.
    let blobs = lib.root().join("blobs");
    std::fs::remove_dir_all(&blobs).unwrap();
    for (scale, bytes) in [ScaleBucket::Thumb, ScaleBucket::X1, ScaleBucket::X2].into_iter().zip(&first) {
        let start = Instant::now();
        assert_eq!(&render_page(lib, &rev, 2, scale).unwrap(), bytes);
        assert!(start.elapsed() < Duration::from_millis(500));
    }
    let artifacts: i64 = lib
        .read(|c| Ok(c.query_row("SELECT count(*) FROM artifact WHERE revision_id = ?1 AND kind = 'page'", [&rev], |r| r.get(0))?))
        .unwrap();
    assert_eq!(artifacts, 3);
}

#[test]
fn reextraction_keeps_corrections_and_page_ids() {
    let t = TempLibrary::new();
    let lib = t.lib();
    let (_, rev) = seed(lib, "lease_scan_final_v2.pdf");
    extract_revision(lib, &rev).unwrap();
    let before = page(lib, &rev, 2);
    lib.write(|c| {
        c.execute(
            "INSERT INTO text_correction (revision_id, ordinal, start_offset, end_offset, original, replacement, created_at)
             VALUES (?1, 2, 0, 3, 'The', 'THE', 0)",
            params![rev],
        )?;
        Ok(())
    })
    .unwrap();
    extract_revision(lib, &rev).unwrap();
    let after = page(lib, &rev, 2);
    assert_eq!((after.id, &after.text), (before.id, &before.text));
    let corrections: i64 = lib
        .read(|c| Ok(c.query_row("SELECT count(*) FROM text_correction WHERE revision_id = ?1", [&rev], |r| r.get(0))?))
        .unwrap();
    assert_eq!(corrections, 1);
    // The page index still finds the page exactly once.
    let hits: i64 = lib
        .read(|c| Ok(c.query_row("SELECT count(*) FROM page_fts WHERE page_fts MATCH '\"security deposit\"'", [], |r| r.get(0))?))
        .unwrap();
    assert_eq!(hits, 2);
}
