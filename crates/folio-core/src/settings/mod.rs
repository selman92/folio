//! Per-library settings, stored as one JSON row (`006_settings.sql`). Read by extraction
//! (OCR languages), suggestions (AI provider and exclusions) and the UI.

//!
//! Consent to run a CLI provider is not a renderer-settable field: `suggest::enable_cli_provider`
//! (host confirmation dialog) stores it beside the settings document as `cliConsent`, a hash
//! of the exact preset, command and resolved argv the user saw, and nothing spawns unless the
//! command about to run hashes the same.

use rusqlite::{Connection, OptionalExtension};
use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::contract::{AiProvider, CliPreset, Settings};
use crate::db::{Library, now_ms};
use crate::error::FolioError;

/// Key of the consent hash in the stored JSON; not part of the contract `Settings`.
const CONSENT: &str = "cliConsent";

/// `getSettings`: the stored settings, defaults for anything not stored yet.
pub fn get(lib: &Library) -> Result<Settings, FolioError> {
    Ok(lib.read(|c| stored(c, lib.id()))?.0)
}

/// `updateSettings`: validates and replaces the whole settings document; returns what was
/// stored. The renderer cannot grant CLI consent: with provider `cli` it may only re-send the
/// stored preset, command and acceptance unchanged; switching it on, retargeting it or a
/// different acceptance is `Invalid`. Any other provider stores acceptance as cleared.
pub fn update(lib: &Library, mut settings: Settings) -> Result<Settings, FolioError> {
    lib.write(|tx| {
        let (old, consent) = stored(tx, lib.id())?;
        let (new, old_ai) = (&mut settings.ai, &old.ai);
        let consent = if new.provider == AiProvider::Cli {
            let unchanged = old_ai.provider == AiProvider::Cli
                && new.cli_preset == old_ai.cli_preset
                && new.cli_command == old_ai.cli_command
                && new.disclosure_accepted_at == old_ai.disclosure_accepted_at;
            if !unchanged {
                return Err(FolioError::Invalid("the CLI provider can only be turned on with your confirmation".into()));
            }
            if consent.is_none() {
                // An older or restored row without consent: it could never run; say so.
                new.provider = AiProvider::Off;
                new.disclosure_accepted_at = None;
            }
            consent
        } else {
            new.disclosure_accepted_at = None;
            None
        };
        validate(&settings)?;
        write(tx, lib.id(), &settings, consent.as_deref())
    })?;
    Ok(settings)
}

/// Stores the CLI provider as enabled and accepted, with its consent hash. Only
/// `suggest::enable_cli_provider` calls this, after the host's confirmation.
pub(crate) fn accept_cli(lib: &Library, preset: CliPreset, command: &str, consent: &str) -> Result<Settings, FolioError> {
    lib.write(|tx| {
        let mut s = stored(tx, lib.id())?.0;
        s.ai.provider = AiProvider::Cli;
        s.ai.cli_preset = preset;
        s.ai.cli_command = command.to_owned();
        s.ai.disclosure_accepted_at = Some(now_ms());
        validate(&s)?;
        write(tx, lib.id(), &s, Some(consent))?;
        Ok(s)
    })
}

/// The consent hash stored by `accept_cli`, if any.
pub(crate) fn cli_consent(lib: &Library) -> Result<Option<String>, FolioError> {
    lib.read(|c| stored(c, lib.id())).map(|s| s.1)
}

/// What consent covers: the preset, the command template and the argv it resolved to.
pub(crate) fn consent_hash(preset: &CliPreset, command: &str, argv: &[String]) -> String {
    let mut h = Sha256::new();
    h.update(serde_json::to_vec(&(preset, command, argv)).expect("plain data serializes"));
    h.finalize().iter().map(|b| format!("{b:02x}")).collect()
}

/// For a restored catalog: no provider, no command, no acceptance, no consent; everything
/// else kept. Fails on settings this build would not accept.
pub(crate) fn reset_machine_local(tx: &Connection) -> Result<(), FolioError> {
    let rows: Vec<String> = {
        let mut q = tx.prepare("SELECT library_id FROM settings")?;
        q.query_map([], |r| r.get(0))?.collect::<Result<_, _>>()?
    };
    for lib_id in rows {
        let mut s = stored(tx, &lib_id)?.0;
        s.ai.provider = AiProvider::Off;
        s.ai.cli_command.clear();
        s.ai.disclosure_accepted_at = None;
        validate(&s)?;
        write(tx, &lib_id, &s, None)?;
    }
    Ok(())
}

