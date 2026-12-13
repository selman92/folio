//! Google's OAuth 2.0 endpoints for installed apps and the Gmail API, called over HTTPS from
//! this process. The endpoints are compile-time constants; only tests (and debug builds, for
//! the host's tests) can build a client that points at a local fake. Every response body is
//! read with a size limit and parsed into narrow types before use.

use std::io::{ErrorKind, Read, Write};
use std::net::{Ipv4Addr, TcpListener};
use std::time::{Duration, Instant};

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use percent_encoding::{NON_ALPHANUMERIC, percent_decode_str, utf8_percent_encode};
use serde::Deserialize;
use serde::de::DeserializeOwned;
use sha2::{Digest, Sha256};
use ureq::Agent;
use ureq::tls::{RootCerts, TlsConfig, TlsProvider};

use crate::error::FolioError;

const AUTH_URL: &str = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL: &str = "https://oauth2.googleapis.com/token";
const REVOKE_URL: &str = "https://oauth2.googleapis.com/revoke";
const API_BASE: &str = "https://gmail.googleapis.com/gmail/v1/users/me";
/// The only scope asked for: read mail, never send, change or delete it.
pub const SCOPE: &str = "https://www.googleapis.com/auth/gmail.readonly";
/// Token and JSON API answers (a message with its inline body parts included).
pub(crate) const MAX_JSON: u64 = 32 << 20;
const MAX_TOKEN: usize = 4096;

/// Why a call to Google did not give an answer to use.
#[derive(Debug, Clone, PartialEq)]
pub(crate) enum Fail {
    /// 401 from the API: the access token is not accepted.
    Unauthorized,
    /// The token endpoint refuses the refresh token or the client: only reconnecting helps.
    Revoked(String),
    /// 404: history too old, or the message is gone.
    NotFound,
    /// 429, 5xx or the network: try again later.
    Later(String),
    /// Any other refusal, or an answer that is malformed or too large.
    Bad(String),
}

/// The user's own OAuth client.
pub(crate) struct Client<'a> {
    pub id: &'a str,
    pub secret: &'a str,
}

/// Tokens from the token endpoint. Never `Debug`: nothing may print them.
pub(crate) struct Tokens {
    pub access: String,
    pub expires_in: u64,
    pub refresh: Option<String>,
    pub scope: String,
}

pub struct Google {
    auth: String,
    token: String,
    revoke: String,
    api: String,
    agent: Agent,
}

impl Default for Google {
    fn default() -> Self {
        Self::build(AUTH_URL.into(), TOKEN_URL.into(), REVOKE_URL.into(), API_BASE.into(), true)
    }
}

impl Google {
    /// A client for a local fake of Google at `base` (`http://127.0.0.1:port`). Tests only;
    /// not in release builds, and nothing at runtime builds one from settings or the webview.
    #[cfg(any(test, debug_assertions))]
    #[doc(hidden)]
    pub fn fake(base: &str) -> Self {
        Self::build(format!("{base}/auth"), format!("{base}/token"), format!("{base}/revoke"), format!("{base}/gmail/v1/users/me"), false)
    }

    fn build(auth: String, token: String, revoke: String, api: String, https_only: bool) -> Self {
        // The OS TLS stack with the OS root certificates (SChannel on Windows).
        let tls = TlsConfig::builder().provider(TlsProvider::NativeTls).root_certs(RootCerts::PlatformVerifier).build();
        let agent = Agent::config_builder()
            .tls_config(tls)
            .https_only(https_only)
            .http_status_as_error(false)
            .max_redirects(0)
            .timeout_connect(Some(Duration::from_secs(15)))
            .timeout_global(Some(Duration::from_secs(120)))
            .user_agent("Folio")
            .build()
            .new_agent();
        Self { auth, token, revoke, api, agent }
    }

    /// Google's consent page for this sign-in: authorization code with PKCE (S256), a random
    /// `state`, offline access (a refresh token), read-only Gmail.
    pub(crate) fn consent_url(&self, client_id: &str, redirect: &str, challenge: &str, state: &str) -> String {
        let pairs = [
            ("client_id", client_id),
            ("redirect_uri", redirect),
            ("response_type", "code"),
            ("scope", SCOPE),
            ("code_challenge", challenge),
            ("code_challenge_method", "S256"),
            ("state", state),
            ("access_type", "offline"),
            ("prompt", "consent"),
        ];
        let query: Vec<String> = pairs.iter().map(|(k, v)| format!("{k}={}", utf8_percent_encode(v, NON_ALPHANUMERIC))).collect();
        format!("{}?{}", self.auth, query.join("&"))
    }

    pub(crate) fn exchange(&self, client: &Client, code: &str, verifier: &str, redirect: &str) -> Result<Tokens, Fail> {
        let mut form = vec![
            ("grant_type", "authorization_code"),
            ("code", code),
            ("code_verifier", verifier),
            ("redirect_uri", redirect),
            ("client_id", client.id),
        ];
        if !client.secret.is_empty() {
            form.push(("client_secret", client.secret));
        }
        self.token_call(&form)
    }

