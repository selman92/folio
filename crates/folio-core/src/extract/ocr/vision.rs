//! Apple Vision text recognition (macOS): accurate level, language correction on, word
//! boxes from `boundingBoxForRange:`. Self-contained so it can be type-checked on its own.
//! ponytail: never executed; written and type-checked on Windows against objc2-vision 0.3.

use std::io::Cursor;

use image::RgbaImage;
use objc2::rc::Retained;
use objc2::{AnyThread, msg_send};
use objc2_foundation::{NSArray, NSData, NSDictionary, NSError, NSRange, NSString};
use objc2_vision::{
    VNImageRequestHandler, VNRecognizeTextRequest, VNRectangleObservation, VNRequest, VNRequestTextRecognitionLevel,
};

pub struct VisionWord {
    pub text: String,
    /// x, y, w, h as fractions of the image, origin top-left.
    pub rect: [f64; 4],
    pub conf: f64,
    pub nl: bool,
}

/// Library languages (`eng`, `tur`) as Vision's identifiers; unsupported ones are dropped.
fn vision_langs(request: &VNRecognizeTextRequest, langs: &[String]) -> Retained<NSArray<NSString>> {
    let supported: Vec<String> = unsafe { request.supportedRecognitionLanguagesAndReturnError() }
        .map(|a| a.to_vec().iter().map(|s| s.to_string()).collect())
        .unwrap_or_default();
    let wanted: Vec<Retained<NSString>> = langs
        .iter()
        .filter_map(|l| match l.as_str() {
            "eng" => Some("en-US"),
            "tur" => Some("tr-TR"),
            _ => None,
        })
        .filter(|l| supported.iter().any(|s| s == l))
        .map(NSString::from_str)
        .collect();
    NSArray::from_retained_slice(&wanted)
}

pub fn recognize(img: &RgbaImage, langs: &[String]) -> Result<Vec<VisionWord>, String> {
    let mut png = Vec::new();
    img.write_to(&mut Cursor::new(&mut png), image::ImageFormat::Png).map_err(|e| e.to_string())?;
    let data = NSData::with_bytes(&png);
    let handler = VNImageRequestHandler::initWithData_options(VNImageRequestHandler::alloc(), &data, &NSDictionary::new());
    let request = VNRecognizeTextRequest::new();
    request.setRecognitionLevel(VNRequestTextRecognitionLevel::Accurate);
    request.setUsesLanguageCorrection(true);
    let languages = vision_langs(&request, langs);
    if !languages.is_empty() {
        request.setRecognitionLanguages(&languages);
    }
    let as_request: &VNRequest = &request;
    handler.performRequests_error(&NSArray::from_slice(&[as_request])).map_err(|e| e.to_string())?;

    let mut words = Vec::new();
    for line in request.results().map(|r| r.to_vec()).unwrap_or_default() {
        let Some(top) = line.topCandidates(1).firstObject() else { continue };
        let text = top.string().to_string();
        let conf = (top.confidence() as f64).clamp(0.0, 1.0);
        let mut first = true;
        // Words as UTF-16 ranges, the unit NSString ranges count in.
        let mut at = 0usize;
        for part in text.split(' ') {
            let len = part.encode_utf16().count();
            if !part.trim().is_empty() {
                let range = NSRange::new(at, len);
                let rect = unsafe {
                    let obs: Result<Retained<VNRectangleObservation>, Retained<NSError>> =
                        msg_send![&*top, boundingBoxForRange: range, error: _];
                    obs.ok().map(|o| o.boundingBox())
                };
                // Vision's origin is bottom-left; the app's is top-left.
                let rect = rect.map(|r| [r.origin.x, 1.0 - r.origin.y - r.size.height, r.size.width, r.size.height]);
                if let Some(rect) = rect.filter(|r| r.iter().all(|v| v.is_finite())) {
                    let [x, y, w, h] = rect.map(|v| v.clamp(0.0, 1.0));
                    let rect = [x, y, w.min(1.0 - x), h.min(1.0 - y)];
                    words.push(VisionWord { text: part.trim().to_owned(), rect, conf, nl: first && !words.is_empty() });
                    first = false;
                }
            }
            at += len + 1;
        }
    }
    Ok(words)
}
