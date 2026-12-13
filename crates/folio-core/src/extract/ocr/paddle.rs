//! PaddleOCR (PP-OCRv5 mobile detection + one recogniser per script) on ONNX Runtime, CPU
//! only. Detection finds text lines as rotated rectangles; each line is cut out upright and
//! read by the CTC recogniser, whose time steps give the word positions.

use std::path::{Path, PathBuf};

use image::{RgbImage, imageops::FilterType};
use ort::environment::Environment;
use ort::session::Session;
use ort::session::builder::GraphOptimizationLevel;
use ort::value::TensorRef;

use super::{AUTO, LATIN, OcrWord, SCRIPTS};

pub const DET_MODEL: &str = "PP-OCRv5_mobile_det.onnx";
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
/// Auto-detect (`qualities`, `latin_misread`): characters per CTC time step of a fully read
/// line, and the line quality under which a line counts as misread.
const FULL_DENSITY: f32 = 0.3;
const LOW_QUALITY: f32 = 0.6;
/// Auto-detect: lines re-read by every other script model when the Latin reading is poor.
const PROBE_LINES: usize = 8;
/// Auto-detect: another script wins only by this much mean confidence over Latin.
const PROBE_MARGIN: f32 = 0.05;

type R<T> = Result<T, String>;
/// Recognised characters: text, probability, CTC time step.
type Chars = Vec<(String, f32, usize)>;

/// `<stem>.onnx` and its `<stem>.yml`, whose `character_dict` lists the output classes.
pub fn rec_files(stem: &str) -> [String; 2] {
    [format!("{stem}.onnx"), format!("{stem}.yml")]
}

pub struct Paddle {
    env: Environment,
    dir: PathBuf,
    det: Session,
    /// Recognisers by index into `SCRIPTS`, loaded on first use (Latin at once); `Err` keeps
    /// why one cannot load (an optional model that is not installed).
    recs: Vec<Option<Result<Rec, String>>>,
}

struct Rec {
    session: Session,
    /// Class `i + 1` is `dict[i]`; class 0 is the CTC blank, `dict.len() + 1` a space.
    dict: Vec<String>,
}

/// One detected line as a recogniser read it: characters, the width of one time step in
/// line pixels, and the mean character confidence. `None` when nothing was read.
type LineRead = Option<(Chars, f32, f32)>;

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

fn session(env: &Environment, path: &Path) -> R<Session> {
    // Every page and line has its own input shape, so cached memory patterns only pile
    // up (the scanned lease peaked at 963 MB with them, 652 MB without, same speed).
    // Basic graph optimisation only: the full level costs more at load than it saves on a
    // page (a 12 MP Cyrillic receipt read in 1.3 s instead of 1.6, detected in 3.2 s not 3.5).
    Session::builder(env)
        .map_err(|e| format!("session: {e}"))?
        .with_memory_pattern(false)
        .map_err(|e| format!("session: {e}"))?
        .with_optimization_level(GraphOptimizationLevel::Level1)
        .map_err(|e| format!("session: {e}"))?
        .commit_from_file(path)
        .map_err(|e| format!("loading {}: {e}", path.display()))
}

/// The recogniser for `SCRIPTS[i]` from `dir`; a clear `Err` when it is not installed.
fn load_rec(env: &Environment, dir: &Path, i: usize) -> R<Rec> {
    let (script, stem) = SCRIPTS[i];
    let [onnx, yml] = rec_files(stem).map(|f| dir.join(f));
    if !onnx.is_file() || !yml.is_file() {
        return Err(format!("the {script} OCR model is not installed"));
    }
    let dict = parse_dict(&std::fs::read_to_string(&yml).map_err(|e| format!("{}: {e}", yml.display()))?)?;
    Ok(Rec { session: session(env, &onnx)?, dict })
}

impl Paddle {
    /// Loads ONNX Runtime, the detector and the Latin recogniser from `dir`.
    pub fn load(dir: &Path) -> R<Self> {
        let env = ort::init_from(dir.join(ORT_LIB))
            .map_err(|e| format!("loading ONNX Runtime: {e}"))?
            .build()
            .map_err(|e| format!("ONNX Runtime environment: {e}"))?;
        let det = session(&env, &dir.join(DET_MODEL))?;
        let mut p = Self { env, dir: dir.to_path_buf(), det, recs: SCRIPTS.iter().map(|_| None).collect() };
        p.rec(0)?;
        Ok(p)
    }

    /// The recogniser for `SCRIPTS[i]`, loaded on first use.
    fn rec(&mut self, i: usize) -> R<&mut Rec> {
        let (env, dir) = (&self.env, &self.dir);
        self.recs[i].get_or_insert_with(|| load_rec(env, dir, i)).as_mut().map_err(|e| e.clone())
    }

