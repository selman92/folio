//! Worker side of scan assembly: runs inside `folio-worker`, decodes each untrusted image
//! within caps and writes an image-only PDF with one page per image (per frame of a
//! multi-page TIFF), upright per EXIF.
//! JPEGs go in as they are (DCTDecode, no re-encoding); everything else is decoded and
//! stored losslessly (FlateDecode with PNG predictors, taken from an in-memory PNG).
//! Only one image is in memory at a time.

use std::fs::File;
use std::io::{BufWriter, Cursor, Read, Write};
use std::path::{Path, PathBuf};
use std::process::ExitCode;

use image::codecs::png::PngEncoder;
use image::metadata::Orientation;
use image::{DynamicImage, ExtendedColorType, ImageDecoder, ImageEncoder, ImageFormat, ImageReader, Limits};
use serde::{Deserialize, Serialize};

/// Largest image file accepted (the host checks this too).
pub(crate) const MAX_IMAGE_FILE_BYTES: u64 = 64 << 20;
/// Most pages in one scan, TIFF frames included.
pub(crate) const MAX_PAGES: usize = 200;
const MAX_DIM: u32 = 16_384;
const MIN_DIM: u32 = 8;
const MAX_ASPECT: u32 = 200;
const MAX_DECODED_BYTES: u64 = 256 << 20;
/// Pages are sized as if scanned at 300 dpi, so extraction's 300-dpi OCR render sees the
/// image pixel for pixel.
// ponytail: fixed density; read JFIF/pHYs/TIFF resolution if true print sizes ever matter.
const PT_PER_PX: f64 = 72.0 / 300.0;

#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub(crate) enum ScanRequest {
    AssembleScan { images: Vec<PathBuf>, out: PathBuf },
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", rename_all_fields = "camelCase")]
pub(crate) enum ScanReply {
    /// Page sizes in points, in order.
    Done { pages: Vec<[f64; 2]> },
    /// `images[index]` is not a usable JPEG, PNG or TIFF; nothing usable was written.
    Rejected { index: usize, message: String },
}

type R<T> = Result<T, String>;

/// The `folio-worker` hook: `Some(exit code)` when `input` is a scan request.
pub(crate) fn run_if_scan(input: &[u8]) -> Option<ExitCode> {
    let ScanRequest::AssembleScan { images, out } = serde_json::from_slice(input).ok()?;
    match assemble(&images, &out).and_then(|reply| serde_json::to_string(&reply).map_err(|e| e.to_string())) {
        Ok(line) => {
            println!("{line}");
            Some(ExitCode::SUCCESS)
        }
        Err(e) => {
            eprintln!("folio-worker: {e}");
            Some(ExitCode::FAILURE)
        }
    }
}

fn assemble(images: &[PathBuf], out: &Path) -> R<ScanReply> {
    let mut pdf = Pdf::create(out)?;
    let mut pages = Vec::new();
    for (index, path) in images.iter().enumerate() {
        let rejected = |message| Ok(ScanReply::Rejected { index, message });
        let mut bytes = match read(path) {
            Ok(bytes) => bytes,
            Err(message) => return rejected(message),
        };
        let frames = match tiff_frames(&bytes) {
            Ok(frames) => frames,
            Err(message) => return rejected(message),
        };
        for frame in 0..frames.len().max(1) {
            if pages.len() == MAX_PAGES {
                return rejected(format!("the scan would have more than {MAX_PAGES} pages"));
            }
            if let Some(&ifd) = frames.get(frame) {
                first_ifd(&mut bytes, ifd)?;
            }
            match load(&bytes) {
                Ok(page) => pages.push(pdf.page(&page)?),
                Err(message) => return rejected(message),
            }
        }
    }
    pdf.finish()?;
    Ok(ScanReply::Done { pages })
}

fn read(path: &Path) -> R<Vec<u8>> {
    let mut bytes = Vec::new();
    File::open(path)
        .and_then(|f| f.take(MAX_IMAGE_FILE_BYTES + 1).read_to_end(&mut bytes))
        .map_err(|e| format!("cannot read: {e}"))?;
    if bytes.len() as u64 > MAX_IMAGE_FILE_BYTES {
        return Err("image file is too large".into());
    }
    Ok(bytes)
}

