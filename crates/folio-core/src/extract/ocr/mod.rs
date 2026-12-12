//! OCR engines behind one call: Apple Vision on macOS, PaddleOCR on ONNX Runtime everywhere
//! else (`FOLIO_OCR_ENGINE=paddle` forces Paddle on macOS too). Runs inside the worker.

mod paddle;
#[cfg(target_os = "macos")]
mod vision;

use std::path::PathBuf;

use image::DynamicImage;

type R<T> = Result<T, String>;

/// A recognised word: box as x, y, w, h fractions of the image (origin top-left),
/// confidence 0..1, and whether it starts a new line.
#[derive(Debug, Clone, PartialEq)]
pub struct OcrWord {
    pub text: String,
    pub rect: [f64; 4],
    pub conf: f64,
    pub nl: bool,
}

enum Engine {
    Paddle(paddle::Paddle),
    #[cfg(target_os = "macos")]
    Vision,
}

/// The engine for one worker run, loaded on first use.
pub struct Ocr {
    /// Library OCR languages (`eng`, `tur`, ...). Vision uses them; the Latin Paddle model
    /// covers them all.
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    langs: Vec<String>,
    engine: Option<Result<Engine, String>>,
}

impl Ocr {
    pub fn new(langs: Vec<String>) -> Self {
        Self { langs, engine: None }
    }

    /// Words in reading order, or `Err` with the reason when no engine can run (models or
    /// runtime missing); the caller flags the page rather than failing.
    pub fn recognize(&mut self, img: &DynamicImage) -> R<Result<Vec<OcrWord>, String>> {
        let engine = self.engine.get_or_insert_with(load);
        match engine {
            Err(why) => Ok(Err(why.clone())),
            Ok(Engine::Paddle(p)) => p.recognize(&img.to_rgb8()).map(Ok),
            #[cfg(target_os = "macos")]
            Ok(Engine::Vision) => vision::recognize(&img.to_rgba8(), &self.langs).map(|words| {
                Ok(words.into_iter().map(|w| OcrWord { text: w.text, rect: w.rect, conf: w.conf, nl: w.nl }).collect())
            }),
        }
    }
}

fn load() -> Result<Engine, String> {
    #[cfg(target_os = "macos")]
    if std::env::var("FOLIO_OCR_ENGINE").as_deref() != Ok("paddle") {
        return Ok(Engine::Vision);
    }
    let dir = models_dir().ok_or("OCR models not found")?;
    paddle::Paddle::load(&dir).map(Engine::Paddle)
}

/// `FOLIO_OCR_MODELS` if set (exclusively), else `ocr-models` next to the executable; debug
/// builds also try `vendor/ocr-models` in an ancestor directory (development checkouts).
/// Release builds never walk up (`onnxruntime.dll` is loaded from here; see `bind_pdfium`).
fn models_dir() -> Option<PathBuf> {
    let complete = |d: &PathBuf| [paddle::DET_MODEL, paddle::REC_MODEL, paddle::REC_DICT, paddle::ORT_LIB].iter().all(|f| d.join(f).is_file());
    if let Some(p) = std::env::var_os("FOLIO_OCR_MODELS") {
        return Some(PathBuf::from(p)).filter(complete);
    }
    let exe = std::env::current_exe().ok()?;
    let dir = exe.parent()?.to_path_buf();
    std::iter::once(dir.join("ocr-models"))
        .chain(dir.ancestors().filter(|_| cfg!(debug_assertions)).map(|a| a.join("vendor").join("ocr-models")))
        .find(complete)
}