    /// Words in reading order with boxes as fractions of the image, and the script read.
    /// `script` is a `SCRIPTS` name, or `AUTO` to pick one; a model that is not installed
    /// reads as Latin.
    pub fn recognize(&mut self, img: &RgbImage, script: &str) -> R<(Vec<OcrWord>, &'static str)> {
        // Detection and cropping run once per page, whichever recognisers read it.
        let lines = reading_order(self.detect(img)?);
        let crops: Vec<Crop> = lines.iter().map(|(_, line)| crop(img, line)).collect();
        let all: Vec<&Crop> = crops.iter().collect();
        let (i, reads) = match SCRIPTS.iter().position(|s| s.0 == script) {
            _ if script == AUTO => self.auto(&all)?,
            Some(i) if self.rec(i).is_ok() => (i, self.read_lines(&all, i)?),
            _ => {
                eprintln!("folio-worker: no {script} OCR model; reading as {LATIN}");
                (0, self.read_lines(&all, 0)?)
            }
        };
        Ok((words(img, &lines, reads), SCRIPTS[i].0))
    }

    /// Reads with Latin; when that reading looks poor (`latin_misread`), the lines Latin read
    /// worst are re-read by every other installed script model, and the page is read again by
    /// the best of them if it beats Latin on those lines and then on the whole page.
    // ponytail: one script per page; per-line script choice if mixed-script pages matter.
    fn auto(&mut self, crops: &[&Crop]) -> R<(usize, Vec<LineRead>)> {
        let latin = self.read_lines(crops, 0)?;
        let q = qualities(&latin, crops, true);
        if !latin_misread(&q) {
            return Ok((0, latin));
        }
        let mut worst: Vec<usize> = (0..crops.len()).collect();
        worst.sort_by(|&a, &b| q[a].total_cmp(&q[b]));
        worst.truncate(PROBE_LINES);
        let sample: Vec<&Crop> = worst.iter().map(|&j| crops[j]).collect();
        let mean = |reads: &[LineRead], crops: &[&Crop], i: usize| {
            qualities(reads, crops, i == 0).iter().sum::<f32>() / reads.len().max(1) as f32
        };
        let mut best = (0, worst.iter().map(|&j| q[j]).sum::<f32>() / worst.len().max(1) as f32 + PROBE_MARGIN);
        // About 0.2 s a model, mostly loading and warming it up; loading them side by side in
        // threads measured no faster. eslav's dictionary is a subset of cyrillic's: not probed.
        for i in (1..SCRIPTS.len()).filter(|&i| SCRIPTS[i].0 != "eslav") {
            let Ok(rec) = self.rec(i) else { continue }; // not installed
            let score = mean(&rec.read_lines(&sample)?, &sample, i);
            if score > best.1 {
                best = (i, score);
            }
        }
        if best.0 == 0 {
            return Ok((0, latin));
        }
        let other = self.read_lines(crops, best.0)?;
        Ok(if mean(&other, crops, best.0) > mean(&latin, crops, 0) { (best.0, other) } else { (0, latin) })
    }
}

/// How well each line was read, 0..1: its mean character confidence, scaled down when it
/// decoded fewer characters than its width holds. A recogniser turns glyphs it does not know
/// into CTC blanks or spaces, so `Хляб Добруджа 500г 1,89` reads to Latin as a confident
/// `  500 1,89`; only the non-space characters per time step (0.27 for receipt type and up to
/// 0.45 for book type when read, about 0.1 there) show what is missing.
/// For a Latin reading (`latin`), the quality is also scaled by the share of its letters that
/// are Latin: the Latin model knows Greek lower case and reads Greek text with it, confidently
/// and densely, losing only the capitals and accented letters.
fn qualities(reads: &[LineRead], crops: &[&Crop], latin: bool) -> Vec<f32> {
    reads
        .iter()
        .zip(crops)
        .map(|(read, crop)| {
            read.as_ref().map_or(0.0, |(chars, step, conf)| {
                let density = chars.iter().filter(|c| c.0 != " ").count() as f32 * step / crop.line_w;
                let letters = chars.iter().filter_map(|c| c.0.chars().next()).filter(|c| c.is_alphabetic());
                let (all, own) = letters.fold((0, 0), |(a, o), c| (a + 1, o + usize::from(!latin || is_latin(c))));
                conf * (density / FULL_DENSITY).min(1.0) * if all == 0 { 1.0 } else { own as f32 / all as f32 }
            })
        })
        .collect()
}

/// Whether a Latin reading looks like text in another script: more than a fifth of the page's
/// lines (at least 3) read under `LOW_QUALITY`.
fn latin_misread(quality: &[f32]) -> bool {
    let low = quality.iter().filter(|&&q| q < LOW_QUALITY).count();
    quality.len() >= 3 && low * 5 > quality.len()
}

/// Basic Latin through Latin Extended-B, IPA, and Latin Extended Additional (Vietnamese).
fn is_latin(c: char) -> bool {
    c <= '\u{2AF}' || ('\u{1E00}'..='\u{1EFF}').contains(&c)
}

