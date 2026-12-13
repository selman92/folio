//! The extraction worker process: opens one untrusted file, sends page sizes and words (or
//! a rendered page) back as JSON lines, and exits. Expected failures (locked, broken) are
//! `Fail` messages; anything else is a non-zero exit the host turns into an error.

use std::io::{BufWriter, Read, Write};
use std::path::{Path, PathBuf};
use std::process::ExitCode;

use image::{DynamicImage, ImageDecoder, ImageFormat, ImageReader, Limits};
use pdfium_render::prelude::*;

use super::ocr::Ocr;
use super::{Fail, Kind, MAX_PAGES, MAX_TEXT_INPUT_BYTES, MAX_WORDS, Msg, PageOut, Request, Word, page_size_ok};

const MAX_REQUEST_BYTES: u64 = 64 << 10;
const MAX_IMAGE_DIM: u32 = 16_384;
const MAX_IMAGE_BYTES: u64 = 256 << 20;
/// OCR renders near 300 dpi, less for pages that would exceed this many pixels.
const OCR_DPI: f32 = 300.0;
const MAX_OCR_PIXELS: f32 = 40e6;
const MAX_CHARS: usize = 500_000;
/// Native text this short or this noisy sends the page to OCR.
const MIN_NATIVE_CHARS: usize = 16;

type R<T> = Result<T, String>;

/// Entry point of `folio-worker`.
pub fn worker_main() -> ExitCode {
    let mut input = Vec::new();
    if std::io::stdin().take(MAX_REQUEST_BYTES).read_to_end(&mut input).is_err() {
        return ExitCode::from(2);
    }
    if let Some(code) = crate::scan::worker::run_if_scan(&input) {
        return code; // scan assembly (track M)
    }
    let Ok(req) = serde_json::from_slice::<Request>(&input) else {
        return ExitCode::from(2);
    };
    let mut out = std::io::stdout().lock();
    let mut send = |m: Msg| -> R<()> {
        serde_json::to_writer(&mut out, &m).map_err(|e| e.to_string())?;
        out.write_all(b"\n").and_then(|()| out.flush()).map_err(|e| e.to_string())
    };
    match run(req, &mut send) {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("folio-worker: {e}");
            ExitCode::FAILURE
        }
    }
}

