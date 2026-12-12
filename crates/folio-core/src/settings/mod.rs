//! Per-library settings, stored as one JSON row (`006_settings.sql`). Read by extraction
//! (OCR languages), suggestions (AI provider and exclusions) and the UI.

use rusqlite::OptionalExtension;

use crate::contract::{AiProvider, CliPreset, Settings};
use crate::db::{Library, now_ms};
use crate::error::FolioError;

/// `getSettings`: the stored settings, defaults for anything not stored yet.
pub fn get(lib: &Library) -> Result<Settings, FolioError> {
    let json: Option<String> = lib.read(|c| {
        Ok(c.query_row("SELECT json FROM settings WHERE library_id = ?1", [lib.id()], |r| r.get(0)).optional()?)
    })?;
    json.map_or_else(|| Ok(Settings::default()), |j| Ok(serde_json::from_str(&j)?))
}

/// `updateSettings`: validates and replaces the whole settings document; returns it.
pub fn update(lib: &Library, settings: Settings) -> Result<Settings, FolioError> {
    validate(&settings)?;
    let json = serde_json::to_string(&settings)?;
    lib.write(|tx| {
        tx.execute(
            "INSERT INTO settings (library_id, json, updated_at) VALUES (?1, ?2, ?3)
             ON CONFLICT (library_id) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at",
            (lib.id(), &json, now_ms()),
        )?;
        Ok(())
    })?;
    Ok(settings)
}

fn validate(s: &Settings) -> Result<(), FolioError> {
    if s.ocr_languages.is_empty() {
        return Err(FolioError::Invalid("choose at least one OCR language".into()));
    }
    // Codes reach the OCR engine's command line: Tesseract names only (`eng`, `chi_sim`).
    if let Some(bad) = s
        .ocr_languages
        .iter()
        .find(|l| l.len() < 3 || l.len() > 16 || !l.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_'))
    {
        return Err(FolioError::Invalid(format!("{bad:?} is not an OCR language code")));
    }
    if s.ai.provider == AiProvider::Cli {
        // Plan §07: a CLI agent usually calls a cloud model, so it needs explicit opt-in.
        if s.ai.disclosure_accepted_at.is_none() {
            return Err(FolioError::Invalid("enabling a CLI provider requires accepting the disclosure".into()));
        }
        if s.ai.cli_preset == CliPreset::Custom && s.ai.cli_command.trim().is_empty() {
            return Err(FolioError::Invalid("a custom CLI provider needs a command".into()));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::new_id;

    #[test]
    fn settings_round_trip_with_defaults_and_validation() {
        let dir = std::env::temp_dir().join(new_id("folio-settings-test"));
        let lib = Library::open(&dir).unwrap();

        assert_eq!(get(&lib).unwrap(), Settings::default());
        assert_eq!(get(&lib).unwrap().ocr_languages, ["eng", "tur"]);
        assert_eq!(get(&lib).unwrap().ai.provider, AiProvider::Off, "AI is opt-in");

        let mut s = Settings { hide_thumbnails: true, ocr_languages: vec!["deu".into()], ..Settings::default() };
        s.ai.provider = AiProvider::Rules;
        assert_eq!(update(&lib, s.clone()).unwrap(), s);
        assert_eq!(get(&lib).unwrap(), s);

        let refused = |f: &dyn Fn(&mut Settings)| {
            let mut bad = s.clone();
            f(&mut bad);
            assert_eq!(update(&lib, bad).unwrap_err().class(), "invalid");
            assert_eq!(get(&lib).unwrap(), s, "a refused update changes nothing");
        };
        refused(&|b| b.ocr_languages.clear());
        refused(&|b| b.ocr_languages = vec!["eng --psm 0".into()]);
        refused(&|b| b.ai.provider = AiProvider::Cli);
        refused(&|b| {
            b.ai.provider = AiProvider::Cli;
            b.ai.cli_preset = CliPreset::Custom;
            b.ai.disclosure_accepted_at = Some(1);
        });

        s.ai.provider = AiProvider::Cli;
        s.ai.disclosure_accepted_at = Some(now_ms());
        update(&lib, s.clone()).unwrap();
        assert_eq!(get(&lib).unwrap(), s);

        // A row written by an older build lacks newer fields: they take their defaults.
        lib.write(|tx| Ok(tx.execute("UPDATE settings SET json = '{\"hideThumbnails\":true}'", [])?)).unwrap();
        assert_eq!(get(&lib).unwrap(), Settings { hide_thumbnails: true, ..Settings::default() });

        drop(lib);
        let _ = std::fs::remove_dir_all(dir);
    }
}
