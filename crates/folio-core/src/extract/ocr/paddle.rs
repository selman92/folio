//! PaddleOCR (PP-OCRv5 mobile detection + Latin recognition) on ONNX Runtime, CPU only.
//! Detection finds text lines as rotated rectangles; each line is cut out upright and read
//! by the CTC recogniser, whose time steps give the word positions.

use std::path::Path;

use image::{RgbImage, imageops::FilterType};
use ort::session::Session;
use ort::value::TensorRef;

use super::OcrWord;

pub const DET_MODEL: &str = "PP-OCRv5_mobile_det.onnx";
pub const REC_MODEL: &str = "latin_PP-OCRv5_mobile_rec.onnx";
/// The recogniser's config; its `character_dict` lists the output classes.
pub const REC_DICT: &str = "latin_PP-OCRv5_mobile_rec.yml";
#[cfg(windows)]
pub const ORT_LIB: &str = "onnxruntime.dll";
#[cfg(target_os = "macos")]
pub const ORT_LIB: &str = "libonnxruntime.dylib";
#[cfg(not(any(windows, target_os = "macos")))]
pub const ORT_LIB: &str = "libonnxruntime.so";

/// Detection runs on the page scaled so its longer side is at most this.
const DET_MAX_SIDE: f32 = 1920.0; // 1280 lost 15% of the scanned lease's words
// DBPostProcess settings from the model's inference.yml.
const DET_THRESH: f32 = 0.3;
const DET_BOX_THRESH: f32 = 0.6;
const DET_UNCLIP: f32 = 1.5;
const MAX_LINES: usize = 3000;
const REC_H: usize = 48;
/// Recogniser input width floor (PaddleOCR pads short lines to 320) and cap.
const REC_MIN_W: usize = 320;
const REC_MAX_W: usize = 3200;
/// Lines read with less mean confidence are dropped as noise.
const MIN_LINE_CONF: f32 = 0.3;

type R<T> = Result<T, String>;
/// Recognised characters: text, probability, CTC time step.
type Chars = Vec<(String, f32, usize)>;

pub struct Paddle {
    det: Session,
    rec: Session,
    /// Class `i + 1` is `dict[i]`; class 0 is the CTC blank, `dict.len() + 1` a space.
    dict: Vec<String>,
}

/// A text line: centre, unit direction of the text, and size along/across it, in pixels.
#[derive(Debug, Clone, Copy)]
struct Line {
    c: (f32, f32),
    u: (f32, f32),
    w: f32,
    h: f32,
}

impl Line {
    fn v(&self) -> (f32, f32) {
        (-self.u.1, self.u.0)
    }
    /// Image point at `s` along and `t` across the line, both measured from its centre.
    fn at(&self, s: f32, t: f32) -> (f32, f32) {
        let v = self.v();
        (self.c.0 + self.u.0 * s + v.0 * t, self.c.1 + self.u.1 * s + v.1 * t)
    }
}

impl Paddle {
    /// Loads ONNX Runtime and both models from `dir`.
    pub fn load(dir: &Path) -> R<Self> {
        let env = ort::init_from(dir.join(ORT_LIB))
            .map_err(|e| format!("loading ONNX Runtime: {e}"))?
            .build()
            .map_err(|e| format!("ONNX Runtime environment: {e}"))?;
        let session = |name: &str| -> R<Session> {
            // Every page and line has its own input shape, so cached memory patterns only pile
            // up (the scanned lease peaked at 963 MB with them, 652 MB without, same speed).
            Session::builder(&env)
                .map_err(|e| format!("session: {e}"))?
                .with_memory_pattern(false)
                .map_err(|e| format!("session: {e}"))?
                .commit_from_file(dir.join(name))
                .map_err(|e| format!("loading {name}: {e}"))
        };
        let (det, rec) = (session(DET_MODEL)?, session(REC_MODEL)?);
        let yml = std::fs::read_to_string(dir.join(REC_DICT)).map_err(|e| format!("{REC_DICT}: {e}"))?;
        let dict = parse_dict(&yml)?;
        Ok(Self { det, rec, dict })
    }

