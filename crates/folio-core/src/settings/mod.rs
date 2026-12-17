//! Per-library settings, stored as one JSON row (`006_settings.sql`). Read by extraction
//! (OCR languages), suggestions (AI provider and exclusions) and the UI.

//!
//! Consent to run a CLI provider is not a renderer-settable field: `suggest::enable_cli_provider`
//! (host confirmation dialog) stores it beside the settings document as `cliConsent`, a hash
//! of the exact preset, command and resolved argv the user saw, and nothing spawns unless the
//! command about to run hashes the same.
//!
//! A local model server (`AiProvider::Local`) on a loopback address needs no consent: nothing
//! leaves the device. A network address is enabled only by `suggest::enable_local_provider`
//! after the host's confirmation, which stores `localConsent`, a hash of the preset and the
//! normalized address; requests go out only while the configured address hashes the same.

use rusqlite::{Connection, OptionalExtension};
use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::contract::{AiProvider, AiSettings, CliPreset, LocalAiPreset, Settings};
use crate::db::{Library, now_ms};
use crate::error::FolioError;
use crate::suggest::local;

/// Key of the consent hash in the stored JSON; not part of the contract `Settings`.
const CONSENT: &str = "cliConsent";
/// Key of the network local-model-server consent hash in the stored JSON.
const LOCAL_CONSENT: &str = "localConsent";

/// Consent hashes stored beside the settings document.
#[derive(Debug, Clone, Default, PartialEq)]
struct Consents {
    cli: Option<String>,
    local: Option<String>,
}

/// `getSettings`: the stored settings, defaults for anything not stored yet.
pub fn get(lib: &Library) -> Result<Settings, FolioError> {
    Ok(lib.read(|c| stored(c, lib.id()))?.0)
}

/// `updateSettings`: validates and replaces the whole settings document; returns what was
/// stored. The renderer cannot grant CLI consent: with provider `cli` it may only re-send the
/// stored preset, command and acceptance unchanged; switching it on, retargeting it or a
/// different acceptance is `Invalid`. Provider `local` on a loopback address is stored
/// directly (no acceptance needed); on a network address only the already-confirmed preset
/// and address may be re-sent (the model may change). Any other provider stores acceptance as
/// cleared.
pub fn update(lib: &Library, mut settings: Settings) -> Result<Settings, FolioError> {
    lib.write(|tx| {
        let (old, consents) = stored(tx, lib.id())?;
        let (new, old_ai) = (&mut settings.ai, &old.ai);
        let mut keep = Consents::default();
        if new.provider == AiProvider::Cli {
            let unchanged = old_ai.provider == AiProvider::Cli
                && new.cli_preset == old_ai.cli_preset
                && new.cli_command == old_ai.cli_command
                && new.disclosure_accepted_at == old_ai.disclosure_accepted_at;
            if !unchanged {
                return Err(FolioError::Invalid("the CLI provider can only be turned on with your confirmation".into()));
            }
            if consents.cli.is_none() {
                // An older or restored row without consent: it could never run; say so.
                new.provider = AiProvider::Off;
                new.disclosure_accepted_at = None;
            }
            keep.cli = consents.cli;
        } else if new.provider == AiProvider::Local {
            let (base, loopback) = local::resolve_base_url(&new.local_preset, &new.local_base_url).map_err(FolioError::Invalid)?;
            new.local_model = local::validate_model(&new.local_model).map_err(FolioError::Invalid)?;
            if !new.local_base_url.trim().is_empty() {
                new.local_base_url = base.clone();
            }
            if loopback {
                new.disclosure_accepted_at = None;
            } else {
                let old_base = (old_ai.provider == AiProvider::Local)
                    .then(|| local::resolve_base_url(&old_ai.local_preset, &old_ai.local_base_url).ok())
                    .flatten()
                    .map(|(b, _)| b);
                let confirmed = old_base.as_deref() == Some(base.as_str())
                    && old_ai.local_preset == new.local_preset
                    && new.disclosure_accepted_at.is_some()
                    && new.disclosure_accepted_at == old_ai.disclosure_accepted_at
                    && consents.local.as_deref() == Some(local_consent_hash(&new.local_preset, &base).as_str());
                if !confirmed {
                    return Err(FolioError::Invalid("a network AI server can only be turned on with your confirmation".into()));
                }
                keep.local = consents.local;
            }
        } else {
            new.disclosure_accepted_at = None;
        }
        validate(&settings)?;
        write(tx, lib.id(), &settings, &keep)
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
        write(tx, lib.id(), &s, &Consents { cli: Some(consent.to_owned()), local: None })?;
        Ok(s)
    })
}

/// The consent hash stored by `accept_cli`, if any.
pub(crate) fn cli_consent(lib: &Library) -> Result<Option<String>, FolioError> {
    lib.read(|c| stored(c, lib.id())).map(|s| s.1.cli)
}