/// Words of the lines read at `MIN_LINE_CONF` or better, rows broken with `nl`.
fn words(img: &RgbImage, lines: &[(usize, Line)], reads: Vec<LineRead>) -> Vec<OcrWord> {
    let (iw, ih) = (img.width() as f32, img.height() as f32);
    let mut words = Vec::new();
    let mut last_row = None;
    for (&(row, line), read) in lines.iter().zip(reads) {
        let Some((chars, step, _)) = read.filter(|r| r.2 >= MIN_LINE_CONF) else { continue };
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
    words
}

impl Paddle {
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

    fn read_lines(&mut self, crops: &[&Crop], i: usize) -> R<Vec<LineRead>> {
        self.rec(i)?.read_lines(crops)
    }
}

impl Rec {
    fn read_lines(&mut self, crops: &[&Crop]) -> R<Vec<LineRead>> {
        crops.iter().map(|c| self.read_line(c)).collect()
    }

    /// Recognised characters of one line as (class, probability, time step), the width of
    /// one time step in line pixels and the mean confidence.
    fn read_line(&mut self, crop: &Crop) -> R<LineRead> {
        let Crop { input, in_w, crop_w, line_w } = crop;
        let rec = self;
        let tensor = TensorRef::from_array_view(([1usize, 3, REC_H, *in_w], &input[..])).map_err(|e| e.to_string())?;
        let outputs = rec.session.run(ort::inputs![tensor]).map_err(|e| format!("recognition: {e}"))?;
        let (shape, probs) = outputs[0].try_extract_tensor::<f32>().map_err(|e| e.to_string())?;
        let [1, steps, classes] = shape[..] else {
            return Err(format!("recognition output has shape {shape:?}"));
        };
        let (steps, classes) = (steps as usize, classes as usize);
        if steps == 0 || classes != rec.dict.len() + 2 || probs.len() != steps * classes {
            return Err(format!("recognition output {shape:?} does not match a {}-entry dictionary", rec.dict.len()));
        }
        // Greedy CTC: best class per step, repeats collapsed, blanks dropped.
        let mut chars = Vec::new();
        let mut prev = 0;
        for t in 0..steps {
            let row = &probs[t * classes..(t + 1) * classes];
            let (best, p) = row.iter().copied().enumerate().fold((0, f32::MIN), |m, (i, p)| if p > m.1 { (i, p) } else { m });
            if best != 0 && best != prev {
                let ch = rec.dict.get(best - 1).cloned().unwrap_or_else(|| " ".into());
                chars.push((ch, p, t));
            }
            prev = best;
        }
        if chars.is_empty() {
            return Ok(None);
        }
        let mean = chars.iter().map(|c| c.1).sum::<f32>() / chars.len() as f32;
        // One time step covers this many pixels of the line's own width.
        let step = (*in_w as f32 / steps as f32) * (line_w / *crop_w as f32);
        Ok(Some((chars, step, mean)))
    }
}

/// One line cut out upright as recogniser input: `3 x REC_H x in_w`, BGR scaled to -1..1, the
/// line in the first `crop_w` columns and zero padding after; `line_w` is its width in pixels.
struct Crop {
    input: Vec<f32>,
    in_w: usize,
    crop_w: usize,
    line_w: f32,
}

fn crop(img: &RgbImage, line: &Line) -> Crop {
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
    Crop { input, in_w, crop_w, line_w: line.w }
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
    // One character per class, except the Chinese model's few flag emoji (two code points).
    if dict.is_empty() || dict.iter().any(|d| !(1..=2).contains(&d.chars().count())) {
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
        // The Chinese model's flag emoji are two code points; longer entries are malformed.
        assert_eq!(parse_dict("character_dict:\n- 🇨🇳\n").unwrap(), ["🇨🇳"]);
        assert!(parse_dict("character_dict:\n- abc\n").is_err());
    }

    #[test]
    fn latin_misreads_are_sparse_or_foreign_lines() {
        // 300 px of line, one time step per 4 px: 75 steps, which 0.3 * 75 ≈ 23 characters fill.
        let crop = Crop { input: vec![], in_w: 0, crop_w: 0, line_w: 300.0 };
        let read = |s: &str| Some((s.chars().map(|c| (c.to_string(), 0.95, 0)).collect(), 4.0, 0.95));
        let quality = |reads: &[LineRead], latin| qualities(reads, &vec![&crop; reads.len()], latin);
        // Fully read Latin, and a Cyrillic line Latin read as only its digits (`  500 1,89`).
        let [full, sparse] = quality(&[read("Vollmilch frisch 3,5% 1L 1,19"), read("  500 1,89")], true)[..] else {
            panic!()
        };
        assert!(full > 0.9 && sparse < LOW_QUALITY, "{full} {sparse}");
        // Greek read densely by the Latin model counts by its Latin letters only, but not
        // when read by the Greek model; a line read as nothing counts 0.
        let greek = [read("ψωμί ολικής άλεσης 500γρ 1,89")];
        assert!(quality(&greek, true)[0] < 0.1);
        assert!(quality(&greek, false)[0] > 0.9);
        assert_eq!(quality(&[None], true), [0.0]);
        // More than a fifth of at least 3 lines low.
        assert!(!latin_misread(&[0.9, 0.9, 0.9, 0.9, 0.1]));
        assert!(latin_misread(&[0.9, 0.9, 0.9, 0.1, 0.1]));
        assert!(!latin_misread(&[0.1, 0.1]));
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