/// Directory offsets of a TIFF's frames, in order (empty for other formats). Stops one past
/// the page cap; the `tiff` crate rejects directory cycles.
fn tiff_frames(bytes: &[u8]) -> R<Vec<u64>> {
    if image::guess_format(bytes).ok() != Some(ImageFormat::Tiff) {
        return Ok(Vec::new());
    }
    let mut decoder = tiff::decoder::Decoder::new(Cursor::new(bytes)).map_err(|e| e.to_string())?;
    let mut frames = Vec::new();
    loop {
        frames.push(decoder.ifd_pointer().ok_or("TIFF without an image")?.0);
        if !decoder.more_images() || frames.len() > MAX_PAGES {
            return Ok(frames);
        }
        decoder.next_image().map_err(|e| e.to_string())?;
    }
}

/// Points the TIFF header at the directory `ifd`, so decoding reads that frame. All other
/// offsets in a TIFF are absolute, so the rest of the file stays valid.
fn first_ifd(bytes: &mut [u8], ifd: u64) -> R<()> {
    let little = bytes.starts_with(b"II");
    let magic = if little { u16::from_le_bytes([bytes[2], bytes[3]]) } else { u16::from_be_bytes([bytes[2], bytes[3]]) };
    match magic {
        42 => {
            let ifd = u32::try_from(ifd).map_err(|e| e.to_string())?;
            bytes[4..8].copy_from_slice(&if little { ifd.to_le_bytes() } else { ifd.to_be_bytes() });
        }
        43 => bytes[8..16].copy_from_slice(&if little { ifd.to_le_bytes() } else { ifd.to_be_bytes() }),
        _ => return Err("not a TIFF header".into()),
    }
    Ok(())
}

/// One decoded and validated image, ready to embed.
struct Image {
    width: u32,
    height: u32,
    orientation: Orientation,
    gray: bool,
    jpeg: bool,
    /// The original JPEG bytes, or Flate data of PNG-filtered rows.
    data: Vec<u8>,
}

/// Fully decodes one image, or the TIFF frame its header points at (so corrupt data fails
/// here, not in a reader later).
fn load(bytes: &[u8]) -> R<Image> {
    let mut reader = ImageReader::new(Cursor::new(bytes)).with_guessed_format().map_err(|e| e.to_string())?;
    let format = reader.format();
    if !matches!(format, Some(ImageFormat::Jpeg | ImageFormat::Png | ImageFormat::Tiff)) {
        return Err("not a JPEG, PNG or TIFF image".into());
    }
    let mut limits = Limits::default();
    limits.max_image_width = Some(MAX_DIM);
    limits.max_image_height = Some(MAX_DIM);
    limits.max_alloc = Some(MAX_DECODED_BYTES);
    reader.limits(limits);
    let mut decoder = reader.into_decoder().map_err(|e| e.to_string())?;
    let (width, height) = decoder.dimensions();
    if width.min(height) < MIN_DIM || width.max(height) / width.min(height) > MAX_ASPECT {
        return Err(format!("image dimensions {width}x{height} are out of range"));
    }
    if decoder.total_bytes() > MAX_DECODED_BYTES {
        return Err("image is too large to decode".into());
    }
    let orientation = decoder.orientation().map_err(|e| e.to_string())?;
    let img = DynamicImage::from_decoder(decoder).map_err(|e| e.to_string())?;

    // A baseline 8-bit grey or colour JPEG is embedded untouched; CMYK and odd ones are
    // stored from their decoded pixels instead.
    if format == Some(ImageFormat::Jpeg)
        && let Some(components @ (1 | 3)) = jpeg_frame(bytes)
    {
        return Ok(Image { width, height, orientation, gray: components == 1, jpeg: true, data: bytes.to_vec() });
    }
    let gray = !img.color().has_color();
    // ponytail: alpha is dropped, not composited on white; scans rarely carry it.
    let (raw, color) =
        if gray { (img.into_luma8().into_raw(), ExtendedColorType::L8) } else { (img.into_rgb8().into_raw(), ExtendedColorType::Rgb8) };
    let mut png = Vec::new();
    PngEncoder::new(&mut png).write_image(&raw, width, height, color).map_err(|e| e.to_string())?;
    Ok(Image { width, height, orientation, gray, jpeg: false, data: idat(&png) })
}