/// What consent covers: the preset, the command template and the argv it resolved to.
pub(crate) fn consent_hash(preset: &CliPreset, command: &str, argv: &[String]) -> String {
    let mut h = Sha256::new();
    h.update(serde_json::to_vec(&(preset, command, argv)).expect("plain data serializes"));
    h.finalize().iter().map(|b| format!("{b:02x}")).collect()
}

/// Stores the local model provider as enabled. Only `suggest::enable_local_provider` calls
/// this: with `consent` (a network server the user confirmed) acceptance is recorded; without
/// it (loopback) nothing leaves the device and no acceptance is needed.
pub(crate) fn accept_local(
    lib: &Library,
    preset: LocalAiPreset,
    base_url: &str,
    model: &str,
    consent: Option<&str>,
) -> Result<Settings, FolioError> {
    lib.write(|tx| {
        let mut s = stored(tx, lib.id())?.0;
        s.ai.provider = AiProvider::Local;
        s.ai.local_preset = preset;
        s.ai.local_base_url = base_url.to_owned();
        s.ai.local_model = model.to_owned();
        s.ai.disclosure_accepted_at = consent.map(|_| now_ms());
        validate(&s)?;
        write(tx, lib.id(), &s, &Consents { cli: None, local: consent.map(str::to_owned) })?;
        Ok(s)
    })
}

/// The network local-server consent hash stored by `accept_local`, if any.
pub(crate) fn local_consent(lib: &Library) -> Result<Option<String>, FolioError> {
    lib.read(|c| stored(c, lib.id())).map(|s| s.1.local)
}

/// What network local-server consent covers: the preset and the normalized base URL.
pub(crate) fn local_consent_hash(preset: &LocalAiPreset, normalized_base_url: &str) -> String {
    let mut h = Sha256::new();
    h.update(serde_json::to_vec(&("local", preset, normalized_base_url)).expect("plain data serializes"));
    h.finalize().iter().map(|b| format!("{b:02x}")).collect()
}

/// For a restored catalog: no provider, no command, no local server, no acceptance, no
/// consent; everything else kept. Fails on settings this build would not accept.
pub(crate) fn reset_machine_local(tx: &Connection) -> Result<(), FolioError> {
    let rows: Vec<String> = {
        let mut q = tx.prepare("SELECT library_id FROM settings")?;
        q.query_map([], |r| r.get(0))?.collect::<Result<_, _>>()?
    };
    for lib_id in rows {
        let mut s = stored(tx, &lib_id)?.0;
        s.ai.provider = AiProvider::Off;
        s.ai.cli_command.clear();
        s.ai.local_base_url.clear();
        s.ai.local_model.clear();
        s.ai.disclosure_accepted_at = None;
        validate(&s)?;
        write(tx, &lib_id, &s, &Consents::default())?;
    }
    Ok(())
}

/// The settings row and its consent hashes; defaults when there is no row yet.
fn stored(c: &Connection, lib_id: &str) -> Result<(Settings, Consents), FolioError> {
    let json: Option<String> =
        c.query_row("SELECT json FROM settings WHERE library_id = ?1", [lib_id], |r| r.get(0)).optional()?;
    let Some(json) = json else { return Ok((Settings::default(), Consents::default())) };
    let value: Value = serde_json::from_str(&json)?;
    let hash = |key: &str| value.get(key).and_then(Value::as_str).map(str::to_owned);
    let consents = Consents { cli: hash(CONSENT), local: hash(LOCAL_CONSENT) };
    Ok((serde_json::from_value(value)?, consents))
}