fn run(req: Request, send: &mut impl FnMut(Msg) -> R<()>) -> R<()> {
    match req {
        Request::Extract { path, kind: Kind::Text, .. } => {
            let mut bytes = Vec::new();
            std::fs::File::open(&path)
                .and_then(|f| f.take(MAX_TEXT_INPUT_BYTES).read_to_end(&mut bytes))
                .map_err(|e| e.to_string())?;
            send(Msg::Doc { sizes: vec![[0.0, 0.0]] })?;
            send(Msg::Page(PageOut { n: 1, text: Some(decode_text(&bytes)), ..Default::default() }))
        }
        Request::Extract { path, kind: Kind::Image, ocr_langs, script, .. } => {
            let img = match load_image(&path) {
                Ok(img) => img,
                Err(e) => return send(fail(Fail::PreviewUnavailable, e)),
            };
            // ponytail: one pixel = one point; read the image's DPI if print sizes matter.
            let (w, h) = (img.width() as f64, img.height() as f64);
            if !page_size_ok(w, h) {
                return send(fail(Fail::PreviewUnavailable, "image dimensions out of range"));
            }
            send(Msg::Doc { sizes: vec![[w, h]] })?;
            send(Msg::Page(ocr_page(1, &img, &mut Ocr::new(ocr_langs, script))?))
        }
        Request::Extract { path, kind: Kind::Pdf, password, ocr_langs, script } => {
            let pdfium = bind_pdfium()?;
            let doc = match open_pdf(&pdfium, &path, password.as_ref().map(|s| s.0.as_str())) {
                Ok(doc) => doc,
                Err(m) => return send(m),
            };
            let pages = doc.pages();
            let mut sizes = Vec::new();
            for page in pages.iter() {
                let (w, h) = (page.width().value as f64, page.height().value as f64);
                if !page_size_ok(w, h) {
                    return send(fail(Fail::PreviewUnavailable, "page size out of range"));
                }
                sizes.push([w, h]);
            }
            send(Msg::Doc { sizes })?;
            let mut ocr = Ocr::new(ocr_langs, script);
            for (i, page) in pages.iter().enumerate() {
                let n = i as u32 + 1;
                let words = native_words(&page);
                let out = if usable(&words) {
                    PageOut { n, words, ..Default::default() }
                } else {
                    // ponytail: whole-page OCR; keep native spans and OCR only uncovered
                    // regions for mixed layouts (plan §05).
                    let scale = (OCR_DPI / 72.0).min((MAX_OCR_PIXELS / (page.width().value * page.height().value)).sqrt());
                    let img = page
                        .render_with_config(&PdfRenderConfig::new().scale_page_by_factor(scale))
                        .and_then(|b| b.as_image())
                        .map_err(|e| format!("render for OCR: {e}"))?;
                    ocr_page(n, &img, &mut ocr)?
                };
                send(Msg::Page(out))?;
            }
            Ok(())
        }
        Request::Render { path, kind, password, page, width, max_height, out } => {
            let img = match kind {
                Kind::Pdf => {
                    let pdfium = bind_pdfium()?;
                    let doc = match open_pdf(&pdfium, &path, password.as_ref().map(|s| s.0.as_str())) {
                        Ok(doc) => doc,
                        Err(m) => return send(m),
                    };
                    let index = page.checked_sub(1).and_then(|i| i32::try_from(i).ok()).ok_or("bad page")?;
                    let Ok(p) = doc.pages().get(index) else {
                        return send(fail(Fail::PreviewUnavailable, "no such page"));
                    };
                    let (pw, ph) = (p.width().value as f64, p.height().value as f64);
                    if !page_size_ok(pw, ph) {
                        return send(fail(Fail::PreviewUnavailable, "page size out of range"));
                    }
                    let (w, h) = fit(pw, ph, width, max_height.min(MAX_IMAGE_DIM));
                    p.render_with_config(&PdfRenderConfig::new().set_target_size(w as i32, h as i32))
                        .and_then(|b| b.as_image())
                        .map_err(|e| format!("render: {e}"))?
                }
                Kind::Image => {
                    if page != 1 {
                        return send(fail(Fail::PreviewUnavailable, "no such page"));
                    }
                    let img = match load_image(&path) {
                        Ok(img) => img,
                        Err(e) => return send(fail(Fail::PreviewUnavailable, e)),
                    };
                    let capped_h = max_height.min(MAX_IMAGE_DIM);
                    let (w, h) = fit(img.width() as f64, img.height() as f64, width.min(img.width()), capped_h);
                    if w == img.width() && h == img.height() {
                        img
                    } else {
                        img.resize_exact(w, h, image::imageops::FilterType::CatmullRom)
                    }
                }
                Kind::Text => return send(fail(Fail::PreviewUnavailable, "text has no page image")),
            };
            let img = DynamicImage::ImageRgb8(img.to_rgb8());
            let file = std::fs::File::create(&out).map_err(|e| e.to_string())?;
            img.write_to(&mut BufWriter::new(file), ImageFormat::Png).map_err(|e| e.to_string())?;
            send(Msg::Rendered { width: img.width(), height: img.height() })
        }
    }
}

fn fail(class: Fail, message: impl Into<String>) -> Msg {
    Msg::Fail { class, message: message.into() }
}

/// Pixel size for a page of `w` x `h` at `width` pixels wide, no taller than `max_h`.
fn fit(w: f64, h: f64, width: u32, max_h: u32) -> (u32, u32) {
    let mut out = (width as f64, (width as f64 * h / w).round());
    if out.1 > max_h as f64 {
        out = ((max_h as f64 * w / h).round(), max_h as f64);
    }
    (out.0.max(1.0) as u32, out.1.max(1.0) as u32)
}

// ---------------------------------------------------------------------------
// PDF
// ---------------------------------------------------------------------------

/// PDFium from `FOLIO_PDFIUM_PATH` (file or directory) if set, else next to the executable;
/// debug builds also try `vendor/pdfium` in an ancestor directory (development checkouts).
/// Release builds never walk up: an installed copy would reach `C:\vendor`, which any
/// local user can create.
// pdfium-render needs its `thread_safe` feature even here: without it, iterating pages
// crashed with an access violation against PDFium 8179.
fn bind_pdfium() -> R<Pdfium> {
    let name = Pdfium::pdfium_platform_library_name();
    let candidates: Vec<PathBuf> = match std::env::var_os("FOLIO_PDFIUM_PATH").map(PathBuf::from) {
        Some(p) if p.is_dir() => vec![p.join(&name), p.join("bin").join(&name)],
        Some(p) => vec![p],
        None => {
            let exe = std::env::current_exe().map_err(|e| e.to_string())?;
            let dir = exe.parent().ok_or("no executable directory")?.to_path_buf();
            std::iter::once(dir.join(&name))
                .chain(
                    dir.ancestors()
                        .filter(|_| cfg!(debug_assertions))
                        .map(|a| a.join("vendor").join("pdfium").join("bin").join(&name)),
                )
                .collect()
        }
    };
    let lib = candidates.into_iter().find(|p| p.is_file()).ok_or("PDFium library not found")?;
    Pdfium::bind_to_library(&lib).map(Pdfium::new).map_err(|e| format!("loading PDFium: {e}"))
}