    /// Words in reading order with boxes as fractions of the image.
    pub fn recognize(&mut self, img: &RgbImage) -> R<Vec<OcrWord>> {
        let (iw, ih) = (img.width() as f32, img.height() as f32);
        let mut words = Vec::new();
        let mut last_row = None;
        for (row, line) in reading_order(self.detect(img)?) {
            let Some((chars, step)) = self.read_line(img, &line)? else { continue };
            let nl = last_row.is_some_and(|r| r != row);
            let line_words = split_words(&chars);
            if line_words.is_empty() {
                continue;
            }
            last_row = Some(row);
            for (i, (text, t0, t1, conf)) in line_words.into_iter().enumerate() {
                // Time steps to positions along the line, half a step of slack each side.
                let s0 = ((t0 as f32 - 0.5) * step).max(0.0) - line.w / 2.0;
                let s1 = ((t1 as f32 + 1.5) * step).min(line.w) - line.w / 2.0;
                let corners = [line.at(s0, -line.h / 2.0), line.at(s1, -line.h / 2.0), line.at(s0, line.h / 2.0), line.at(s1, line.h / 2.0)];
                let (x0, x1) = minmax(corners.iter().map(|p| p.0));
                let (y0, y1) = minmax(corners.iter().map(|p| p.1));
                let (x0, x1) = ((x0 / iw).clamp(0.0, 1.0), (x1 / iw).clamp(0.0, 1.0));
                let (y0, y1) = ((y0 / ih).clamp(0.0, 1.0), (y1 / ih).clamp(0.0, 1.0));
                words.push(OcrWord {
                    text,
                    rect: [x0 as f64, y0 as f64, (x1 - x0) as f64, (y1 - y0) as f64],
                    conf: conf as f64,
                    nl: nl && i == 0,
                });
            }
        }
        Ok(words)
    }

    /// Text lines found by the DB detector, in image pixels.
    fn detect(&mut self, img: &RgbImage) -> R<Vec<Line>> {
        let (w, h) = img.dimensions();
        let scale = (DET_MAX_SIDE / w.max(h) as f32).min(1.0);
        let round32 = |v: u32| (((v as f32 * scale) / 32.0).round() as u32).max(1) * 32;
        let (dw, dh) = (round32(w), round32(h));
        let small = image::imageops::resize(img, dw, dh, FilterType::Triangle);
        let (dw, dh) = (dw as usize, dh as usize);
        let plane = dw * dh;
        // BGR planes, ImageNet mean/std, as the model was trained.
        const MEAN: [f32; 3] = [0.485, 0.456, 0.406];
        const STD: [f32; 3] = [0.229, 0.224, 0.225];
        let mut input = vec![0f32; 3 * plane];
        for (x, y, p) in small.enumerate_pixels() {
            let i = y as usize * dw + x as usize;
            for c in 0..3 {
                input[c * plane + i] = (p[2 - c] as f32 / 255.0 - MEAN[c]) / STD[c];
            }
        }
        let tensor = TensorRef::from_array_view(([1usize, 3, dh, dw], &input[..])).map_err(|e| e.to_string())?;
        let outputs = self.det.run(ort::inputs![tensor]).map_err(|e| format!("detection: {e}"))?;
        let (shape, prob) = outputs[0].try_extract_tensor::<f32>().map_err(|e| e.to_string())?;
        if shape.iter().product::<i64>() != plane as i64 || prob.len() != plane {
            return Err(format!("detection output has shape {shape:?}"));
        }
        let (sx, sy) = (w as f32 / dw as f32, h as f32 / dh as f32);
        Ok(components(prob, dw, dh)
            .into_iter()
            .map(|l| {
                // Back to image pixels; the two scales differ slightly after rounding to 32.
                let u = (l.u.0 * sx, l.u.1 * sy);
                let v = l.v();
                let (ul, vl) = (u.0.hypot(u.1), (v.0 * sx).hypot(v.1 * sy));
                Line { c: (l.c.0 * sx, l.c.1 * sy), u: (u.0 / ul, u.1 / ul), w: l.w * ul, h: l.h * vl }
            })
            .collect())
    }

