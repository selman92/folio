//! OCR engines behind one call: Apple Vision on macOS, PaddleOCR on ONNX Runtime everywhere
//! else (`FOLIO_OCR_ENGINE=paddle` forces Paddle on macOS too). Runs inside the worker.

mod paddle;
#[cfg(target_os = "macos")]
mod vision;

use std::path::PathBuf;

use image::DynamicImage;

type R<T> = Result<T, String>;

/// Paddle recognition models by script: the name the worker reports, and PaddlePaddle's model
/// name (`<stem>.onnx` + `<stem>.yml` in the models directory). Latin is required and first;
/// the others are optional. Coverage, from each model's dictionary:
/// - latin: English, Turkish and the other Latin-script languages;
/// - cyrillic: Bulgarian, Russian, Ukrainian, Belarusian, Serbian, Macedonian, Kazakh, Mongolian;
/// - eslav: Russian, Ukrainian, Belarusian (a subset of cyrillic's letters; no language maps
///   to it, see `script_for_language`, but it can be asked for by name);
/// - greek; arabic: Arabic, Persian, Urdu; devanagari: Hindi, Marathi, Nepali; korean;
///   thai; tamil; telugu; chinese: Simplified and Traditional Chinese and Japanese kana.
pub const SCRIPTS: &[(&str, &str)] = &[
    (LATIN, "latin_PP-OCRv5_mobile_rec"),
    ("cyrillic", "cyrillic_PP-OCRv5_mobile_rec"),
    ("eslav", "eslav_PP-OCRv5_mobile_rec"),
    ("greek", "el_PP-OCRv5_mobile_rec"),
    ("arabic", "arabic_PP-OCRv5_mobile_rec"),
    ("korean", "korean_PP-OCRv5_mobile_rec"),
    ("devanagari", "devanagari_PP-OCRv5_mobile_rec"),
    ("thai", "th_PP-OCRv5_mobile_rec"),
    ("tamil", "ta_PP-OCRv5_mobile_rec"),
    ("telugu", "te_PP-OCRv5_mobile_rec"),
    ("chinese", "PP-OCRv5_mobile_rec"),
];
pub const LATIN: &str = "latin";
/// Asks the engine to pick the script itself.
pub const AUTO: &str = "auto";

/// The script model that reads text in language `code` (ISO 639-1); Latin for any other code.
pub fn script_for_language(code: &str) -> &'static str {
    match code {
        // ponytail: Serbian is also printed in Latin letters (č ć đ š ž), which the Cyrillic
        // model lacks; leave the language unset (auto-detect) for a Latin-script Serbian receipt.
        // East Slavic too: on a Russian receipt photo eslav read case better but letters worse
        // (Щ as Ш, Чек as Чеk) than cyrillic, which auto-detect picks anyway.
        "bg" | "sr" | "mk" | "kk" | "mn" | "ru" | "uk" | "be" => "cyrillic",
        "el" => "greek",
        "ar" | "fa" | "ur" => "arabic",
        "hi" | "mr" | "ne" => "devanagari",
        "ko" => "korean",
        "th" => "thai",
        "ta" => "tamil",
        "te" => "telugu",
        "zh" | "ja" => "chinese",
        _ => LATIN,
    }
}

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
    /// Paddle recogniser: a `SCRIPTS` name or `AUTO`. Once `AUTO` finds another script than
    /// Latin, that script reads the pages that follow without probing again (pages of one
    /// document share a script; staying on `AUTO` costs Latin pages nothing).
    script: String,
    engine: Option<Result<Engine, String>>,
}

impl Ocr {
    pub fn new(langs: Vec<String>, script: Option<String>) -> Self {
        Self { langs, script: script.unwrap_or_else(|| LATIN.into()), engine: None }
    }

    /// Words in reading order and the Paddle script that read them (`None` for Vision), or
    /// `Err` with the reason when no engine can run (models or runtime missing); the caller
    /// flags the page rather than failing.
    pub fn recognize(&mut self, img: &DynamicImage) -> R<Result<(Vec<OcrWord>, Option<&'static str>), String>> {
        let engine = self.engine.get_or_insert_with(load);
        match engine {
            Err(why) => Ok(Err(why.clone())),
            Ok(Engine::Paddle(p)) => {
                let (words, script) = p.recognize(&img.to_rgb8(), &self.script)?;
                if script != LATIN {
                    self.script = script.into();
                }
                Ok(Ok((words, Some(script))))
            }
            // ponytail: Vision reads the library languages, never the receipt's script; pass
            // `script_for_language` codes to Vision if macOS receipts in other scripts misread.
            #[cfg(target_os = "macos")]
            Ok(Engine::Vision) => vision::recognize(&img.to_rgba8(), &self.langs).map(|words| {
                Ok((words.into_iter().map(|w| OcrWord { text: w.text, rect: w.rect, conf: w.conf, nl: w.nl }).collect(), None))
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
/// Complete means the detector, the Latin recogniser and the runtime; other scripts are optional.
fn models_dir() -> Option<PathBuf> {
    let [rec, dict] = paddle::rec_files(SCRIPTS[0].1);
    let complete = |d: &PathBuf| [paddle::DET_MODEL, &rec, &dict, paddle::ORT_LIB].iter().all(|f| d.join(f).is_file());
    if let Some(p) = std::env::var_os("FOLIO_OCR_MODELS") {
        return Some(PathBuf::from(p)).filter(complete);
    }
    let exe = std::env::current_exe().ok()?;
    let dir = exe.parent()?.to_path_buf();
    std::iter::once(dir.join("ocr-models"))
        .chain(dir.ancestors().filter(|_| cfg!(debug_assertions)).map(|a| a.join("vendor").join("ocr-models")))
        .find(complete)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn languages_map_to_installed_script_names() {
        for (code, script) in [("bg", "cyrillic"), ("mk", "cyrillic"), ("ru", "cyrillic"), ("uk", "cyrillic"), ("el", "greek"), ("fa", "arabic"), ("hi", "devanagari"), ("ja", "chinese"), ("ko", "korean"), ("th", "thai"), ("tr", LATIN), ("en", LATIN), ("xx", LATIN), ("", LATIN)] {
            assert_eq!(script_for_language(code), script, "{code}");
        }
        for code in ["bg", "ru", "el", "ar", "hi", "ko", "th", "ta", "te", "zh", "de"] {
            assert!(SCRIPTS.iter().any(|s| s.0 == script_for_language(code)), "{code}");
        }
    }
}
