//! Local model servers: Ollama (native `/api`) and OpenAI-compatible servers (LM Studio,
//! llama.cpp `llama-server`, Jan, anything custom) over plain HTTP(S) with `ureq`.
//!
//! A loopback address (`localhost`, `127.0.0.0/8`, `::1`) keeps everything on this device;
//! any other address is a network server and needs explicit confirmation (see
//! `settings::accept_local`). Requests never follow redirects or use a proxy, answers are
//! read up to `MAX_RESPONSE_BYTES`, and the model's text is validated by the caller exactly
//! like CLI output.

use std::net::IpAddr;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use ureq::Agent;
use ureq::tls::{RootCerts, TlsConfig, TlsProvider};

use super::hidden;
use crate::contract::{
    ListLocalModelsRequest, LocalAiPreset, LocalModelsResponse, LocalProviderInfo, TestLocalModelRequest,
    TestLocalModelResult,
};
use crate::error::FolioError;

/// Wall-clock limit for one chat request, in milliseconds. Tests shorten it.
pub static LOCAL_TIMEOUT_MS: AtomicU64 = AtomicU64::new(120_000);
/// Larger answers are rejected.
pub(crate) const MAX_RESPONSE_BYTES: u64 = 256 * 1024;
const MAX_URL_CHARS: usize = 500;
const MAX_MODEL_CHARS: usize = 200;
const MAX_MODELS: usize = 500;
/// Auto-detection must not slow the Settings page down.
const PROBE_TIMEOUT: Duration = Duration::from_millis(800);
const LIST_TIMEOUT: Duration = Duration::from_secs(5);
const TEST_TIMEOUT: Duration = Duration::from_secs(30);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);

pub(crate) fn timeout() -> Duration {
    Duration::from_millis(LOCAL_TIMEOUT_MS.load(Ordering::Relaxed))
}

/// Where each preset listens by default.
pub(crate) fn default_base_url(preset: &LocalAiPreset) -> &'static str {
    match preset {
        LocalAiPreset::Ollama => "http://127.0.0.1:11434",
        LocalAiPreset::LmStudio => "http://127.0.0.1:1234",
        LocalAiPreset::LlamaCpp => "http://127.0.0.1:8080",
        LocalAiPreset::Jan => "http://127.0.0.1:1337",
        LocalAiPreset::Custom => "",
    }
}

/// Stable short name used in `suggestion.provider` (`local:<slug>:<model>`).
pub(crate) fn preset_slug(preset: &LocalAiPreset) -> &'static str {
    match preset {
        LocalAiPreset::Ollama => "ollama",
        LocalAiPreset::LmStudio => "lmstudio",
        LocalAiPreset::LlamaCpp => "llamacpp",
        LocalAiPreset::Jan => "jan",
        LocalAiPreset::Custom => "custom",
    }
}

/// Human-readable name for messages.
pub(crate) fn preset_label(preset: &LocalAiPreset) -> &'static str {
    match preset {
        LocalAiPreset::Ollama => "Ollama",
        LocalAiPreset::LmStudio => "LM Studio",
        LocalAiPreset::LlamaCpp => "llama.cpp",
        LocalAiPreset::Jan => "Jan",
        LocalAiPreset::Custom => "Local model server",
    }
}

/// The address to use: `raw` trimmed, the preset's default when empty, without trailing `/`.
/// Not validated.
pub(crate) fn effective_base_url(preset: &LocalAiPreset, raw: &str) -> String {
    let raw = raw.trim();
    let url = if raw.is_empty() { default_base_url(preset) } else { raw };
    url.trim_end_matches('/').to_owned()
}

/// A validated `http(s)://host[:port][/path]`.
struct Parsed<'a> {
    scheme: &'static str,
    /// Without IPv6 brackets.
    host: &'a str,
    authority: &'a str,
    path: &'a str,
}