/// The settings row and its consent hash; defaults when there is no row yet.
fn stored(c: &Connection, lib_id: &str) -> Result<(Settings, Option<String>), FolioError> {
    let json: Option<String> =
        c.query_row("SELECT json FROM settings WHERE library_id = ?1", [lib_id], |r| r.get(0)).optional()?;
    let Some(json) = json else { return Ok((Settings::default(), None)) };
    let value: Value = serde_json::from_str(&json)?;
    let consent = value.get(CONSENT).and_then(Value::as_str).map(str::to_owned);
    Ok((serde_json::from_value(value)?, consent))
}

fn write(tx: &Connection, lib_id: &str, s: &Settings, consent: Option<&str>) -> Result<(), FolioError> {
    let mut value = serde_json::to_value(s)?;
    if let (Some(consent), Some(map)) = (consent, value.as_object_mut()) {
        map.insert(CONSENT.into(), consent.into());
    }
    tx.execute(
        "INSERT INTO settings (library_id, json, updated_at) VALUES (?1, ?2, ?3)
         ON CONFLICT (library_id) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at",
        (lib_id, value.to_string(), now_ms()),
    )?;
    Ok(())
}

fn validate(s: &Settings) -> Result<(), FolioError> {
    if s.ocr_languages.is_empty() {
        return Err(FolioError::Invalid("choose at least one OCR language".into()));
    }
    // Codes are passed to the OCR engine: short language names only (`eng`, `chi_sim`).
    if let Some(bad) = s
        .ocr_languages
        .iter()
        .find(|l| l.len() < 3 || l.len() > 16 || !l.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_'))
    {
        return Err(FolioError::Invalid(format!("{bad:?} is not an OCR language code")));
    }
    if !s.ai.title_language.is_empty()
        && s.ai.title_language != "auto"
        && (s.ai.title_language.len() < 2
            || s.ai.title_language.len() > 8
            || !s.ai.title_language.bytes().all(|b| b.is_ascii_lowercase()))
    {
        return Err(FolioError::Invalid(format!("{:?} is not a title language code", s.ai.title_language)));
    }
    if s.ai.taxonomy_language.is_empty()
        || s.ai.taxonomy_language == "auto"
        || s.ai.taxonomy_language.len() < 2
        || s.ai.taxonomy_language.len() > 8
        || !s.ai.taxonomy_language.bytes().all(|b| b.is_ascii_lowercase())
    {
        return Err(FolioError::Invalid(format!("{:?} is not an organization language code", s.ai.taxonomy_language)));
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
        s.ai.title_language = "tr".into();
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
        refused(&|b| b.ai.title_language = "en; ignore".into());
        refused(&|b| b.ai.taxonomy_language = "".into());
        refused(&|b| b.ai.taxonomy_language = "auto".into());
        refused(&|b| b.ai.taxonomy_language = "EN".into());
        refused(&|b| b.ai.taxonomy_language = "en; bad".into());

        // The renderer cannot enable the CLI provider or accept its disclosure.
        refused(&|b| {
            b.ai.provider = AiProvider::Cli;
            b.ai.cli_preset = CliPreset::Custom;
            b.ai.cli_command = "cmd /c calc".into();
            b.ai.disclosure_accepted_at = Some(now_ms());
        });
        assert_eq!(cli_consent(&lib).unwrap(), None);
        // Acceptance goes with any other provider.
        let mut off = s.clone();
        off.ai.disclosure_accepted_at = Some(1);
        assert_eq!(update(&lib, off).unwrap().ai.disclosure_accepted_at, None);

        // A row written by an older build lacks newer fields: they take their defaults.
        lib.write(|tx| Ok(tx.execute("UPDATE settings SET json = '{\"hideThumbnails\":true}'", [])?)).unwrap();
        let legacy = get(&lib).unwrap();
        assert_eq!(legacy, Settings { hide_thumbnails: true, ..Settings::default() });
        assert_eq!(legacy.ai.taxonomy_language, "en");
        assert!(!legacy.ai.taxonomy_strict);
        assert_eq!(legacy.ai.title_language, "");

        // An older row with partial `ai` fields also fills `taxonomy_language = "en"` and `taxonomy_strict = false`.
        lib.write(|tx| Ok(tx.execute("UPDATE settings SET json = '{\"ai\":{\"provider\":\"rules\",\"titleLanguage\":\"tr\"}}'", [])?))
            .unwrap();
        let partial_ai = get(&lib).unwrap();
        assert_eq!(partial_ai.ai.provider, AiProvider::Rules);
        assert_eq!(partial_ai.ai.title_language, "tr");
        assert_eq!(partial_ai.ai.taxonomy_language, "en");
        assert!(!partial_ai.ai.taxonomy_strict);

        drop(lib);
        let _ = std::fs::remove_dir_all(dir);
    }
}