    /// Recognised characters of one line as (class, probability, time step), plus the
    /// width of one time step in line pixels. `None` for lines read as noise.
    fn read_line(&mut self, img: &RgbImage, line: &Line) -> R<Option<(Chars, f32)>> {
        let crop_w = ((REC_H as f32 * line.w / line.h).round() as usize).clamp(4, REC_MAX_W);
        let in_w = crop_w.max(REC_MIN_W);
        let plane = REC_H * in_w;
        let mut input = vec![0f32; 3 * plane]; // zero = the padding PaddleOCR uses
        // Supersample when shrinking a tall line so thin strokes survive.
        let k = ((line.h / REC_H as f32).ceil() as usize).clamp(1, 4);
        for j in 0..REC_H {
            for i in 0..crop_w {
                let mut acc = [0f32; 3];
                for a in 0..k {
                    for b in 0..k {
                        let s = ((i as f32 + (a as f32 + 0.5) / k as f32) / crop_w as f32 - 0.5) * line.w;
                        let t = ((j as f32 + (b as f32 + 0.5) / k as f32) / REC_H as f32 - 0.5) * line.h;
                        let px = bilinear(img, line.at(s, t));
                        for c in 0..3 {
                            acc[c] += px[c];
                        }
                    }
                }
                for c in 0..3 {
                    // BGR, scaled to -1..1.
                    let v = acc[2 - c] / (k * k) as f32;
                    input[c * plane + j * in_w + i] = (v / 255.0 - 0.5) / 0.5;
                }
            }
        }
        let tensor = TensorRef::from_array_view(([1usize, 3, REC_H, in_w], &input[..])).map_err(|e| e.to_string())?;
        let outputs = self.rec.run(ort::inputs![tensor]).map_err(|e| format!("recognition: {e}"))?;
        let (shape, probs) = outputs[0].try_extract_tensor::<f32>().map_err(|e| e.to_string())?;
        let [1, steps, classes] = shape[..] else {
            return Err(format!("recognition output has shape {shape:?}"));
        };
        let (steps, classes) = (steps as usize, classes as usize);
        if steps == 0 || classes != self.dict.len() + 2 || probs.len() != steps * classes {
            return Err(format!("recognition output {shape:?} does not match a {}-entry dictionary", self.dict.len()));
        }
        // Greedy CTC: best class per step, repeats collapsed, blanks dropped.
        let mut chars = Vec::new();
        let mut prev = 0;
        for t in 0..steps {
            let row = &probs[t * classes..(t + 1) * classes];
            let (best, p) = row.iter().copied().enumerate().fold((0, f32::MIN), |m, (i, p)| if p > m.1 { (i, p) } else { m });
            if best != 0 && best != prev {
                let ch = self.dict.get(best - 1).cloned().unwrap_or_else(|| " ".into());
                chars.push((ch, p, t));
            }
            prev = best;
        }
        let mean = chars.iter().map(|c| c.1).sum::<f32>() / chars.len().max(1) as f32;
        if chars.is_empty() || mean < MIN_LINE_CONF {
            return Ok(None);
        }
        // One time step covers this many pixels of the line's own width.
        let step = (in_w as f32 / steps as f32) * (line.w / crop_w as f32);
        Ok(Some((chars, step)))
    }
}

/// The `character_dict` list of a PaddleX inference.yml, one class per entry.
fn parse_dict(yml: &str) -> R<Vec<String>> {
    let mut lines = yml.lines().skip_while(|l| l.trim() != "character_dict:").skip(1);
    let mut dict = Vec::new();
    for l in lines.by_ref() {
        let Some(item) = l.trim_start().strip_prefix("- ") else { break };
        let item = if let Some(q) = item.strip_prefix('\'').and_then(|s| s.strip_suffix('\'')) {
            q.replace("''", "'")
        } else if item.starts_with('"') {
            serde_json::from_str(item).map_err(|e| format!("dictionary entry {item}: {e}"))?
        } else {
            item.to_owned()
        };
        dict.push(item);
    }
    if dict.is_empty() || dict.iter().any(|d| d.chars().count() != 1) {
        return Err("recognition dictionary is missing or malformed".into());
    }
    Ok(dict)
}

