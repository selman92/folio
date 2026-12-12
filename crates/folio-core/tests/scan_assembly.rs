//! Track M exit tests: picked images become one PDF document, assembled in the worker.
//! Needs PDFium (`FOLIO_PDFIUM_PATH`) for the extraction and render checks.

use std::fs;
use std::path::{Path, PathBuf};
use std::time::SystemTime;

use folio_core::contract::{ImportScanRequest, ScaleBucket};
use folio_core::db::{Library, new_id};
use folio_core::{extract, scan, store};
use image::{GenericImageView, ImageEncoder};

struct Temp {
    lib: Library,
    dir: PathBuf,
}

impl Temp {
    fn new() -> Self {
        let dir = std::env::temp_dir().join(new_id("folio-scan-test"));
        Self { lib: Library::open(dir.join("lib")).unwrap(), dir }
    }
}

impl Drop for Temp {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.dir);
    }
}

fn fixture(name: &str) -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../fixtures").join(name)
}

fn request(paths: &[&Path], key: &str) -> ImportScanRequest {
    ImportScanRequest {
        paths: paths.iter().map(|p| p.to_string_lossy().into_owned()).collect(),
        target_folder_id: None,
        idempotency_key: key.into(),
    }
}

fn count(lib: &Library, sql: &str) -> i64 {
    lib.read(|c| Ok(c.query_row(sql, [], |r| r.get(0))?)).unwrap()
}

fn stamp(path: &Path) -> (Vec<u8>, SystemTime) {
    (fs::read(path).unwrap(), fs::metadata(path).unwrap().modified().unwrap())
}

fn revision_of(lib: &Library, doc: &str) -> String {
    lib.read(|c| Ok(c.query_row("SELECT current_revision_id FROM document WHERE id = ?1", [doc], |r| r.get(0))?)).unwrap()
}