    pub(crate) fn refresh(&self, client: &Client, refresh_token: &str) -> Result<Tokens, Fail> {
        let mut form = vec![("grant_type", "refresh_token"), ("refresh_token", refresh_token), ("client_id", client.id)];
        if !client.secret.is_empty() {
            form.push(("client_secret", client.secret));
        }
        self.token_call(&form)
    }

    /// Best effort: revoking a refresh token also ends its access tokens.
    pub(crate) fn revoke(&self, token: &str) -> Result<(), Fail> {
        let (status, _) = read(self.agent.post(&self.revoke).send_form([("token", token)]), 64 << 10)?;
        if (200..300).contains(&status) { Ok(()) } else { Err(Fail::Bad(format!("Google did not revoke the token (HTTP {status})"))) }
    }

    fn token_call(&self, form: &[(&str, &str)]) -> Result<Tokens, Fail> {
        #[derive(Deserialize)]
        struct Answer {
            access_token: String,
            #[serde(default)]
            expires_in: u64,
            #[serde(default)]
            refresh_token: Option<String>,
            #[serde(default)]
            scope: String,
        }
        #[derive(Deserialize)]
        struct Refusal {
            #[serde(default)]
            error: String,
        }
        let (status, body) = read(self.agent.post(&self.token).send_form(form.iter().copied()), 1 << 20)?;
        match status {
            200..=299 => {
                let a: Answer = parse(&body)?;
                if !token_shaped(&a.access_token) || a.refresh_token.as_deref().is_some_and(|t| !token_shaped(t)) {
                    return Err(Fail::Bad("Google's token answer was malformed".into()));
                }
                Ok(Tokens { access: a.access_token, expires_in: a.expires_in, refresh: a.refresh_token, scope: a.scope })
            }
            429 | 500..=599 => Err(Fail::Later(format!("Google's sign-in service is busy (HTTP {status})"))),
            _ => {
                let error = serde_json::from_slice::<Refusal>(&body).map(|r| r.error).unwrap_or_default();
                let code: String = error.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '_').take(64).collect();
                match code.as_str() {
                    "invalid_grant" => Err(Fail::Revoked("Google no longer accepts this Gmail connection (revoked or expired)".into())),
                    "invalid_client" | "unauthorized_client" | "deleted_client" => {
                        Err(Fail::Revoked("Google no longer accepts this OAuth client (deleted, or its secret changed)".into()))
                    }
                    "" => Err(Fail::Bad(format!("Google refused the sign-in (HTTP {status})"))),
                    code => Err(Fail::Bad(format!("Google refused the sign-in ({code})"))),
                }
            }
        }
    }

    /// A Gmail API GET under `users/me/`. `path` is built only from validated IDs.
    pub(crate) fn get(&self, access: &str, path: &str, query: &[(&str, &str)], limit: u64) -> Result<Vec<u8>, Fail> {
        let mut req = self.agent.get(format!("{}/{path}", self.api)).header("Authorization", format!("Bearer {access}"));
        for (k, v) in query {
            req = req.query(*k, *v);
        }
        let (status, body) = read(req.call(), limit)?;
        match status {
            200..=299 => Ok(body),
            401 => Err(Fail::Unauthorized),
            404 => Err(Fail::NotFound),
            429 | 500..=599 => Err(Fail::Later(format!("Gmail is busy or unavailable (HTTP {status})"))),
            _ => Err(Fail::Bad(format!("Gmail refused the request (HTTP {status})"))),
        }
    }
}

/// Status and body, the body read up to `limit` bytes. A success body over the limit is an
/// error; an error body over it is dropped (only its status matters).
fn read(sent: Result<ureq::http::Response<ureq::Body>, ureq::Error>, limit: u64) -> Result<(u16, Vec<u8>), Fail> {
    let mut resp = sent.map_err(network)?;
    let status = resp.status().as_u16();
    match resp.body_mut().with_config().limit(limit).read_to_vec() {
        Ok(body) => Ok((status, body)),
        Err(ureq::Error::BodyExceedsLimit(_)) if (200..300).contains(&status) => {
            Err(Fail::Bad("Google's answer was larger than Folio accepts".into()))
        }
        Err(e) if (200..300).contains(&status) => Err(network(e)),
        Err(_) => Ok((status, Vec::new())),
    }
}

fn network(e: ureq::Error) -> Fail {
    // ureq's messages name hosts and paths at most; requests never carry secrets in the URL.
    let text: String = e.to_string().chars().take(160).collect();
    Fail::Later(format!("could not reach Google: {text}"))
}

pub(crate) fn parse<T: DeserializeOwned>(body: &[u8]) -> Result<T, Fail> {
    serde_json::from_slice(body).map_err(|_| Fail::Bad("Google's answer was malformed".into()))
}

/// Printable ASCII without spaces, bounded: safe in a header and a form.
fn token_shaped(t: &str) -> bool {
    !t.is_empty() && t.len() <= MAX_TOKEN && t.bytes().all(|b| b.is_ascii_graphic())
}