/// Connected regions of the probability map above `DET_THRESH`, as rotated rectangles in
/// map pixels, filtered and grown like PaddleOCR's DBPostProcess.
fn components(prob: &[f32], w: usize, h: usize) -> Vec<Line> {
    let mut seen = vec![false; prob.len()];
    let mut lines = Vec::new();
    let mut stack = Vec::new();
    let mut pixels: Vec<(usize, usize)> = Vec::new();
    for start in 0..prob.len() {
        if seen[start] || prob[start] <= DET_THRESH {
            continue;
        }
        if lines.len() >= MAX_LINES {
            break;
        }
        pixels.clear();
        seen[start] = true;
        stack.push(start);
        let mut score = 0f32;
        while let Some(i) = stack.pop() {
            let (x, y) = (i % w, i / w);
            pixels.push((x, y));
            score += prob[i];
            for (dx, dy) in [(-1i32, -1i32), (0, -1), (1, -1), (-1, 0), (1, 0), (-1, 1), (0, 1), (1, 1)] {
                let (nx, ny) = (x as i32 + dx, y as i32 + dy);
                if nx < 0 || ny < 0 || nx >= w as i32 || ny >= h as i32 {
                    continue;
                }
                let j = ny as usize * w + nx as usize;
                if !seen[j] && prob[j] > DET_THRESH {
                    seen[j] = true;
                    stack.push(j);
                }
            }
        }
        if score / (pixels.len() as f32) < DET_BOX_THRESH {
            continue;
        }
        if let Some(line) = fit_rect(&pixels) {
            lines.push(line);
        }
    }
    lines
}

/// The rectangle along the region's principal axis (axis-aligned for roundish regions),
/// unclipped by DB's ratio.
fn fit_rect(pixels: &[(usize, usize)]) -> Option<Line> {
    let n = pixels.len() as f32;
    let (mut sx, mut sy) = (0f32, 0f32);
    for &(x, y) in pixels {
        sx += x as f32 + 0.5;
        sy += y as f32 + 0.5;
    }
    let (cx, cy) = (sx / n, sy / n);
    let (mut xx, mut yy, mut xy) = (0f32, 0f32, 0f32);
    for &(x, y) in pixels {
        let (dx, dy) = (x as f32 + 0.5 - cx, y as f32 + 0.5 - cy);
        xx += dx * dx;
        yy += dy * dy;
        xy += dx * dy;
    }
    let (xx, yy, xy) = (xx / n, yy / n, xy / n);
    let spread = (((xx - yy) / 2.0).powi(2) + xy * xy).sqrt();
    let (major, minor) = ((xx + yy) / 2.0 + spread, (xx + yy) / 2.0 - spread);
    // Only clearly elongated regions get an angle; text runs left to right.
    let mut angle = if major > 2.0 * minor { 0.5 * (2.0 * xy).atan2(xx - yy) } else { 0.0 };
    if angle.abs() > std::f32::consts::FRAC_PI_4 {
        angle -= angle.signum() * std::f32::consts::FRAC_PI_2;
    }
    let u = (angle.cos(), angle.sin());
    let v = (-u.1, u.0);
    let (mut s0, mut s1, mut t0, mut t1) = (f32::MAX, f32::MIN, f32::MAX, f32::MIN);
    for &(x, y) in pixels {
        let (dx, dy) = (x as f32 + 0.5 - cx, y as f32 + 0.5 - cy);
        let (s, t) = (dx * u.0 + dy * u.1, dx * v.0 + dy * v.1);
        (s0, s1, t0, t1) = (s0.min(s - 0.5), s1.max(s + 0.5), t0.min(t - 0.5), t1.max(t + 0.5));
    }
    let (w, h) = (s1 - s0, t1 - t0);
    if w.min(h) < 3.0 {
        return None;
    }
    let grow = w * h * DET_UNCLIP / (2.0 * (w + h));
    let c = (cx + u.0 * (s0 + s1) / 2.0 + v.0 * (t0 + t1) / 2.0, cy + u.1 * (s0 + s1) / 2.0 + v.1 * (t0 + t1) / 2.0);
    Some(Line { c, u, w: w + 2.0 * grow, h: h + 2.0 * grow })
}