fn write(tx: &Connection, lib_id: &str, s: &Settings, consents: &Consents) -> Result<(), FolioError> {
    let mut value = serde_json::to_value(s)?;
    if let Some(map) = value.as_object_mut() {
        if let Some(c) = &consents.cli {
            map.insert(CONSENT.into(), c.as_str().into());
        }
        if let Some(c) = &consents.local {
            map.insert(LOCAL_CONSENT.into(), c.as_str().into());
        }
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
    if s.ai.provider == AiProvider::Local {
        let (_, loopback) = local::resolve_base_url(&s.ai.local_preset, &s.ai.local_base_url).map_err(FolioError::Invalid)?;
        local::validate_model(&s.ai.local_model).map_err(FolioError::Invalid)?;
        if !loopback && s.ai.disclosure_accepted_at.is_none() {
            return Err(FolioError::Invalid("a network AI server requires accepting the disclosure".into()));
        }
    }
    validate_local_fields(&s.ai)
}

/// Bounds on the stored local-server fields whatever the provider, so junk never persists.
fn validate_local_fields(ai: &AiSettings) -> Result<(), FolioError> {
    let bad = |v: &str, max: usize| v.chars().count() > max || v.chars().any(char::is_control);
    if bad(&ai.local_base_url, 500) || bad(&ai.local_model, 200) {
        return Err(FolioError::Invalid("the local model server address or model name is too long or holds control characters".into()));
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

    #[test]
    fn local_provider_loopback_saves_directly_but_network_needs_confirmation() {
        let dir = std::env::temp_dir().join(new_id("folio-settings-local-test"));
        let lib = Library::open(&dir).unwrap();

        // Loopback: `updateSettings` turns it on; any sent acceptance is cleared.
        let mut s = Settings::default();
        s.ai.provider = AiProvider::Local;
        s.ai.local_preset = LocalAiPreset::Ollama;
        s.ai.local_model = " qwen2.5:7b ".into();
        s.ai.disclosure_accepted_at = Some(5);
        let saved = update(&lib, s.clone()).unwrap();
        assert_eq!(saved.ai.provider, AiProvider::Local);
        assert_eq!(saved.ai.local_model, "qwen2.5:7b");
        assert_eq!(saved.ai.local_base_url, "", "empty keeps meaning the preset default");
        assert_eq!(saved.ai.disclosure_accepted_at, None);
        assert_eq!(local_consent(&lib).unwrap(), None);
        s.ai.local_base_url = "http://localhost:11434/".into();
        assert_eq!(update(&lib, s.clone()).unwrap().ai.local_base_url, "http://localhost:11434");

        // Missing model, bad URLs and a custom preset without an address are refused.
        let refused = |f: &dyn Fn(&mut Settings)| {
            let mut bad = s.clone();
            f(&mut bad);
            assert_eq!(update(&lib, bad).unwrap_err().class(), "invalid");
        };
        refused(&|b| b.ai.local_model = "  ".into());
        refused(&|b| b.ai.local_base_url = "ftp://127.0.0.1".into());
        refused(&|b| b.ai.local_base_url = "http://localhost@evil.com".into());
        refused(&|b| {
            b.ai.local_preset = LocalAiPreset::Custom;
            b.ai.local_base_url = String::new();
        });
        // The renderer cannot point it at a network server, even claiming acceptance.
        refused(&|b| b.ai.local_base_url = "http://192.168.1.5:11434".into());
        refused(&|b| {
            b.ai.local_base_url = "http://192.168.1.5:11434".into();
            b.ai.disclosure_accepted_at = Some(now_ms());
        });
        assert_eq!(local_consent(&lib).unwrap(), None);

        // After host confirmation, re-sending the same server (even with another model) is fine.
        let hash = local_consent_hash(&LocalAiPreset::Ollama, "http://192.168.1.5:11434");
        let on = accept_local(&lib, LocalAiPreset::Ollama, "http://192.168.1.5:11434", "llama3", Some(&hash)).unwrap();
        assert!(on.ai.disclosure_accepted_at.is_some());
        assert_eq!(local_consent(&lib).unwrap().as_deref(), Some(hash.as_str()));
        let mut other_model = on.clone();
        other_model.ai.local_model = "qwen2.5:7b".into();
        assert_eq!(update(&lib, other_model.clone()).unwrap().ai.local_model, "qwen2.5:7b");
        assert_eq!(local_consent(&lib).unwrap().as_deref(), Some(hash.as_str()));
        // Another address, preset or acceptance is refused.
        for f in [
            &(|b: &mut Settings| b.ai.local_base_url = "http://192.168.1.6:11434".into()) as &dyn Fn(&mut Settings),
            &|b: &mut Settings| b.ai.local_preset = LocalAiPreset::LmStudio,
            &|b: &mut Settings| b.ai.disclosure_accepted_at = Some(1),
            &|b: &mut Settings| b.ai.disclosure_accepted_at = None,
        ] {
            let mut bad = other_model.clone();
            f(&mut bad);
            assert_eq!(update(&lib, bad).unwrap_err().class(), "invalid");
        }
        // Switching off drops consent; it cannot come back through `updateSettings`.
        let mut off = other_model.clone();
        off.ai.provider = AiProvider::Rules;
        update(&lib, off).unwrap();
        assert_eq!(local_consent(&lib).unwrap(), None);
        assert_eq!(update(&lib, other_model).unwrap_err().class(), "invalid");

        // A restored catalog forgets the server, model and consent.
        accept_local(&lib, LocalAiPreset::Ollama, "http://192.168.1.5:11434", "llama3", Some(&hash)).unwrap();
        lib.write(|tx| reset_machine_local(tx)).unwrap();
        let reset = get(&lib).unwrap();
        assert_eq!(reset.ai.provider, AiProvider::Off);
        assert_eq!(reset.ai.local_base_url, "");
        assert_eq!(reset.ai.local_model, "");
        assert_eq!(local_consent(&lib).unwrap(), None);

        // Rows from older builds lack the local fields: defaults.
        lib.write(|tx| Ok(tx.execute("UPDATE settings SET json = '{\"ai\":{\"provider\":\"rules\"},\"cliConsent\":\"x\"}'", [])?))
            .unwrap();
        let legacy = get(&lib).unwrap();
        assert_eq!(legacy.ai.local_preset, LocalAiPreset::Ollama);
        assert_eq!(legacy.ai.local_base_url, "");
        assert_eq!(legacy.ai.local_model, "");
        assert_eq!(cli_consent(&lib).unwrap().as_deref(), Some("x"));
        assert_eq!(local_consent(&lib).unwrap(), None);

        drop(lib);
        let _ = std::fs::remove_dir_all(dir);
    }
}