/// A PKCE verifier (64 hex characters from two v4 UUIDs: 244 random bits from the OS) and
/// its S256 challenge.
pub(crate) fn pkce() -> (String, String) {
    let verifier = format!("{}{}", uuid::Uuid::new_v4().simple(), uuid::Uuid::new_v4().simple());
    let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
    (verifier, challenge)
}

/// The loopback listener Google's consent page redirects to: bound to 127.0.0.1 on a port the
/// OS picks, it answers exactly one HTTP request and then closes.
pub(crate) struct Loopback {
    listener: TcpListener,
    pub redirect: String,
}

impl Loopback {
    pub(crate) fn bind() -> Result<Self, FolioError> {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))?;
        let redirect = format!("http://127.0.0.1:{}", listener.local_addr()?.port());
        Ok(Self { listener, redirect })
    }

    /// The query parameters of the first request that arrives within `timeout`. Connections
    /// that send nothing (a browser's speculative ones) are dropped and do not count.
    pub(crate) fn wait(self, timeout: Duration) -> Result<Vec<(String, String)>, FolioError> {
        let deadline = Instant::now() + timeout;
        self.listener.set_nonblocking(true)?;
        loop {
            match self.listener.accept() {
                Ok((mut stream, _)) => {
                    stream.set_nonblocking(false)?;
                    stream.set_read_timeout(Some(Duration::from_secs(10)))?;
                    let mut head = Vec::new();
                    let mut buf = [0u8; 2048];
                    while head.len() < 8192 && !head.windows(4).any(|w| w == b"\r\n\r\n") {
                        match stream.read(&mut buf) {
                            Ok(0) | Err(_) => break,
                            Ok(n) => head.extend_from_slice(&buf[..n]),
                        }
                    }
                    if head.is_empty() {
                        continue;
                    }
                    let page = "<!doctype html><meta charset=utf-8><title>Folio</title>\
                                <p style=\"font:16px system-ui;margin:3em\">You can close this tab and return to Folio.</p>";
                    let _ = write!(
                        stream,
                        "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\n\
                         Cache-Control: no-store\r\nConnection: close\r\n\r\n{page}",
                        page.len()
                    );
                    return Ok(query_pairs(&head));
                }
                Err(e) if e.kind() == ErrorKind::WouldBlock => {
                    if Instant::now() >= deadline {
                        return Err(FolioError::Conflict("no answer came back from the browser in time; try connecting again".into()));
                    }
                    std::thread::sleep(Duration::from_millis(100));
                }
                Err(e) => return Err(e.into()),
            }
        }
    }
}

/// `GET /?a=b&c=d HTTP/1.1` -> `[(a, b), (c, d)]`, percent- and plus-decoded.
fn query_pairs(head: &[u8]) -> Vec<(String, String)> {
    let line = head.split(|&b| b == b'\r' || b == b'\n').next().unwrap_or_default();
    let line = String::from_utf8_lossy(line);
    let mut words = line.split(' ');
    let (Some("GET"), Some(target)) = (words.next(), words.next()) else { return Vec::new() };
    let Some((_, query)) = target.split_once('?') else { return Vec::new() };
    let decode = |s: &str| percent_decode_str(&s.replace('+', " ")).decode_utf8_lossy().into_owned();
    query.split('&').filter_map(|p| p.split_once('=')).map(|(k, v)| (decode(k), decode(v))).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pkce_is_s256_of_a_long_random_verifier() {
        let (v, c) = pkce();
        assert_eq!(v.len(), 64);
        assert_ne!(pkce().0, v);
        assert_eq!(c, URL_SAFE_NO_PAD.encode(Sha256::digest(v.as_bytes())));
        // RFC 7636 appendix B.
        let rfc = URL_SAFE_NO_PAD.encode(Sha256::digest(b"dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"));
        assert_eq!(rfc, "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
    }

    #[test]
    fn loopback_answer_is_parsed() {
        let head = b"GET /?state=s%201&code=4/0Ab+c&scope=x HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n";
        assert_eq!(
            query_pairs(head),
            [("state".into(), "s 1".into()), ("code".into(), "4/0Ab c".into()), ("scope".into(), "x".into())]
        );
        assert!(query_pairs(b"POST /?code=x HTTP/1.1\r\n\r\n").is_empty());
        assert!(query_pairs(b"\x00\xff garbage").is_empty());
    }

    #[test]
    fn consent_url_asks_for_read_only_gmail_with_pkce() {
        let g = Google::default();
        let url = g.consent_url("id.apps.googleusercontent.com", "http://127.0.0.1:5555", "chal", "st");
        assert!(url.starts_with("https://accounts.google.com/o/oauth2/v2/auth?client_id=id%2Eapps"));
        assert!(url.contains("&scope=https%3A%2F%2Fwww%2Egoogleapis%2Ecom%2Fauth%2Fgmail%2Ereadonly&"));
        assert!(url.contains("&code_challenge_method=S256&") && url.contains("&state=st&"));
        assert!(url.contains("redirect_uri=http%3A%2F%2F127%2E0%2E0%2E1%3A5555"));
    }
}
