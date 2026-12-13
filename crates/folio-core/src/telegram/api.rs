//! Telegram Bot API client over HTTPS (`ureq` with OS TLS). Endpoints are compile-time
//! constants in release builds; only tests (and debug builds) can point at a local fake.
//!
//! Security: Telegram puts the bot token in the request URL path (`/bot<token>/...`). Never
//! include `ureq::Error` text or URLs in `Fail` or logs, because `ureq` may echo the URL.

use std::time::Duration;

use serde::Deserialize;
use serde::de::DeserializeOwned;
use ureq::Agent;
use ureq::tls::{RootCerts, TlsConfig, TlsProvider};

const API_BASE: &str = "https://api.telegram.org";
const MAX_JSON: u64 = 16 << 20;
const MAX_SMALL_JSON: u64 = 1 << 20;

#[derive(Debug, Clone, PartialEq)]
pub(crate) enum Fail {
    /// 401 / 404 from Telegram: bot token is invalid or revoked.
    Unauthorized,
    /// 409: a webhook is set or another client is polling `getUpdates`.
    Conflict(String),
    /// 429, 5xx, or transient network trouble: retry with backoff.
    Later(String),
    /// Malformed payload or unexpected API refusal.
    Bad(String),
}

pub struct Api {
    base: String,
    agent: Agent,
}

impl Default for Api {
    fn default() -> Self {
        Self::build(API_BASE.into(), true)
    }
}

impl Api {
    #[cfg(any(test, debug_assertions))]
    #[doc(hidden)]
    pub fn fake(base: &str) -> Self {
        Self::build(base.trim_end_matches('/').into(), false)
    }

    fn build(base: String, https_only: bool) -> Self {
        let tls = TlsConfig::builder()
            .provider(TlsProvider::NativeTls)
            .root_certs(RootCerts::PlatformVerifier)
            .build();
        let agent = Agent::config_builder()
            .tls_config(tls)
            .https_only(https_only)
            .http_status_as_error(false)
            .max_redirects(0)
            .timeout_connect(Some(Duration::from_secs(15)))
            .timeout_global(Some(Duration::from_secs(60)))
            .user_agent("Folio")
            .build()
            .new_agent();
        Self { base, agent }
    }

    pub(crate) fn get_me(&self, token: &str) -> Result<BotInfo, Fail> {
        let url = format!("{}/bot{token}/getMe", self.base);
        let (status, body) = read(self.agent.get(&url).call(), MAX_SMALL_JSON)?;
        parse_envelope(status, &body)
    }

    pub(crate) fn get_updates(&self, token: &str, offset: i64, limit: u32) -> Result<Vec<Update>, Fail> {
        let url = format!("{}/bot{token}/getUpdates", self.base);
        let payload = serde_json::json!({
            "offset": offset,
            "limit": limit,
            "timeout": 0,
            "allowed_updates": ["message"],
        });
        let (status, body) = self.post_json(&url, &payload, MAX_JSON)?;
        parse_envelope(status, &body)
    }

    pub(crate) fn get_file(&self, token: &str, file_id: &str) -> Result<FileInfo, Fail> {
        if !valid_file_id(file_id) {
            return Err(Fail::Bad("Telegram returned an invalid file ID".into()));
        }
        let url = format!("{}/bot{token}/getFile", self.base);
        let (status, body) = self.post_json(&url, &serde_json::json!({ "file_id": file_id }), MAX_SMALL_JSON)?;
        let info: FileInfo = parse_envelope(status, &body)?;
        if let Some(path) = &info.file_path {
            if !valid_file_path(path) {
                return Err(Fail::Bad("Telegram returned an invalid file path".into()));
            }
        }
        Ok(info)
    }

    pub(crate) fn download_file(&self, token: &str, file_path: &str, limit: u64) -> Result<Vec<u8>, Fail> {
        if !valid_file_path(file_path) {
            return Err(Fail::Bad("Telegram returned an invalid file path".into()));
        }
        let url = format!("{}/file/bot{token}/{file_path}", self.base);
        let (status, body) = read(self.agent.get(&url).call(), limit)?;
        match status {
            200..=299 => Ok(body),
            401 | 404 => Err(Fail::Bad("file is no longer available on Telegram".into())),
            429 | 500..=599 => Err(Fail::Later(format!("Telegram is busy or unavailable (HTTP {status})"))),
            _ => Err(Fail::Bad(format!("Telegram refused the file download (HTTP {status})"))),
        }
    }

    pub(crate) fn send_message(&self, token: &str, chat_id: i64, text: &str, reply_to: Option<i64>) -> Result<(), Fail> {
        let url = format!("{}/bot{token}/sendMessage", self.base);
        let text: String = text.chars().take(1000).collect();
        let mut payload = serde_json::json!({
            "chat_id": chat_id,
            "text": text,
        });
        if let Some(mid) = reply_to {
            payload["reply_to_message_id"] = serde_json::json!(mid);
        }
        let (status, body) = self.post_json(&url, &payload, MAX_SMALL_JSON)?;
        let _: serde_json::Value = parse_envelope(status, &body)?;
        Ok(())
    }

    fn post_json(&self, url: &str, payload: &serde_json::Value, limit: u64) -> Result<(u16, Vec<u8>), Fail> {
        let bytes = serde_json::to_vec(payload).map_err(|_| Fail::Bad("could not encode Telegram request".into()))?;
        read(
            self.agent
                .post(url)
                .header("Content-Type", "application/json")
                .send(&bytes[..]),
            limit,
        )
    }
}