/// Component count of an 8-bit JPEG frame header (SOFn), `None` when absent or not 8-bit.
fn jpeg_frame(b: &[u8]) -> Option<u8> {
    let mut i = 2; // after SOI
    while i + 9 < b.len() {
        if b[i] != 0xFF {
            return None;
        }
        let marker = b[i + 1];
        if marker == 0xFF {
            i += 1; // fill byte
            continue;
        }
        if (0xC0..=0xCF).contains(&marker) && !matches!(marker, 0xC4 | 0xC8 | 0xCC) {
            return (b[i + 4] == 8).then_some(b[i + 9]);
        }
        i += 2 + u16::from_be_bytes([b[i + 2], b[i + 3]]) as usize;
    }
    None
}

/// The zlib data of all IDAT chunks of a PNG we just encoded (non-interlaced, so PDF's
/// PNG predictors read it as is).
fn idat(png: &[u8]) -> Vec<u8> {
    let mut out = Vec::new();
    let mut i = 8;
    while i + 12 <= png.len() {
        let len = u32::from_be_bytes([png[i], png[i + 1], png[i + 2], png[i + 3]]) as usize;
        if &png[i + 4..i + 8] == b"IDAT" {
            out.extend_from_slice(&png[i + 8..i + 8 + len]);
        }
        i += 12 + len;
    }
    out
}

/// PDF matrix `[a b c d e f]` placing the stored (unrotated) image so the page shows it
/// upright on a `w` x `h` page. With `(u, v)` a stored pixel position as fractions from the
/// top-left, the shown position is `x = p0 + p1 u + p2 v`, `y = q0 + q1 u + q2 v` (from the
/// top-left); image space has `u = s`, `v = 1 - t` and PDF's y axis points up.
fn placement(o: Orientation, w: f64, h: f64) -> [f64; 6] {
    let ([p0, p1, p2], [q0, q1, q2]) = match o {
        Orientation::NoTransforms => ([0., 1., 0.], [0., 0., 1.]),
        Orientation::FlipHorizontal => ([1., -1., 0.], [0., 0., 1.]),
        Orientation::FlipVertical => ([0., 1., 0.], [1., 0., -1.]),
        Orientation::Rotate180 => ([1., -1., 0.], [1., 0., -1.]),
        Orientation::Rotate90 => ([1., 0., -1.], [0., 1., 0.]),
        Orientation::Rotate270 => ([0., 0., 1.], [1., -1., 0.]),
        Orientation::Rotate90FlipH => ([0., 0., 1.], [0., 1., 0.]),
        Orientation::Rotate270FlipH => ([1., 0., -1.], [1., -1., 0.]),
    };
    [w * p1, -h * q1, -w * p2, h * q2, w * (p0 + p2), h * (1. - q0 - q2)]
}

/// A minimal PDF 1.4 writer: objects streamed to disk, cross-reference table at the end.
/// Object 1 is the catalog and 2 the page tree, both written last.
struct Pdf {
    out: BufWriter<File>,
    pos: u64,
    /// Byte offset of object `n` at index `n - 1`.
    offsets: Vec<u64>,
    kids: Vec<usize>,
}

impl Pdf {
    fn create(path: &Path) -> R<Self> {
        let file = File::create(path).map_err(|e| e.to_string())?;
        let mut pdf = Self { out: BufWriter::new(file), pos: 0, offsets: vec![0, 0], kids: Vec::new() };
        pdf.raw(b"%PDF-1.4\n%\xE2\xE3\xCF\xD3\n")?;
        Ok(pdf)
    }

    fn raw(&mut self, b: &[u8]) -> R<()> {
        self.out.write_all(b).map_err(|e| e.to_string())?;
        self.pos += b.len() as u64;
        Ok(())
    }

    fn reserve(&mut self) -> usize {
        self.offsets.push(0);
        self.offsets.len()
    }