/// Lines top to bottom, grouped into rows of overlapping lines read left to right.
fn reading_order(mut lines: Vec<Line>) -> Vec<(usize, Line)> {
    lines.sort_by(|a, b| a.c.1.total_cmp(&b.c.1));
    let mut out: Vec<(usize, Line)> = Vec::with_capacity(lines.len());
    let mut row = 0;
    let mut row_y = f32::MIN;
    let mut row_h = 0f32;
    for l in lines {
        if l.c.1 - row_y > 0.5 * row_h.min(l.h) {
            row += 1;
            (row_y, row_h) = (l.c.1, l.h);
        }
        out.push((row, l));
    }
    out.sort_by(|a, b| a.0.cmp(&b.0).then(a.1.c.0.total_cmp(&b.1.c.0)));
    out
}

/// Words of a recognised line: text, first and last time step, mean confidence.
fn split_words(chars: &[(String, f32, usize)]) -> Vec<(String, usize, usize, f32)> {
    let mut words = Vec::new();
    for group in chars.split(|c| c.0 == " ") {
        if let (Some(first), Some(last)) = (group.first(), group.last()) {
            let text: String = group.iter().map(|c| c.0.as_str()).collect();
            let conf = group.iter().map(|c| c.1).sum::<f32>() / group.len() as f32;
            words.push((text, first.2, last.2, conf));
        }
    }
    words
}

fn bilinear(img: &RgbImage, (x, y): (f32, f32)) -> [f32; 3] {
    let (w, h) = (img.width() as i64, img.height() as i64);
    let (x, y) = (x - 0.5, y - 0.5);
    let (x0, y0) = (x.floor() as i64, y.floor() as i64);
    let (fx, fy) = (x - x0 as f32, y - y0 as f32);
    // Outside the image reads as white paper.
    let px = |xi: i64, yi: i64| -> [f32; 3] {
        if xi < 0 || yi < 0 || xi >= w || yi >= h {
            return [255.0; 3];
        }
        let p = img.get_pixel(xi as u32, yi as u32);
        [p[0] as f32, p[1] as f32, p[2] as f32]
    };
    let (a, b, c, d) = (px(x0, y0), px(x0 + 1, y0), px(x0, y0 + 1), px(x0 + 1, y0 + 1));
    std::array::from_fn(|i| (a[i] * (1.0 - fx) + b[i] * fx) * (1.0 - fy) + (c[i] * (1.0 - fx) + d[i] * fx) * fy)
}

fn minmax(it: impl Iterator<Item = f32>) -> (f32, f32) {
    it.fold((f32::MAX, f32::MIN), |(lo, hi), v| (lo.min(v), hi.max(v)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dictionary_entries_are_unquoted() {
        let yml = "PostProcess:\n  name: CTCLabelDecode\n  character_dict:\n  - '0'\n  - ''''\n  - '\"'\n  - İ\n  - ı\nOther: 1\n";
        assert_eq!(parse_dict(yml).unwrap(), ["0", "'", "\"", "İ", "ı"]);
        assert!(parse_dict("nothing: here").is_err());
    }

    #[test]
    fn skewed_bar_becomes_one_rotated_line() {
        // A 200 x 8 bar tilted by about 3 degrees.
        let (w, h) = (256, 64);
        let mut prob = vec![0f32; w * h];
        for x in 20..220usize {
            let yc = 30.0 + (x as f32 - 120.0) * 0.05;
            for y in 0..h {
                if (y as f32 - yc).abs() < 4.0 {
                    prob[y * w + x] = 0.9;
                }
            }
        }
        let lines = components(&prob, w, h);
        assert_eq!(lines.len(), 1);
        let l = lines[0];
        assert!((l.u.1.atan2(l.u.0).to_degrees() - 2.86).abs() < 0.5, "{l:?}");
        // Grown by DB's unclip ratio: 1.5 * area / perimeter on each side.
        assert!(l.w > 200.0 && l.h > 15.0 && l.h < 25.0, "{l:?}");
    }

    #[test]
    fn rows_read_left_to_right() {
        let line = |x: f32, y: f32| Line { c: (x, y), u: (1.0, 0.0), w: 50.0, h: 20.0 };
        let order: Vec<_> = reading_order(vec![line(300.0, 102.0), line(50.0, 100.0), line(50.0, 140.0)])
            .into_iter()
            .map(|(row, l)| (row, l.c.0 as i32))
            .collect();
        assert_eq!(order, [(1, 50), (1, 300), (2, 50)]);
    }
}