fn open_pdf<'a>(pdfium: &'a Pdfium, path: &Path, password: Option<&str>) -> Result<PdfDocument<'a>, Msg> {
    let doc = pdfium.load_pdf_from_file(path, password).map_err(|e| match e {
        PdfiumError::PdfiumLibraryInternalError(PdfiumInternalError::PasswordError) => {
            fail(Fail::NeedsPassword, "document is password-protected")
        }
        e => fail(Fail::PreviewUnavailable, format!("cannot open PDF: {e}")),
    })?;
    match doc.pages().len() {
        n if n < 1 => Err(fail(Fail::PreviewUnavailable, "PDF has no pages")),
        n if n as usize > MAX_PAGES => Err(fail(Fail::PreviewUnavailable, "PDF has too many pages")),
        _ => Ok(doc),
    }
}

/// Words of the page's text layer in PDFium's character order, with boxes as page
/// fractions (rotation and crop box applied by PDFium's page-to-device transform).
// ponytail: content-stream order stands in for reading order; good for generated PDFs,
// add column detection when multi-column scans with text layers show up.
fn native_words(page: &PdfPage) -> Vec<Word> {
    let Ok(text) = page.text() else { return Vec::new() };
    let (pw, ph) = (page.width().value, page.height().value);
    // A fine device grid so integer device coordinates lose no precision.
    let (dw, dh) = (10_000, ((10_000.0 * ph / pw).round() as i32).max(1));
    let cfg = PdfRenderConfig::new().set_target_size(dw, dh);
    let to_frac = |l: f32, b: f32, r: f32, t: f32| -> Option<[f64; 4]> {
        let (x0, y0) = page.points_to_pixels(PdfPoints::new(l), PdfPoints::new(t), &cfg).ok()?;
        let (x1, y1) = page.points_to_pixels(PdfPoints::new(r), PdfPoints::new(b), &cfg).ok()?;
        let (x, y) = (x0.min(x1) as f64, y0.min(y1) as f64);
        let (w, h) = ((x0 - x1).abs() as f64, (y0 - y1).abs() as f64);
        Some([x / dw as f64, y / dh as f64, w / dw as f64, h / dh as f64])
    };

    let mut words = Vec::new();
    // Current word: text and box (left, bottom, right, top) in points.
    let mut cur: Option<(String, [f32; 4])> = None;
    let mut new_line = false;
    let flush = |cur: &mut Option<(String, [f32; 4])>, new_line: &mut bool, words: &mut Vec<Word>| {
        if let Some((t, [l, b, r, top])) = cur.take() {
            if words.len() < MAX_WORDS {
                words.push(Word { t, r: to_frac(l, b, r, top).unwrap_or([f64::NAN; 4]), c: None, nl: *new_line });
            }
            *new_line = false;
        }
    };
    for ch in text.chars().iter().take(MAX_CHARS) {
        let Some(c) = ch.unicode_char() else { continue };
        if c.is_whitespace() || c.is_control() {
            flush(&mut cur, &mut new_line, &mut words);
            new_line |= (c == '\n' || c == '\r') && !words.is_empty();
            continue;
        }
        let Ok(bounds) = ch.loose_bounds() else { continue };
        let (l, b, r, t) = (bounds.left().value, bounds.bottom().value, bounds.right().value, bounds.top().value);
        // A character outside the current word's band starts a new line.
        if let Some((_, [_, wb, _, wt])) = &cur {
            let mid = (b + t) / 2.0;
            if mid < *wb || mid > *wt {
                flush(&mut cur, &mut new_line, &mut words);
                new_line = true;
            }
        }
        match &mut cur {
            Some((s, bx)) => {
                s.push(c);
                *bx = [bx[0].min(l), bx[1].min(b), bx[2].max(r), bx[3].max(t)];
            }
            None => cur = Some((c.to_string(), [l, b, r, t])),
        }
    }
    flush(&mut cur, &mut new_line, &mut words);
    words
}