fn page_sizes(lib: &Library, rev: &str) -> Vec<(f64, f64)> {
    lib.read(|c| {
        let mut q = c.prepare("SELECT width_pt, height_pt FROM page WHERE revision_id = ?1 ORDER BY ordinal")?;
        Ok(q.query_map([rev], |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<Result<_, _>>()?)
    })
    .unwrap()
}

/// Mean brightness (0..255) of the top and bottom halves of a rendered page.
fn halves(png: &[u8]) -> (f64, f64) {
    let img = image::load_from_memory(png).unwrap().to_luma8();
    let (w, h) = img.dimensions();
    let mean = |ys: std::ops::Range<u32>| {
        let n = (ys.len() as u32 * w) as f64;
        ys.flat_map(|y| (0..w).map(move |x| (x, y))).map(|(x, y)| img.get_pixel(x, y)[0] as f64).sum::<f64>() / n
    };
    (mean(0..h / 2), mean(h / 2..h))
}

#[test]
fn photo_and_scan_become_one_two_page_pdf() {
    let t = Temp::new();
    let lib = &t.lib;
    let (jpg, png) = (fixture("IMG_4821.jpg"), fixture("kira_sozlesmesi_tarama.png"));
    let before = (stamp(&jpg), stamp(&png));

    let receipt = scan::import_scan(lib, request(&[&jpg, &png], "scan-1")).unwrap();
    assert_eq!(receipt.document_ids.len(), 1);
    assert!(receipt.duplicates.is_empty() && receipt.skipped.is_empty());
    let doc = &receipt.document_ids[0];
    let rev = revision_of(lib, doc);
    assert_eq!((stamp(&jpg), stamp(&png)), before, "a source image changed");

    let (title, review, filename, source, media): (String, String, String, String, String) = lib
        .read(|c| {
            Ok(c.query_row(
                "SELECT d.title, d.review_state, r.original_filename, r.capture_source, b.media_type
                 FROM document d JOIN revision r ON r.id = d.current_revision_id JOIN blob b ON b.id = r.blob_id",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
            )?)
        })
        .unwrap();
    assert_eq!((title.as_str(), review.as_str(), filename.as_str()), ("IMG_4821", "inbox", "IMG_4821.pdf"));
    assert_eq!((source.as_str(), media.as_str()), ("scan", "application/pdf"));
    let sources: Vec<String> = lib
        .read(|c| {
            let mut q = c.prepare("SELECT original_filename FROM import_source WHERE revision_id = ?1 ORDER BY rowid")?;
            Ok(q.query_map([&rev], |r| r.get(0))?.collect::<Result<_, _>>()?)
        })
        .unwrap();
    assert_eq!(sources, ["IMG_4821.jpg", "kira_sozlesmesi_tarama.png"]);
    assert_eq!(count(lib, "SELECT count(*) FROM blob"), 1);
    assert_eq!(count(lib, "SELECT count(*) FROM job WHERE state = 'queued' AND stage IN ('extract', 'thumbnail')"), 2);

    // The JPEG went in byte for byte.
    let pdf = fs::read(store::blob_path(lib, &rev).unwrap()).unwrap();
    let jpeg = fs::read(&jpg).unwrap();
    assert!(pdf.windows(jpeg.len()).any(|w| w == jpeg.as_slice()), "JPEG was re-encoded");
    assert!(store::staging_dir(lib).read_dir().unwrap().next().is_none(), "staging left behind");

    // The real extraction path reads it: two pages in order, each with its image's shape.
    extract::extract_revision(lib, &rev).unwrap();
    let sizes = page_sizes(lib, &rev);
    assert_eq!(sizes.len(), 2);
    for ((w, h), img) in sizes.iter().zip([&jpg, &png]) {
        let (iw, ih) = image::image_dimensions(img).unwrap();
        let (pr, ir) = (w / h, iw as f64 / ih as f64);
        assert!((pr - ir).abs() / ir < 0.005, "page {w}x{h} vs image {iw}x{ih}");
        assert!((w - iw as f64 * 0.24).abs() < 0.01, "300 dpi sizing: {w} for {iw} px");
    }
    let count_after = count(lib, "SELECT page_count FROM revision");
    assert_eq!(count_after, 2);

    // PDFium renders a thumbnail with content on it (not a blank page).
    for page in 1..=2 {
        let thumb = extract::render_page(lib, &rev, page, ScaleBucket::Thumb).unwrap();
        let img = image::load_from_memory(&thumb).unwrap().to_luma8();
        let (min, max) = img.pixels().fold((255u8, 0u8), |(lo, hi), p| (lo.min(p[0]), hi.max(p[0])));
        assert!(max - min > 100, "page {page} thumbnail is blank ({min}..{max})");
    }

    // A retry is a no-op that answers with the same receipt.
    let again = scan::import_scan(lib, request(&[&jpg, &png], "scan-1")).unwrap();
    assert_eq!(again, receipt);
    assert_eq!(count(lib, "SELECT count(*) FROM document"), 1);
    assert_eq!(count(lib, "SELECT count(*) FROM import_source"), 2);
}

#[test]
fn non_images_and_broken_images_import_nothing() {
    let t = Temp::new();
    let lib = &t.lib;
    let jpg = fixture("IMG_4821.jpg");

    let err = scan::import_scan(lib, request(&[&jpg, &fixture("notes.txt")], "k1")).unwrap_err();
    assert_eq!(err.class(), "invalid", "{err}");
    assert!(err.message().contains("notes.txt"), "{err}");

    // JPEG magic, then garbage: passes the host's sniff, fails decoding in the worker.
    let broken = t.dir.join("IMG_0001.jpg");
    let mut bytes = vec![0xFF, 0xD8, 0xFF, 0xE0];
    bytes.extend((0..5000u32).map(|i| (i.wrapping_mul(2_654_435_761) >> 13) as u8));
    fs::write(&broken, &bytes).unwrap();
    let err = scan::import_scan(lib, request(&[&jpg, &broken], "k2")).unwrap_err();
    assert_eq!(err.class(), "invalid", "{err}");
    assert!(err.message().contains("IMG_0001.jpg"), "{err}");
    // Not even JPEG magic: refused by the host before any worker runs.
    let fake = t.dir.join("fake.jpg");
    fs::write(&fake, b"definitely not an image").unwrap();
    assert_eq!(scan::import_scan(lib, request(&[&fake], "k3")).unwrap_err().class(), "invalid");
    assert_eq!(scan::import_scan(lib, request(&[], "k4")).unwrap_err().class(), "invalid");

    assert_eq!(fs::read(&broken).unwrap(), bytes);
    for table in ["document", "revision", "blob", "import_batch", "import_source", "job"] {
        assert_eq!(count(lib, &format!("SELECT count(*) FROM {table}")), 0, "{table}");
    }
    assert!(store::staging_dir(lib).read_dir().map_or(true, |mut d| d.next().is_none()), "staging left behind");
}

/// A multi-page TIFF with one grey frame per `(width, height, shade)`.
fn multi_page_tiff(frames: &[(u32, u32, u8)]) -> Vec<u8> {
    let mut out = std::io::Cursor::new(Vec::new());
    let mut enc = tiff::encoder::TiffEncoder::new(&mut out).unwrap();
    for &(w, h, shade) in frames {
        enc.write_image::<tiff::encoder::colortype::Gray8>(w, h, &vec![shade; (w * h) as usize]).unwrap();
    }
    drop(enc);
    out.into_inner()
}

#[test]
fn every_tiff_frame_becomes_a_page_in_order() {
    let t = Temp::new();
    let lib = &t.lib;
    let tif = t.dir.join("feeder.tif");
    fs::write(&tif, multi_page_tiff(&[(400, 200, 0), (200, 400, 255), (300, 300, 128)])).unwrap();
    let jpg = fixture("IMG_4821.jpg");

    let receipt = scan::import_scan(lib, request(&[&tif, &jpg], "tiff")).unwrap();
    let rev = revision_of(lib, &receipt.document_ids[0]);
    extract::extract_revision(lib, &rev).unwrap();
    let sizes = page_sizes(lib, &rev);
    assert_eq!(sizes.len(), 4, "{sizes:?}");
    for (i, (w, h)) in [(96.0, 48.0), (48.0, 96.0), (72.0, 72.0)].into_iter().enumerate() {
        assert!((sizes[i].0 - w).abs() < 0.01 && (sizes[i].1 - h).abs() < 0.01, "page {}: {:?}", i + 1, sizes[i]);
    }
    let (top, _) = halves(&extract::render_page(lib, &rev, 2, ScaleBucket::Thumb).unwrap());
    assert!(top > 215.0, "page 2 is the white frame, got {top}");

    // Frames count against the page cap.
    let many = t.dir.join("many.tif");
    fs::write(&many, multi_page_tiff(&vec![(8, 8, 0); 200])).unwrap();
    let err = scan::import_scan(lib, request(&[&many, &jpg], "too-many")).unwrap_err();
    assert_eq!(err.class(), "invalid", "{err}");
    assert!(err.message().contains("200"), "{err}");
    assert_eq!(count(lib, "SELECT count(*) FROM document"), 1);
}

#[test]
fn single_rotated_photo_is_upright() {
    let t = Temp::new();
    let lib = &t.lib;
    // 400x200 stored: left half black, right half white; EXIF 6 says "rotate 90 clockwise",
    // so the page is portrait with black on top.
    let img = image::RgbImage::from_fn(400, 200, |x, _| if x < 200 { image::Rgb([0, 0, 0]) } else { image::Rgb([255, 255, 255]) });
    let exif = [b"MM\0*".as_slice(), &[0, 0, 0, 8, 0, 1, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, 6, 0, 0, 0, 0, 0, 0]].concat();
    let mut jpeg = Vec::new();
    let mut enc = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut jpeg, 90);
    enc.set_exif_metadata(exif).unwrap();
    enc.write_image(img.as_raw(), 400, 200, image::ExtendedColorType::Rgb8).unwrap();
    let path = t.dir.join("phone photo.jpg");
    fs::write(&path, &jpeg).unwrap();

    let receipt = scan::import_scan(lib, request(&[&path], "one")).unwrap();
    let rev = revision_of(lib, &receipt.document_ids[0]);
    let title: String = lib.read(|c| Ok(c.query_row("SELECT title FROM document", [], |r| r.get(0))?)).unwrap();
    assert_eq!(title, "phone photo");
    extract::extract_revision(lib, &rev).unwrap();
    let sizes = page_sizes(lib, &rev);
    assert_eq!(sizes.len(), 1);
    assert!((sizes[0].0 - 48.0).abs() < 0.01 && (sizes[0].1 - 96.0).abs() < 0.01, "{sizes:?}");
    let thumb = extract::render_page(lib, &rev, 1, ScaleBucket::Thumb).unwrap();
    let (top, bottom) = halves(&thumb);
    assert!(top < 40.0 && bottom > 215.0, "not upright: top {top}, bottom {bottom}");
    let (w, h) = image::load_from_memory(&thumb).unwrap().dimensions();
    assert!(h > w, "thumbnail {w}x{h} is not portrait");
}