fn read(sent: Result<ureq::http::Response<ureq::Body>, ureq::Error>, limit: u64) -> Result<(u16, Vec<u8>), Fail> {
    let mut resp = sent.map_err(network)?;
    let status = resp.status().as_u16();
    match resp.body_mut().with_config().limit(limit).read_to_vec() {
        Ok(body) => Ok((status, body)),
        Err(ureq::Error::BodyExceedsLimit(_)) if (200..300).contains(&status) => {
            Err(Fail::Bad("Telegram's answer was larger than Folio accepts".into()))
        }
        Err(e) if (200..300).contains(&status) => Err(network(e)),
        Err(_) => Ok((status, Vec::new())),
    }
}

/// Never echo `e.to_string()` because Telegram bot URLs contain the bot token in the path.
fn network(e: ureq::Error) -> Fail {
    let msg = match e {
        ureq::Error::Timeout(_) => "Telegram request timed out",
        ureq::Error::BodyExceedsLimit(_) => "Telegram's answer was larger than Folio accepts",
        _ => "could not reach Telegram",
    };
    Fail::Later(msg.into())
}

fn parse_envelope<T: DeserializeOwned>(status: u16, body: &[u8]) -> Result<T, Fail> {
    #[derive(Deserialize)]
    struct Envelope<T> {
        #[serde(default)]
        ok: bool,
        result: Option<T>,
        error_code: Option<u16>,
        description: Option<String>,
    }

    if let Ok(env) = serde_json::from_slice::<Envelope<T>>(body) {
        if env.ok {
            if let Some(result) = env.result {
                return Ok(result);
            }
            return Err(Fail::Bad("Telegram's answer was missing a result".into()));
        }
        let code = env.error_code.unwrap_or(status);
        let desc = env
            .description
            .as_deref()
            .map(clean_desc)
            .filter(|s| !s.is_empty());
        return Err(match code {
            401 | 404 => Fail::Unauthorized,
            409 => Fail::Conflict(desc.unwrap_or_else(|| "another client or webhook is using this bot".into())),
            429 | 500..=599 => Fail::Later(format!("Telegram is busy or unavailable (HTTP {code})")),
            _ => Fail::Bad(desc.unwrap_or_else(|| format!("Telegram refused the request (HTTP {code})"))),
        });
    }

    match status {
        401 | 404 => Err(Fail::Unauthorized),
        409 => Err(Fail::Conflict("another client or webhook is using this bot".into())),
        429 | 500..=599 => Err(Fail::Later(format!("Telegram is busy or unavailable (HTTP {status})"))),
        200..=299 => Err(Fail::Bad("Telegram's answer was malformed".into())),
        _ => Err(Fail::Bad(format!("Telegram refused the request (HTTP {status})"))),
    }
}

fn clean_desc(s: &str) -> String {
    s.chars()
        .filter(|c| !c.is_control())
        .take(160)
        .collect::<String>()
        .trim()
        .to_owned()
}

pub(crate) fn valid_file_id(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 256
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

pub(crate) fn valid_file_path(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 256
        && !s.starts_with('/')
        && !s.contains("..")
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-' | b'/'))
}

#[derive(Debug, Deserialize, Default)]
#[serde(default)]
pub(crate) struct BotInfo {
    pub id: i64,
    pub is_bot: bool,
    pub username: Option<String>,
}

#[derive(Debug, Deserialize, Default)]
#[serde(default)]
pub(crate) struct Update {
    pub update_id: i64,
    pub message: Option<Message>,
}

#[derive(Debug, Deserialize, Default)]
#[serde(default)]
pub(crate) struct Message {
    pub message_id: i64,
    pub from: Option<User>,
    pub chat: Chat,
    pub date: i64,
    pub media_group_id: Option<String>,
    pub text: Option<String>,
    pub caption: Option<String>,
    pub document: Option<Document>,
    pub photo: Option<Vec<PhotoSize>>,
}

#[derive(Debug, Deserialize, Default)]
#[serde(default)]
pub(crate) struct Chat {
    pub id: i64,
    #[serde(rename = "type")]
    pub chat_type: String,
}

#[derive(Debug, Deserialize, Default)]
#[serde(default)]
pub(crate) struct User {
    pub id: i64,
    pub is_bot: bool,
    pub first_name: String,
    pub last_name: Option<String>,
    pub username: Option<String>,
}

#[derive(Debug, Deserialize, Default)]
#[serde(default)]
pub(crate) struct Document {
    pub file_id: String,
    pub file_unique_id: String,
    pub file_name: Option<String>,
    pub mime_type: Option<String>,
    pub file_size: Option<u64>,
}

#[derive(Debug, Deserialize, Default)]
#[serde(default)]
pub(crate) struct PhotoSize {
    pub file_id: String,
    pub file_unique_id: String,
    pub width: u32,
    pub height: u32,
    pub file_size: Option<u64>,
}

#[derive(Debug, Deserialize, Default)]
#[serde(default)]
pub(crate) struct FileInfo {
    pub file_id: String,
    pub file_unique_id: String,
    pub file_size: Option<u64>,
    pub file_path: Option<String>,
}