/// Enough plausible characters to trust the text layer.
fn usable(words: &[Word]) -> bool {
    let (mut total, mut good) = (0usize, 0usize);
    for c in words.iter().flat_map(|w| w.t.chars()) {
        total += 1;
        let junk = c == '\u{FFFD}' || ('\u{E000}'..='\u{F8FF}').contains(&c) || c.is_control();
        good += usize::from(!junk);
    }
    good >= MIN_NATIVE_CHARS && good * 4 >= total * 3
}

// ---------------------------------------------------------------------------
// Images and text
// ---------------------------------------------------------------------------

/// Decodes JPEG, PNG or TIFF (first frame) within pixel and memory caps, upright per EXIF.
fn load_image(path: &Path) -> R<DynamicImage> {
    let mut reader = ImageReader::open(path).and_then(|r| r.with_guessed_format()).map_err(|e| e.to_string())?;
    let mut limits = Limits::default();
    limits.max_image_width = Some(MAX_IMAGE_DIM);
    limits.max_image_height = Some(MAX_IMAGE_DIM);
    limits.max_alloc = Some(MAX_IMAGE_BYTES);
    reader.limits(limits);
    let mut decoder = reader.into_decoder().map_err(|e| e.to_string())?;
    if decoder.total_bytes() > MAX_IMAGE_BYTES {
        return Err("image too large".into());
    }
    let orientation = decoder.orientation().map_err(|e| e.to_string())?;
    let mut img = DynamicImage::from_decoder(decoder).map_err(|e| e.to_string())?;
    img.apply_orientation(orientation);
    Ok(img)
}

/// UTF-8 (BOM optional) or UTF-16 with a BOM; otherwise Windows-1254 when its Turkish
/// letters appear, else Windows-1252. The two differ only in those six positions.
fn decode_text(bytes: &[u8]) -> String {
    if let Some((enc, bom)) = encoding_rs::Encoding::for_bom(bytes) {
        return enc.decode_without_bom_handling(&bytes[bom..]).0.into_owned();
    }
    if let Ok(s) = std::str::from_utf8(bytes) {
        return s.to_owned();
    }
    // Ğ İ Ş ğ ı ş in Windows-1254; Icelandic letters in 1252.
    let turkish = bytes.iter().any(|b| matches!(b, 0xD0 | 0xDD | 0xDE | 0xF0 | 0xFD | 0xFE));
    let enc = if turkish { encoding_rs::WINDOWS_1254 } else { encoding_rs::WINDOWS_1252 };
    enc.decode_without_bom_handling(bytes).0.into_owned()
}

// ---------------------------------------------------------------------------
// OCR
// ---------------------------------------------------------------------------

/// OCRs one page image. Without a usable engine the page comes back marked `ocr_missing`
/// (flagged by the host, text from earlier passes kept).
fn ocr_page(n: u32, img: &DynamicImage, ocr: &mut Ocr) -> R<PageOut> {
    let (words, script) = match ocr.recognize(img)? {
        Ok(read) => read,
        Err(why) => {
            eprintln!("folio-worker: OCR unavailable: {why}");
            return Ok(PageOut { n, ocr_missing: true, ..Default::default() });
        }
    };
    let words = words
        .into_iter()
        .take(MAX_WORDS)
        .map(|w| Word { t: w.text, r: w.rect, c: Some(w.conf.clamp(0.0, 1.0)), nl: w.nl })
        .collect();
    Ok(PageOut { n, ocr: true, words, script: script.map(str::to_owned), ..Default::default() })
}
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decodes_turkish_and_western_legacy_text() {
        assert_eq!(decode_text(b"Ta\xFE\xFDnma \xC7ar\xFEamba"), "Taşınma Çarşamba");
        assert_eq!(decode_text(b"caf\xE9 \x80"), "café €");
        assert_eq!(decode_text("İstanbul".as_bytes()), "İstanbul");
        assert_eq!(decode_text(b"\xEF\xBB\xBFhi"), "hi");
        assert_eq!(decode_text(b"\xFF\xFEh\0i\0"), "hi");
    }

    #[test]
    fn fit_keeps_aspect_within_caps() {
        assert_eq!(fit(612.0, 792.0, 1000, 3000), (1000, 1294));
        assert_eq!(fit(100.0, 10_000.0, 1000, 3000), (30, 3000));
    }
}