fn parse(url: &str) -> Result<Parsed<'_>, String> {
    if url.is_empty() {
        return Err("enter the server address".into());
    }
    if url.chars().count() > MAX_URL_CHARS {
        return Err(format!("the server address is longer than {MAX_URL_CHARS} characters"));
    }
    if url.chars().any(|c| hidden(c) || c.is_whitespace()) {
        return Err("the server address holds spaces, control or invisible characters".into());
    }
    let has = |prefix: &str| url.get(..prefix.len()).is_some_and(|p| p.eq_ignore_ascii_case(prefix));
    let (scheme, rest) = if has("http://") {
        ("http", &url[7..])
    } else if has("https://") {
        ("https", &url[8..])
    } else {
        return Err("the server address must start with http:// or https://".into());
    };
    if rest.contains(['?', '#', '\\']) {
        return Err("the server address cannot hold a query, fragment or backslash".into());
    }
    let end = rest.find('/').unwrap_or(rest.len());
    let (authority, path) = rest.split_at(end);
    if authority.is_empty() {
        return Err("the server address has no host".into());
    }
    if authority.contains('@') {
        return Err("the server address cannot hold a user name or password".into());
    }
    let (host, port) = if let Some(inner) = authority.strip_prefix('[') {
        let (h, after) = inner.split_once(']').ok_or("the server address has an unclosed IPv6 bracket")?;
        if h.parse::<std::net::Ipv6Addr>().is_err() {
            return Err("the server address has an invalid IPv6 address".into());
        }
        let port = match after {
            "" => None,
            p => Some(p.strip_prefix(':').ok_or("the server address has an invalid port")?),
        };
        (h, port)
    } else {
        if authority.contains([']', '[']) {
            return Err("the server address has an invalid IPv6 bracket".into());
        }
        match authority.split_once(':') {
            Some((h, p)) => (h, Some(p)),
            None => (authority, None),
        }
    };
    if host.is_empty() {
        return Err("the server address has no host".into());
    }
    if !authority.starts_with('[')
        && !host.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'.' || b == b'_')
    {
        return Err("the server address has an invalid host name".into());
    }
    if let Some(p) = port {
        let ok = !p.is_empty() && p.len() <= 5 && p.bytes().all(|b| b.is_ascii_digit()) && p.parse::<u32>().is_ok_and(|n| (1..=65535).contains(&n));
        if !ok {
            return Err("the server address has an invalid port".into());
        }
    }
    Ok(Parsed { scheme, host, authority, path })
}

/// The normalized address (lowercase scheme, no trailing `/`), or why it is refused: only
/// `http(s)://host[:port][/path]`, no user info, query, fragment, spaces or hidden characters.
pub(crate) fn validate_base_url(url: &str) -> Result<String, String> {
    let url = url.trim();
    let p = parse(url)?;
    Ok(format!("{}://{}{}", p.scheme, p.authority, p.path.trim_end_matches('/')))
}

/// True only for a valid URL whose host is `localhost` or a loopback IP. Anything that does
/// not validate (e.g. `http://localhost@evil.com`) is never loopback.
pub(crate) fn is_loopback_url(url: &str) -> bool {
    let Ok(p) = parse(url.trim()) else { return false };
    p.host.eq_ignore_ascii_case("localhost") || p.host.parse::<IpAddr>().is_ok_and(|ip| ip.to_canonical().is_loopback())
}

/// The model name trimmed, or why it is refused.
pub(crate) fn validate_model(model: &str) -> Result<String, String> {
    let m = model.trim();
    if m.is_empty() {
        return Err("choose a model".into());
    }
    if m.chars().count() > MAX_MODEL_CHARS {
        return Err(format!("the model name is longer than {MAX_MODEL_CHARS} characters"));
    }
    if m.chars().any(hidden) {
        return Err("the model name holds control or invisible characters".into());
    }
    Ok(m.to_owned())
}