    fn object(&mut self, n: usize, dict: &str, stream: Option<&[u8]>) -> R<()> {
        self.offsets[n - 1] = self.pos;
        self.raw(format!("{n} 0 obj\n{dict}").as_bytes())?;
        if let Some(data) = stream {
            self.raw(b"\nstream\n")?;
            self.raw(data)?;
            self.raw(b"\nendstream")?;
        }
        self.raw(b"\nendobj\n")
    }

    /// Adds a page showing `img` upright; returns its size in points.
    fn page(&mut self, img: &Image) -> R<[f64; 2]> {
        let (image, content, page) = (self.reserve(), self.reserve(), self.reserve());
        let (colors, space) = if img.gray { (1, "/DeviceGray") } else { (3, "/DeviceRGB") };
        let filter = if img.jpeg {
            "/Filter /DCTDecode".to_owned()
        } else {
            format!("/Filter /FlateDecode /DecodeParms << /Predictor 15 /Colors {colors} /BitsPerComponent 8 /Columns {} >>", img.width)
        };
        let dict = format!(
            "<< /Type /XObject /Subtype /Image /Width {} /Height {} /ColorSpace {space} /BitsPerComponent 8 {filter} /Length {} >>",
            img.width,
            img.height,
            img.data.len()
        );
        self.object(image, &dict, Some(&img.data))?;

        let sideways = matches!(
            img.orientation,
            Orientation::Rotate90 | Orientation::Rotate270 | Orientation::Rotate90FlipH | Orientation::Rotate270FlipH
        );
        let (w, h) = if sideways { (img.height, img.width) } else { (img.width, img.height) };
        let (w, h) = (round(w as f64 * PT_PER_PX), round(h as f64 * PT_PER_PX));
        let m = placement(img.orientation, w, h).map(round);
        let ops = format!("q {} {} {} {} {} {} cm /Im Do Q", m[0], m[1], m[2], m[3], m[4], m[5]);
        self.object(content, &format!("<< /Length {} >>", ops.len()), Some(ops.as_bytes()))?;
        let dict = format!(
            "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 {w} {h}] /Resources << /XObject << /Im {image} 0 R >> >> /Contents {content} 0 R >>"
        );
        self.object(page, &dict, None)?;
        self.kids.push(page);
        Ok([w, h])
    }

    fn finish(mut self) -> R<()> {
        let kids: Vec<String> = self.kids.iter().map(|k| format!("{k} 0 R")).collect();
        self.object(1, "<< /Type /Catalog /Pages 2 0 R >>", None)?;
        self.object(2, &format!("<< /Type /Pages /Kids [{}] /Count {} >>", kids.join(" "), kids.len()), None)?;
        let xref = self.pos;
        let size = self.offsets.len() + 1;
        let mut tail = format!("xref\n0 {size}\n0000000000 65535 f \n");
        for o in &self.offsets {
            tail.push_str(&format!("{o:010} 00000 n \n"));
        }
        tail.push_str(&format!("trailer\n<< /Size {size} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n"));
        self.raw(tail.as_bytes())?;
        let file = self.out.into_inner().map_err(|e| e.to_string())?;
        file.sync_all().map_err(|e| e.to_string())
    }
}

/// Three decimals keep page boxes exact enough and the PDF text short. Never `-0`.
fn round(v: f64) -> f64 {
    (v * 1000.0).round() / 1000.0 + 0.0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn placement_maps_corners_upright() {
        // Stored top-left (s=0, t=1) must land where each orientation shows it.
        let at = |o, s: f64, t: f64| {
            let [a, b, c, d, e, f] = placement(o, 10.0, 20.0);
            (a * s + c * t + e, b * s + d * t + f)
        };
        assert_eq!(at(Orientation::NoTransforms, 0.0, 1.0), (0.0, 20.0)); // top-left
        assert_eq!(at(Orientation::Rotate90, 0.0, 1.0), (10.0, 20.0)); // top-right
        assert_eq!(at(Orientation::Rotate180, 0.0, 1.0), (10.0, 0.0)); // bottom-right
        assert_eq!(at(Orientation::Rotate270, 0.0, 1.0), (0.0, 0.0)); // bottom-left
        assert_eq!(at(Orientation::Rotate90FlipH, 0.0, 1.0), (0.0, 20.0)); // transpose
        assert_eq!(round(-0.0).to_string(), "0");
    }
}