/// Removes `<think>…</think>` reasoning blocks (any case), an unterminated trailing one, and
/// reasoning before a stray `</think>` whose opening tag was in the chat template.
pub(crate) fn strip_thinking(text: &str) -> String {
    const OPEN: &str = "<think>";
    const CLOSE: &str = "</think>";
    // ASCII lowercasing keeps byte offsets, and the tags are ASCII.
    let lower = text.to_ascii_lowercase();
    let mut i = 0;
    if let Some(close) = lower.find(CLOSE)
        && lower.find(OPEN).is_none_or(|o| o > close)
    {
        i = close + CLOSE.len();
    }
    let mut out = String::with_capacity(text.len());
    while let Some(rel) = lower[i..].find(OPEN) {
        let start = i + rel;
        out.push_str(&text[i..start]);
        match lower[start..].find(CLOSE) {
            Some(rel_end) => i = start + rel_end + CLOSE.len(),
            None => {
                i = text.len();
                break;
            }
        }
    }
    out.push_str(&text[i..]);
    out.trim().to_owned()
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

fn agent(global: Duration) -> Agent {
    let tls = TlsConfig::builder().provider(TlsProvider::NativeTls).root_certs(RootCerts::PlatformVerifier).build();
    Agent::config_builder()
        .tls_config(tls)
        .https_only(false)
        .http_status_as_error(false)
        .max_redirects(0)
        // A loopback request must never leave the device through a configured proxy.
        .proxy(None)
        .timeout_connect(Some(CONNECT_TIMEOUT.min(global)))
        .timeout_global(Some(global))
        .user_agent("Folio")
        .build()
        .new_agent()
}

enum HttpErr {
    /// No usable answer: connection, timeout, size, not JSON.
    Net(String),
    /// A non-2xx status with the server's own message when it gave one.
    Status(u16, String),
}

impl HttpErr {
    fn text(&self) -> String {
        match self {
            HttpErr::Net(m) => m.clone(),
            HttpErr::Status(code, m) if m.is_empty() => format!("HTTP {code}"),
            HttpErr::Status(code, m) => format!("HTTP {code}: {m}"),
        }
    }
}

fn get_json(agent: &Agent, url: &str) -> Result<Value, HttpErr> {
    read(agent.get(url).header("Accept", "application/json").call())
}

fn post_json(agent: &Agent, url: &str, body: &Value) -> Result<Value, HttpErr> {
    let bytes = serde_json::to_vec(body).map_err(|_| HttpErr::Net("could not encode the request".into()))?;
    read(agent.post(url).header("Content-Type", "application/json").header("Accept", "application/json").send(&bytes[..]))
}

fn read(sent: Result<ureq::http::Response<ureq::Body>, ureq::Error>) -> Result<Value, HttpErr> {
    let mut resp = sent.map_err(network)?;
    let status = resp.status().as_u16();
    let body = resp.body_mut().with_config().limit(MAX_RESPONSE_BYTES).read_to_vec();
    if !(200..300).contains(&status) {
        let msg = body.ok().and_then(|b| server_message(&b)).unwrap_or_default();
        return Err(HttpErr::Status(status, msg));
    }
    let body = body.map_err(network)?;
    serde_json::from_slice(&body).map_err(|_| HttpErr::Net("the server's answer is not JSON".into()))
}

fn network(e: ureq::Error) -> HttpErr {
    HttpErr::Net(
        match e {
            ureq::Error::Timeout(_) => "timed out",
            ureq::Error::BodyExceedsLimit(_) => "the answer was larger than Folio accepts",
            ureq::Error::HostNotFound => "host not found",
            ureq::Error::ConnectionFailed => "could not connect — is the server running?",
            ureq::Error::Io(ref io) if io.kind() == std::io::ErrorKind::ConnectionRefused => {
                "connection refused — is the server running?"
            }
            ureq::Error::Io(_) => "could not connect — is the server running?",
            ureq::Error::TooManyRedirects | ureq::Error::RedirectFailed => "the server redirected elsewhere (not followed)",
            _ => "could not reach the server",
        }
        .into(),
    )
}

/// `{"error":"…"}` (Ollama) or `{"error":{"message":"…"}}` (OpenAI), shortened and cleaned.
fn server_message(body: &[u8]) -> Option<String> {
    let v: Value = serde_json::from_slice(body).ok()?;
    let e = v.get("error")?;
    let raw = e.as_str().or_else(|| e.get("message").and_then(Value::as_str))?;
    let clean: String = raw.chars().filter(|c| !hidden(*c)).collect::<String>().split_whitespace().collect::<Vec<_>>().join(" ");
    let mut out: String = clean.chars().take(140).collect();
    if clean.chars().count() > 140 {
        out.push('…');
    }
    (!out.is_empty()).then_some(out)
}

/// Ollama's native root: the address without a trailing `/api` or `/v1`.
fn ollama_root(base: &str) -> &str {
    let b = base.trim_end_matches('/');
    b.strip_suffix("/api").or_else(|| b.strip_suffix("/v1")).unwrap_or(b)
}

/// OpenAI-compatible root ending in `/v1`.
fn openai_root(base: &str) -> String {
    let b = base.trim_end_matches('/');
    if b.ends_with("/v1") { b.to_owned() } else { format!("{b}/v1") }
}

fn clean_models(mut models: Vec<String>) -> Vec<String> {
    models.retain(|m| validate_model(m).is_ok());
    for m in &mut models {
        *m = m.trim().to_owned();
    }
    models.sort();
    models.dedup();
    models.truncate(MAX_MODELS);
    models
}

fn list_models_at(agent: &Agent, preset: &LocalAiPreset, base: &str) -> Result<Vec<String>, HttpErr> {
    let names = |arr: Option<&Vec<Value>>, keys: &[&str]| -> Vec<String> {
        arr.map(|a| {
            a.iter()
                .filter_map(|m| match m {
                    Value::String(s) => Some(s.clone()),
                    Value::Object(o) => keys.iter().find_map(|k| o.get(*k).and_then(Value::as_str)).map(str::to_owned),
                    _ => None,
                })
                .collect()
        })
        .unwrap_or_default()
    };
    if *preset == LocalAiPreset::Ollama {
        let v = get_json(agent, &format!("{}/api/tags", ollama_root(base)))?;
        let models = v.get("models").and_then(Value::as_array).ok_or_else(|| HttpErr::Net("not an Ollama server".into()))?;
        return Ok(clean_models(names(Some(models), &["name", "model"])));
    }
    let v = get_json(agent, &format!("{}/models", openai_root(base)))?;
    let list = v
        .get("data")
        .and_then(Value::as_array)
        .or_else(|| v.as_array())
        .or_else(|| v.get("models").and_then(Value::as_array))
        .ok_or_else(|| HttpErr::Net("not an OpenAI-compatible server".into()))?;
    Ok(clean_models(names(Some(list), &["id", "name", "model"])))
}

/// One non-streaming chat request; the model's text with reasoning removed.
fn chat(
    agent: &Agent,
    preset: &LocalAiPreset,
    base: &str,
    model: &str,
    system: &str,
    user: &str,
    max_tokens: Option<u32>,
) -> Result<String, String> {
    let messages = json!([{ "role": "system", "content": system }, { "role": "user", "content": user }]);
    let content = if *preset == LocalAiPreset::Ollama {
        let url = format!("{}/api/chat", ollama_root(base));
        let mut options = json!({ "temperature": 0 });
        if let Some(n) = max_tokens {
            options["num_predict"] = json!(n);
        }
        let mut body = json!({
            "model": model,
            "stream": false,
            "format": "json",
            "think": false,
            "options": options,
            "messages": messages,
        });
        let v = match post_json(agent, &url, &body) {
            // Older servers or models without thinking support reject `think`.
            Err(HttpErr::Status(400, _)) => {
                body.as_object_mut().expect("an object").remove("think");
                post_json(agent, &url, &body)
            }
            other => other,
        }
        .map_err(|e| e.text())?;
        v.pointer("/message/content").and_then(Value::as_str).map(str::to_owned).ok_or("the answer has no message content")?
    } else {
        let url = format!("{}/chat/completions", openai_root(base));
        let mut body = json!({
            "model": model,
            "stream": false,
            "temperature": 0,
            "response_format": { "type": "json_object" },
            "messages": messages,
        });
        if let Some(n) = max_tokens {
            body["max_tokens"] = json!(n);
        }
        let v = match post_json(agent, &url, &body) {
            // Many servers only accept `json_schema` or `text` here.
            Err(HttpErr::Status(400 | 422, _)) => {
                body.as_object_mut().expect("an object").remove("response_format");
                post_json(agent, &url, &body)
            }
            other => other,
        }
        .map_err(|e| e.text())?;
        v.pointer("/choices/0/message/content")
            .and_then(Value::as_str)
            .map(str::to_owned)
            .ok_or("the answer has no message content")?
    };
    Ok(strip_thinking(&content))
}

// ---------------------------------------------------------------------------
// Operations
// ---------------------------------------------------------------------------

/// Validated `(normalized base URL, is_loopback)` for a preset and raw address.
pub(crate) fn resolve_base_url(preset: &LocalAiPreset, raw: &str) -> Result<(String, bool), String> {
    let effective = effective_base_url(preset, raw);
    if effective.is_empty() {
        return Err("enter the server address".into());
    }
    let base = validate_base_url(&effective)?;
    let loopback = is_loopback_url(&base);
    Ok((base, loopback))
}

/// Probes the presets' default addresses in parallel with a short timeout.
pub(crate) fn detect_providers() -> Vec<LocalProviderInfo> {
    let presets = [LocalAiPreset::Ollama, LocalAiPreset::LmStudio, LocalAiPreset::LlamaCpp, LocalAiPreset::Jan];
    std::thread::scope(|s| {
        let handles: Vec<_> = presets
            .into_iter()
            .map(|preset| {
                s.spawn(move || {
                    let started = Instant::now();
                    let base_url = default_base_url(&preset).to_owned();
                    let a = agent(PROBE_TIMEOUT);
                    let (reachable, models) = match list_models_at(&a, &preset, &base_url) {
                        Ok(m) => (true, m),
                        Err(_) => (false, Vec::new()),
                    };
                    let left = PROBE_TIMEOUT.saturating_sub(started.elapsed());
                    let version = (reachable && preset == LocalAiPreset::Ollama && left >= Duration::from_millis(50))
                        .then(|| get_json(&agent(left), &format!("{base_url}/api/version")).ok())
                        .flatten()
                        .and_then(|v| v.get("version").and_then(Value::as_str).map(|s| s.chars().filter(|c| !hidden(*c)).take(100).collect()))
                        .filter(|v: &String| !v.is_empty());
                    LocalProviderInfo { preset, base_url, reachable, models, version }
                })
            })
            .collect();
        handles.into_iter().map(|h| h.join().expect("probe thread")).collect()
    })
}

/// `listLocalModels`: `Invalid` for a malformed or missing address; an unreachable server is
/// a normal answer with `reachable: false` and the reason.
pub(crate) fn list_models(req: ListLocalModelsRequest) -> Result<LocalModelsResponse, FolioError> {
    let (base_url, is_loopback) = resolve_base_url(&req.preset, &req.base_url).map_err(FolioError::Invalid)?;
    Ok(match list_models_at(&agent(LIST_TIMEOUT), &req.preset, &base_url) {
        Ok(models) => LocalModelsResponse { base_url, is_loopback, reachable: true, models, error: None },
        Err(e) => LocalModelsResponse { base_url, is_loopback, reachable: false, models: Vec::new(), error: Some(e.text()) },
    })
}

/// `testLocalModel`: one tiny chat request with the chosen model.
pub(crate) fn test_model(req: TestLocalModelRequest) -> Result<TestLocalModelResult, FolioError> {
    let (base_url, is_loopback) = resolve_base_url(&req.preset, &req.base_url).map_err(FolioError::Invalid)?;
    let model = validate_model(&req.model).map_err(FolioError::Invalid)?;
    let started = Instant::now();
    let res = chat(
        &agent(TEST_TIMEOUT),
        &req.preset,
        &base_url,
        &model,
        "Reply with valid JSON only.",
        "Reply with {\"ok\":true}",
        Some(32),
    );
    let latency_ms = started.elapsed().as_millis() as u64;
    Ok(match res {
        Ok(text) => {
            let json = serde_json::from_str::<Value>(text.trim()).is_ok_and(|v| v.is_object());
            let message = if json {
                format!("{model} answered in {latency_ms} ms.")
            } else {
                format!("{model} answered in {latency_ms} ms, but not with plain JSON — suggestions may fall back to basic rules.")
            };
            TestLocalModelResult { ok: true, latency_ms, is_loopback, message }
        }
        Err(e) => TestLocalModelResult { ok: false, latency_ms, is_loopback, message: format!("No answer from {model}: {e}") },
    })
}

/// Runs one chat completion and returns the model's text (reasoning removed) as UTF-8.
pub(crate) fn run_chat(
    preset: &LocalAiPreset,
    base_url: &str,
    model: &str,
    system_prompt: &str,
    user_prompt: &str,
    timeout: Duration,
) -> Result<Vec<u8>, String> {
    let base = validate_base_url(base_url)?;
    let model = validate_model(model)?;
    let text = chat(&agent(timeout), preset, &base, &model, system_prompt, user_prompt, None)?;
    if text.is_empty() {
        return Err("the model gave an empty answer".into());
    }
    Ok(text.into_bytes())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn effective_urls_fall_back_to_preset_defaults() {
        assert_eq!(effective_base_url(&LocalAiPreset::Ollama, ""), "http://127.0.0.1:11434");
        assert_eq!(effective_base_url(&LocalAiPreset::LmStudio, "  "), "http://127.0.0.1:1234");
        assert_eq!(effective_base_url(&LocalAiPreset::LlamaCpp, ""), "http://127.0.0.1:8080");
        assert_eq!(effective_base_url(&LocalAiPreset::Jan, ""), "http://127.0.0.1:1337");
        assert_eq!(effective_base_url(&LocalAiPreset::Custom, ""), "");
        assert_eq!(effective_base_url(&LocalAiPreset::Custom, " http://box:9000/v1/// "), "http://box:9000/v1");
    }

    #[test]
    fn validates_and_normalizes_urls() {
        assert_eq!(validate_base_url("http://127.0.0.1:11434/").unwrap(), "http://127.0.0.1:11434");
        assert_eq!(validate_base_url(" HTTPS://Box.lan:8443/v1/ ").unwrap(), "https://Box.lan:8443/v1");
        assert_eq!(validate_base_url("http://[::1]:11434").unwrap(), "http://[::1]:11434");
        assert_eq!(validate_base_url("http://localhost").unwrap(), "http://localhost");
        for bad in [
            "",
            "localhost:11434",
            "ftp://127.0.0.1",
            "file:///etc/passwd",
            "javascript:alert(1)",
            "http://",
            "http:///path",
            "http://user:pass@127.0.0.1:11434",
            "http://localhost@evil.com",
            "http://127.0.0.1:11434?x=1",
            "http://127.0.0.1:11434#frag",
            "http://127.0.0.1 :11434",
            "http://127.0.0.1\n:11434",
            "http://127.0.0.1\u{202E}:11434",
            "http://[::1:11434",
            "http://[zz::1]:11434",
            "http://::1:11434",
            "http://127.0.0.1:0",
            "http://127.0.0.1:99999",
            "http://127.0.0.1:abc",
            "http://127.0.0.1:",
            "http://host\\evil",
            "http://ex%61mple.com",
            "httpş://x",
            "ğğğğğğğğ",
            "http://ö.lan",
        ] {
            assert!(validate_base_url(bad).is_err(), "{bad:?} should be refused");
        }
        assert!(validate_base_url(&format!("http://a.lan/{}", "x".repeat(600))).is_err());
    }

    #[test]
    fn loopback_detection_resists_ssrf_tricks() {
        for yes in [
            "http://127.0.0.1:11434",
            "http://localhost:1234",
            "http://LOCALHOST",
            "https://localhost/v1",
            "http://127.8.9.10:80",
            "http://[::1]:11434",
            "http://[::ffff:127.0.0.1]:11434",
        ] {
            assert!(is_loopback_url(yes), "{yes:?} is loopback");
        }
        for no in [
            "http://localhost@evil.com",
            "http://127.0.0.1@evil.com",
            "http://evil.com@127.0.0.1",
            "http://127.0.0.1.evil.com",
            "http://localhost.evil.com",
            "http://evil.com/127.0.0.1",
            "http://192.168.1.5:11434",
            "http://10.0.0.2:1234",
            "http://0.0.0.0:11434",
            "http://[::]:11434",
            "http://example.com",
            "http://127.1",
            "localhost",
            "ftp://127.0.0.1",
            "",
        ] {
            assert!(!is_loopback_url(no), "{no:?} is not loopback");
        }
    }

    #[test]
    fn validates_model_names() {
        assert_eq!(validate_model("  qwen2.5:7b ").unwrap(), "qwen2.5:7b");
        assert!(validate_model("").is_err());
        assert!(validate_model("   ").is_err());
        assert!(validate_model("a\nb").is_err());
        assert!(validate_model("a\u{200B}b").is_err());
        assert!(validate_model(&"m".repeat(201)).is_err());
        assert!(validate_model(&"m".repeat(200)).is_ok());
    }

    #[test]
    fn strips_reasoning_blocks() {
        assert_eq!(strip_thinking("<think>hmm</think>{\"a\":1}"), "{\"a\":1}");
        assert_eq!(strip_thinking("  <THINK>\nlong\n</Think>\n\n {\"a\":1}  "), "{\"a\":1}");
        assert_eq!(strip_thinking("<think>a</think>x<think>b</think>y"), "xy");
        assert_eq!(strip_thinking("{\"a\":1}<think>never closed"), "{\"a\":1}");
        assert_eq!(strip_thinking("reasoning from the template</think>{\"a\":1}"), "{\"a\":1}");
        assert_eq!(strip_thinking("{\"a\":\"İstanbul\"}"), "{\"a\":\"İstanbul\"}");
        assert_eq!(strip_thinking("<think>ş</think>ğ"), "ğ");
        assert_eq!(strip_thinking(""), "");
    }

    #[test]
    fn endpoint_roots() {
        assert_eq!(ollama_root("http://h:11434"), "http://h:11434");
        assert_eq!(ollama_root("http://h:11434/api"), "http://h:11434");
        assert_eq!(ollama_root("http://h:11434/v1/"), "http://h:11434");
        assert_eq!(openai_root("http://h:1234"), "http://h:1234/v1");
        assert_eq!(openai_root("http://h:1234/v1"), "http://h:1234/v1");
        assert_eq!(openai_root("http://h:1234/proxy/"), "http://h:1234/proxy/v1");
    }

    #[test]
    fn cleans_model_lists() {
        let m = clean_models(vec!["b".into(), "a".into(), "b".into(), " ".into(), "x\u{0}".into()]);
        assert_eq!(m, ["a", "b"]);
    }
}
