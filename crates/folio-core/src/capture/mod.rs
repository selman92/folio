//! Capture from phone: while the desktop's "Capture from phone" dialog is open, an HTTPS
//! listener on this computer's LAN address serves one small capture page to a phone on the
//! same network and takes its photos; each finished document goes through
//! `scan::import_scan` into the Inbox.
//!
//! This is the one deliberate exception to the plan's "no public listening port". It exists
//! only while the dialog is open (dropping the `Session` stops it), binds one address on a
//! random port, answers only under a random per-session token in the path (anything else is
//! a bare 404 before any body is read) and can only accept uploads: nothing in the library is
//! ever listed or read through it.
//!
//! Protocol, all under `/c/<token>/`:
//! - `GET /c/<token>/` the page; `capture.js` and `capture.css` next to it.
//! - `POST /c/<token>/upload?doc=<id>&page=<i>&pages=<n>`: one page's image bytes as the body
//!   (`Content-Type: image/jpeg` or `image/png`, with a `Content-Length`). `id` is the phone's
//!   own document id, `i` counts from 0. Pages are staged outside the library; the last one to
//!   arrive imports all `n` in order as one document keyed by `id`, so sending it again cannot
//!   add it twice. Answers `200` or a 4xx/5xx, each with a short plain-text reason.

use std::borrow::Cow;
use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::{self, BufRead, BufReader, Read, Write};
use std::net::{IpAddr, Ipv4Addr, TcpListener, TcpStream, UdpSocket};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::thread::JoinHandle;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use qrcode::QrCode;
use qrcode::render::svg;
use rcgen::{CertificateParams, DnType, ExtendedKeyUsagePurpose, KeyPair};
use rustls::pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer};
use rustls::{ServerConfig, ServerConnection, StreamOwned};

use crate::contract::ImportScanRequest;
use crate::db::Library;
use crate::error::FolioError;
use crate::scan::{self, worker::{MAX_IMAGE_FILE_BYTES, MAX_PAGES}};

const PAGE: &str = include_str!("page.html");
const SCRIPT: &str = include_str!("capture.js");
const STYLE: &str = include_str!("capture.css");
/// Sent with every answer. The page loads only its own two files and talks only to this
/// origin; photos are previewed from `blob:` URLs.
const CSP: &str = "default-src 'none'; script-src 'self'; style-src 'self'; img-src blob:; connect-src 'self'; \
                   base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

/// Request line plus headers.
const MAX_HEAD: u64 = 8 << 10;
/// Phones open a few connections at once; more than this are closed unanswered.
const MAX_CONNECTIONS: usize = 16;
/// Per read and per write, so a slow upload is fine but a silent connection is not.
const IO_TIMEOUT: Duration = Duration::from_secs(20);
/// Pages of documents not yet complete, across the session.
const MAX_STAGED_BYTES: u64 = 1 << 30;
/// Under the 825 days Apple platforms accept for a TLS server certificate.
const CERT_DAYS: i64 = 800;
const CERT_RENEW_AFTER: Duration = Duration::from_secs(700 * 86_400);

/// A running capture listener. Dropping it stops listening, forgets the token and removes
/// the staged pages.
pub struct Session {
    url: String,
    shared: Arc<Shared>,
    accept: Option<JoinHandle<()>>,
}

impl Session {
    /// Listens on `ip` (on a port the OS picks) until dropped. `dir` keeps the certificate
    /// across sessions (so the phone's exception for it sticks) and this session's staged
    /// pages; it must be outside the library, so neither ends up in backups or exports.
    // ponytail: the library is fixed at start; the dialog is modal, so a library switch
    // cannot happen while it is open. Pass a library getter if that ever changes.
    pub fn start(lib: Arc<Library>, dir: &Path, ip: Ipv4Addr) -> Result<Self, FolioError> {
        fs::create_dir_all(dir)?;
        let config = Arc::new(tls_config(dir, ip)?);
        let staging = dir.join("staging");
        let _ = fs::remove_dir_all(&staging); // an earlier session's, if it could not clean up
        fs::create_dir_all(&staging)?;
        let listener = TcpListener::bind((ip, 0))?;
        listener.set_nonblocking(true)?;
        let token = uuid::Uuid::new_v4().simple().to_string();
        let url = format!("https://{ip}:{}/c/{token}/", listener.local_addr()?.port());
        let shared = Arc::new(Shared::new(lib, token, staging));
        let s = Arc::clone(&shared);
        let accept = std::thread::Builder::new().name("folio-capture".into()).spawn(move || accept_loop(&listener, &config, &s))?;
        Ok(Self { url, shared, accept: Some(accept) })
    }

    /// `https://<ip>:<port>/c/<token>/`, the link the phone opens.
    pub fn url(&self) -> &str {
        &self.url
    }

    /// Documents added to the Inbox this session (a document sent twice counts once).
    pub fn received(&self) -> u32 {
        lock(&self.shared.state).received.len() as u32
    }
}

impl Drop for Session {
    fn drop(&mut self) {
        self.shared.stopped.store(true, Ordering::SeqCst);
        if let Some(t) = self.accept.take() {
            let _ = t.join(); // polls the flag every 50 ms
        }
        // Open connections end within their timeouts; give them a moment so their files go
        // with the folder. Anything still held is removed when the next session starts.
        let deadline = Instant::now() + Duration::from_secs(2);
        while self.shared.active.load(Ordering::SeqCst) > 0 && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(20));
        }
        let _ = fs::remove_dir_all(&self.shared.staging);
    }
}

/// This computer's IPv4 address on the local network the phone is on. On Windows: a private
/// address of an adapter that is up and has a default gateway (so not a VPN such as Tailscale,
/// nor a VirtualBox, VMware or WSL host-only network), Wi-Fi or Ethernet first, then by route
/// metric. Otherwise, and off Windows: the source address the OS would use to reach the
/// internet (a UDP `connect` only picks a route; nothing is sent).
// ponytail: one address is chosen; a machine on two real LANs (Wi-Fi and Ethernet, both with
// a gateway) gets the lower-metric one, and off Windows a VPN's default route wins. Offer a
// choice of addresses in the dialog if either comes up.
pub fn lan_ipv4() -> Result<Ipv4Addr, FolioError> {
    #[cfg(windows)]
    if let Some(ip) = choose(&adapters()) {
        return Ok(ip);
    }
    let socket = UdpSocket::bind((Ipv4Addr::UNSPECIFIED, 0))?;
    let found = socket.connect((Ipv4Addr::new(192, 0, 2, 1), 9)).and_then(|()| socket.local_addr()).ok();
    match found.map(|a| a.ip()) {
        Some(IpAddr::V4(ip)) if !ip.is_loopback() && !ip.is_unspecified() => Ok(ip),
        _ => Err(FolioError::Conflict(
            "this computer is not connected to a network; connect it to the same Wi-Fi as the phone and try again".into(),
        )),
    }
}

/// One unicast IPv4 address of a network adapter that is up and not loopback.
#[cfg_attr(not(windows), allow(dead_code))] // read on Windows only (and in tests)
#[derive(Debug, Clone, Copy)]
struct Candidate {
    ip: Ipv4Addr,
    /// The adapter has an IPv4 default gateway.
    gateway: bool,
    /// IANA interface type (`IF_TYPE_*`).
    if_type: u32,
    metric: u32,
}

#[cfg_attr(not(windows), allow(dead_code))]
const IF_TYPE_ETHERNET: u32 = 6;
#[cfg_attr(not(windows), allow(dead_code))]
const IF_TYPE_WIFI: u32 = 71;

/// A private address on an adapter with a gateway; Wi-Fi or Ethernet before other kinds, then
/// the lowest metric, then the order Windows lists them in.
#[cfg_attr(not(windows), allow(dead_code))]
fn choose(candidates: &[Candidate]) -> Option<Ipv4Addr> {
    candidates
        .iter()
        .filter(|c| c.gateway && c.ip.is_private())
        .min_by_key(|c| (!matches!(c.if_type, IF_TYPE_ETHERNET | IF_TYPE_WIFI), c.metric))
        .map(|c| c.ip)
}

/// The IPv4 addresses of every adapter that is up and not loopback, empty if Windows will not
/// say.
#[cfg(windows)]
fn adapters() -> Vec<Candidate> {
    use windows_sys::Win32::Foundation::{ERROR_BUFFER_OVERFLOW, NO_ERROR};
    use windows_sys::Win32::NetworkManagement::IpHelper::{
        GAA_FLAG_INCLUDE_GATEWAYS, GAA_FLAG_SKIP_ANYCAST, GAA_FLAG_SKIP_DNS_SERVER, GAA_FLAG_SKIP_FRIENDLY_NAME,
        GAA_FLAG_SKIP_MULTICAST, GetAdaptersAddresses, IF_TYPE_SOFTWARE_LOOPBACK, IP_ADAPTER_ADDRESSES_LH,
    };
    use windows_sys::Win32::NetworkManagement::Ndis::IfOperStatusUp;
    use windows_sys::Win32::Networking::WinSock::{AF_INET, SOCKADDR_IN, SOCKET_ADDRESS};

    // Windows writes a linked list into a caller-owned buffer and says how big it must be when
    // it is too small; adapters can appear between calls, hence a few tries. `u64` elements
    // keep the structures 8-byte aligned. Every pointer read below points into `buf`, which
    // lives until this function returns; nothing derived from it escapes (addresses are copied).
    let flags = GAA_FLAG_INCLUDE_GATEWAYS | GAA_FLAG_SKIP_ANYCAST | GAA_FLAG_SKIP_MULTICAST | GAA_FLAG_SKIP_DNS_SERVER
        | GAA_FLAG_SKIP_FRIENDLY_NAME;
    let mut size: u32 = 16 << 10;
    let mut buf: Vec<u64>;
    let mut tries = 0;
    loop {
        buf = vec![0; (size as usize).div_ceil(8)];
        // SAFETY: `buf` holds at least `size` bytes, as the call is told.
        let rc = unsafe {
            GetAdaptersAddresses(u32::from(AF_INET), flags, std::ptr::null(), buf.as_mut_ptr().cast(), &mut size)
        };
        match rc {
            NO_ERROR => break,
            ERROR_BUFFER_OVERFLOW if tries < 3 => tries += 1,
            _ => return Vec::new(), // ERROR_NO_DATA (no adapters) or a failure
        }
    }

    // SAFETY: a non-null `lpSockaddr` points at a sockaddr in `buf` whose family says what it
    // is; an `AF_INET` one is a `SOCKADDR_IN`.
    let v4 = |a: &SOCKET_ADDRESS| -> Option<Ipv4Addr> {
        if a.lpSockaddr.is_null() || unsafe { (*a.lpSockaddr).sa_family } != AF_INET {
            return None;
        }
        let sin = unsafe { &*a.lpSockaddr.cast::<SOCKADDR_IN>() };
        // `S_addr` is in network order: its bytes in memory are the address's octets.
        Some(Ipv4Addr::from(unsafe { sin.sin_addr.S_un.S_addr }.to_ne_bytes()))
    };
    let mut out = Vec::new();
    let mut adapter = buf.as_ptr().cast::<IP_ADAPTER_ADDRESSES_LH>();
    while !adapter.is_null() {
        // SAFETY: the first adapter starts the buffer; every `Next` is null or another
        // structure inside it, and so are the gateway and unicast lists hanging off each.
        let a = unsafe { &*adapter };
        if a.OperStatus == IfOperStatusUp && a.IfType != IF_TYPE_SOFTWARE_LOOPBACK {
            let mut gateway = false;
            let mut g = a.FirstGatewayAddress;
            while !g.is_null() {
                let entry = unsafe { &*g };
                gateway |= v4(&entry.Address).is_some_and(|ip| !ip.is_unspecified());
                g = entry.Next;
            }
            let mut u = a.FirstUnicastAddress;
            while !u.is_null() {
                let entry = unsafe { &*u };
                if let Some(ip) = v4(&entry.Address) {
                    out.push(Candidate { ip, gateway, if_type: a.IfType, metric: a.Ipv4Metric });
                }
                u = entry.Next;
            }
        }
        adapter = a.Next;
    }
    out
}

/// `text` as a QR code: an SVG, black on white with the standard quiet zone, so phone
/// cameras read it whatever the app's theme.
pub fn qr_svg(text: &str) -> Result<String, FolioError> {
    let code = QrCode::new(text.as_bytes()).map_err(|e| FolioError::Internal(format!("cannot draw the QR code: {e}")))?;
    Ok(code
        .render::<svg::Color>()
        .quiet_zone(true)
        .min_dimensions(232, 232)
        .dark_color(svg::Color("#000000"))
        .light_color(svg::Color("#ffffff"))
        .build())
}

// ---------------------------------------------------------------------------------------
// TLS
// ---------------------------------------------------------------------------------------

/// The server configuration with this address's certificate from `dir`, made (and the old
/// one removed) when there is none for this address, it is due for renewal or unusable.
fn tls_config(dir: &Path, ip: Ipv4Addr) -> Result<ServerConfig, FolioError> {
    let (cert_path, key_path) = (dir.join(format!("cert-{ip}.der")), dir.join(format!("key-{ip}.der")));
    let fresh = fs::metadata(&cert_path).and_then(|m| m.modified()).ok().and_then(|t| t.elapsed().ok());
    if fresh.is_some_and(|age| age < CERT_RENEW_AFTER)
        && let (Ok(cert), Ok(key)) = (fs::read(&cert_path), fs::read(&key_path))
        && let Ok(config) = server_config(cert, key)
    {
        return Ok(config);
    }
    for entry in fs::read_dir(dir)?.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if (name.starts_with("cert-") || name.starts_with("key-")) && name.ends_with(".der") {
            let _ = fs::remove_file(entry.path());
        }
    }
    let (cert, key) = self_signed(ip).map_err(|e| FolioError::Internal(format!("cannot make the certificate: {e}")))?;
    fs::write(&key_path, &key)?;
    fs::write(&cert_path, &cert)?;
    server_config(cert, key).map_err(|e| FolioError::Internal(format!("cannot use the certificate: {e}")))
}

/// A certificate for `ip` (as its subject alternative name) and its PKCS#8 key, both DER.
fn self_signed(ip: Ipv4Addr) -> Result<(Vec<u8>, Vec<u8>), rcgen::Error> {
    let now = time::OffsetDateTime::UNIX_EPOCH + SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default();
    let mut params = CertificateParams::new(vec![ip.to_string()])?;
    params.distinguished_name.push(DnType::CommonName, "Folio");
    params.extended_key_usages = vec![ExtendedKeyUsagePurpose::ServerAuth];
    params.not_before = now - time::Duration::days(1);
    params.not_after = now + time::Duration::days(CERT_DAYS);
    let key = KeyPair::generate()?; // ECDSA P-256
    let cert = params.self_signed(&key)?;
    Ok((cert.der().to_vec(), key.serialize_der()))
}

fn server_config(cert: Vec<u8>, key: Vec<u8>) -> Result<ServerConfig, rustls::Error> {
    // Deprecated only for lacking post-quantum key exchange, which a self-signed link on the
    // local network does not need; aws-lc-rs, the alternative, needs CMake and NASM to build.
    #[allow(deprecated)]
    let provider = rustls::crypto::ring::default_provider();
    ServerConfig::builder_with_provider(Arc::new(provider))
        .with_safe_default_protocol_versions()?
        .with_no_client_auth()
        .with_single_cert(vec![CertificateDer::from(cert)], PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(key)))
}

// ---------------------------------------------------------------------------------------
// Connections
// ---------------------------------------------------------------------------------------

struct Shared {
    lib: Arc<Library>,
    token: String,
    staging: PathBuf,
    stopped: AtomicBool,
    active: AtomicUsize,
    state: Mutex<State>,
}

#[derive(Default)]
struct State {
    /// Documents with pages still to come, by the phone's document id.
    pending: HashMap<String, Pending>,
    /// Bytes reserved for staged pages.
    staged: u64,
    /// Folder name for the next pending document.
    next: u64,
    /// Document ids imported this session.
    received: HashSet<String>,
}

struct Pending {
    dir: PathBuf,
    /// Staged file and size per page.
    pages: Vec<Option<(PathBuf, u64)>>,
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

impl Shared {
    fn new(lib: Arc<Library>, token: String, staging: PathBuf) -> Self {
        Self { lib, token, staging, stopped: AtomicBool::new(false), active: AtomicUsize::new(0), state: Mutex::default() }
    }
}

/// Counts an open connection for `Session::drop` and the connection cap.
struct Active(Arc<Shared>);

impl Drop for Active {
    fn drop(&mut self) {
        self.0.active.fetch_sub(1, Ordering::SeqCst);
    }
}

fn accept_loop(listener: &TcpListener, config: &Arc<ServerConfig>, shared: &Arc<Shared>) {
    while !shared.stopped.load(Ordering::SeqCst) {
        match listener.accept() {
            // Over the cap the stream is dropped here, which closes it.
            Ok((tcp, _)) if shared.active.load(Ordering::SeqCst) < MAX_CONNECTIONS => {
                shared.active.fetch_add(1, Ordering::SeqCst);
                let guard = Active(Arc::clone(shared));
                let config = Arc::clone(config);
                // A failed spawn drops the closure, and the guard with it.
                let _ = std::thread::Builder::new().name("folio-capture-conn".into()).spawn(move || {
                    let _ = serve(tcp, config, &guard.0);
                    drop(guard);
                });
            }
            Ok(_) => {}
            Err(_) => std::thread::sleep(Duration::from_millis(50)), // WouldBlock, or a refused accept
        }
    }
}

fn serve(tcp: TcpStream, config: Arc<ServerConfig>, shared: &Shared) -> io::Result<()> {
    tcp.set_nonblocking(false)?;
    tcp.set_read_timeout(Some(IO_TIMEOUT))?;
    tcp.set_write_timeout(Some(IO_TIMEOUT))?;
    let conn = ServerConnection::new(config).map_err(io::Error::other)?;
    let mut tls = StreamOwned::new(conn, tcp);
    handle(shared, &mut tls);
    tls.conn.send_close_notify();
    tls.flush()
}

// ---------------------------------------------------------------------------------------
// HTTP: one request per connection
// ---------------------------------------------------------------------------------------

struct Reply {
    status: u16,
    kind: &'static str,
    body: Cow<'static, str>,
}

fn reply(status: u16, kind: &'static str, body: impl Into<Cow<'static, str>>) -> Reply {
    Reply { status, kind, body: body.into() }
}

fn text(status: u16, body: impl Into<Cow<'static, str>>) -> Reply {
    reply(status, "text/plain; charset=utf-8", body)
}

fn not_found() -> Reply {
    text(404, "")
}

/// Reads one request from `stream`, answers it and returns. The stream is not closed here.
fn handle<S: Read + Write>(shared: &Shared, stream: S) {
    let mut r = BufReader::new(stream);
    let Reply { status, kind, body } = request(shared, &mut r).unwrap_or_else(|e| e);
    let reason = match status {
        200 => "OK",
        400 => "Bad Request",
        404 => "Not Found",
        409 => "Conflict",
        411 => "Length Required",
        413 => "Content Too Large",
        415 => "Unsupported Media Type",
        422 => "Unprocessable Content",
        503 => "Service Unavailable",
        507 => "Insufficient Storage",
        _ => "Internal Server Error",
    };
    let head = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: {kind}\r\nContent-Length: {}\r\nContent-Security-Policy: {CSP}\r\n\
         Cache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nReferrer-Policy: no-referrer\r\nConnection: close\r\n\r\n",
        body.len()
    );
    let w = r.get_mut();
    let _ = w.write_all(head.as_bytes()).and_then(|()| w.write_all(body.as_bytes())).and_then(|()| w.flush());
}

fn request<R: BufRead>(shared: &Shared, r: &mut R) -> Result<Reply, Reply> {
    let head = read_head(r).ok_or_else(|| text(400, "malformed request"))?;
    let mut words = head[0].split(' ');
    let (Some(method), Some(target)) = (words.next(), words.next()) else { return Err(text(400, "malformed request")) };
    // Everything lives under the token; anything else is a bare 404, before any body is read.
    let rest = target
        .strip_prefix("/c/")
        .and_then(|t| t.split_once('/'))
        .filter(|(token, _)| same(token.as_bytes(), shared.token.as_bytes()))
        .map(|(_, rest)| rest)
        .ok_or_else(not_found)?;
    let (path, query) = rest.split_once('?').unwrap_or((rest, ""));
    match (method, path) {
        ("GET", "") => Ok(reply(200, "text/html; charset=utf-8", PAGE)),
        ("GET", "capture.js") => Ok(reply(200, "text/javascript; charset=utf-8", SCRIPT)),
        ("GET", "capture.css") => Ok(reply(200, "text/css; charset=utf-8", STYLE)),
        ("POST", "upload") => upload(shared, &head, query, r),
        _ => Err(not_found()),
    }
}

/// Constant-time comparison (the token's length is no secret).
fn same(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && a.iter().zip(b).fold(0, |acc, (x, y)| acc | (x ^ y)) == 0
}

/// The request line and header lines, at most `MAX_HEAD` bytes in all.
fn read_head(r: &mut impl BufRead) -> Option<Vec<String>> {
    let mut lines = Vec::new();
    let mut left = MAX_HEAD;
    loop {
        let mut line = Vec::new();
        let n = r.by_ref().take(left).read_until(b'\n', &mut line).ok()?;
        if !line.ends_with(b"\n") {
            return None; // closed early, or over the limit
        }
        left -= n as u64;
        let line = String::from_utf8(line).ok()?;
        let line = line.trim_end_matches(['\r', '\n']);
        if line.is_empty() {
            return (!lines.is_empty()).then_some(lines);
        }
        lines.push(line.to_owned());
    }
}

fn header<'a>(head: &'a [String], name: &str) -> Option<&'a str> {
    head[1..].iter().find_map(|l| l.split_once(':').filter(|(k, _)| k.trim().eq_ignore_ascii_case(name)).map(|(_, v)| v.trim()))
}

/// A plain decimal number: digits only, no sign, no spaces.
fn number<T: std::str::FromStr>(s: Option<&str>) -> Option<T> {
    s.filter(|s| (1..=12).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_digit()))?.parse().ok()
}

fn upload(shared: &Shared, head: &[String], query: &str, body: &mut impl Read) -> Result<Reply, Reply> {
    let param = |k: &str| query.split('&').find_map(|p| p.strip_prefix(k)?.strip_prefix('='));
    let doc = param("doc")
        .filter(|d| (8..=64).contains(&d.len()) && d.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-'))
        .ok_or_else(|| text(400, "the document id is missing or malformed"))?;
    let pages: usize = number(param("pages"))
        .filter(|n| (1..=MAX_PAGES).contains(n))
        .ok_or_else(|| text(400, format!("a document has 1 to {MAX_PAGES} pages")))?;
    let page: usize = number(param("page")).filter(|&p| p < pages).ok_or_else(|| text(400, "the page number is wrong"))?;
    if header(head, "transfer-encoding").is_some() {
        return Err(text(411, "send each photo with a Content-Length"));
    }
    let len: u64 = number(header(head, "content-length")).ok_or_else(|| text(411, "send each photo with a Content-Length"))?;
    if len == 0 {
        return Err(text(400, "the photo is empty"));
    }
    if len > MAX_IMAGE_FILE_BYTES {
        return Err(text(413, format!("a photo can be at most {} MiB", MAX_IMAGE_FILE_BYTES >> 20)));
    }
    let ext = match header(head, "content-type").and_then(|t| t.split(';').next()).map(|t| t.trim().to_ascii_lowercase()).as_deref() {
        Some("image/jpeg") => "jpg",
        Some("image/png") => "png",
        _ => return Err(text(415, "send the photo as a JPEG or PNG image")),
    };

    let path = reserve(shared, doc, page, pages, len, ext)?;
    let wrote = File::create(&path).and_then(|mut f| io::copy(&mut body.take(len), &mut f));
    if !matches!(wrote, Ok(n) if n == len) {
        let _ = fs::remove_file(&path);
        lock(&shared.state).staged -= len;
        return Err(text(400, "the photo did not arrive in full; send it again"));
    }
    let Some((dir, paths)) = staged(shared, doc, page, path, len) else {
        return Ok(text(200, format!("page {} of {pages} received", page + 1)));
    };

    let req = ImportScanRequest { paths, target_folder_id: None, idempotency_key: format!("phone-capture:{doc}") };
    let result = scan::import_scan(&shared.lib, req);
    let _ = fs::remove_dir_all(dir);
    match result {
        Ok(_) => {
            lock(&shared.state).received.insert(doc.to_owned());
            Ok(text(200, "added to the Folio Inbox"))
        }
        Err(FolioError::Invalid(m)) => Err(text(422, m)),
        Err(FolioError::OutOfSpace(_)) => Err(text(507, "the drive Folio keeps its library on is full")),
        Err(e) => {
            eprintln!("folio: capture: {}", e.class()); // class only, like the other loops
            Err(text(500, "Folio could not add the document; send it again"))
        }
    }
}

/// Makes room for one page and names its file. Page 1's name becomes the document's title.
fn reserve(shared: &Shared, doc: &str, page: usize, pages: usize, len: u64, ext: &str) -> Result<PathBuf, Reply> {
    let mut st = lock(&shared.state);
    if shared.stopped.load(Ordering::SeqCst) {
        return Err(text(503, "Folio stopped listening"));
    }
    if st.staged + len > MAX_STAGED_BYTES {
        return Err(text(507, "Folio is holding too many unfinished pages; send the open document first"));
    }
    let dir = match st.pending.get(doc) {
        Some(p) if p.pages.len() != pages => return Err(text(409, "the page count changed; send the whole document again")),
        Some(p) => p.dir.clone(),
        None => {
            let dir = shared.staging.join(st.next.to_string());
            fs::create_dir_all(&dir).map_err(|_| text(500, "Folio could not store the photo"))?;
            st.next += 1;
            st.pending.insert(doc.to_owned(), Pending { dir: dir.clone(), pages: vec![None; pages] });
            dir
        }
    };
    let name = if page == 0 {
        // ponytail: UTC date; use the computer's local date if a late-evening scan's title matters.
        let now = time::OffsetDateTime::UNIX_EPOCH + SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default();
        format!("Phone scan {}.{ext}", now.date())
    } else {
        format!("page {}.{ext}", page + 1)
    };
    st.staged += len;
    Ok(dir.join(name))
}

/// Records a written page. When it was the last one missing, takes the document out of the
/// pending set and returns its folder and its pages in order.
fn staged(shared: &Shared, doc: &str, page: usize, path: PathBuf, len: u64) -> Option<(PathBuf, Vec<String>)> {
    let mut st = lock(&shared.state);
    let pending = st.pending.get_mut(doc)?;
    // A page sent again replaces the earlier copy.
    let old = pending.pages[page].replace((path.clone(), len));
    let complete = pending.pages.iter().all(Option::is_some);
    if let Some((old, old_len)) = old {
        if old != path {
            let _ = fs::remove_file(old);
        }
        st.staged -= old_len;
    }
    if !complete {
        return None;
    }
    let done = st.pending.remove(doc)?;
    let pages: Vec<(PathBuf, u64)> = done.pages.into_iter().flatten().collect();
    st.staged -= pages.iter().map(|(_, n)| n).sum::<u64>();
    Some((done.dir, pages.into_iter().map(|(p, _)| p.to_string_lossy().into_owned()).collect()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    /// A request in, the answer out.
    struct Duplex {
        input: Cursor<Vec<u8>>,
        output: Vec<u8>,
    }

    impl Read for Duplex {
        fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
            self.input.read(buf)
        }
    }

    impl Write for Duplex {
        fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
            self.output.write(buf)
        }
        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    struct Scratch(PathBuf, Shared);

    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn scratch() -> Scratch {
        let dir = std::env::temp_dir().join(crate::db::new_id("folio-capture-unit"));
        let lib = Arc::new(Library::open(dir.join("lib")).unwrap());
        fs::create_dir_all(dir.join("staging")).unwrap();
        let shared = Shared::new(lib, "0123456789abcdef0123456789abcdef".into(), dir.join("staging"));
        Scratch(dir, shared)
    }

    /// The status line and body of the answer, and how many request bytes were consumed.
    fn send(s: &Shared, head: &str, body_len: usize) -> (String, String, u64) {
        let mut input = head.as_bytes().to_vec();
        input.resize(input.len() + body_len, 0xFF);
        let mut d = Duplex { input: Cursor::new(input), output: Vec::new() };
        handle(s, &mut d);
        let out = String::from_utf8(d.output).unwrap();
        let (top, body) = out.split_once("\r\n\r\n").unwrap();
        (top.to_owned(), body.to_owned(), d.input.position())
    }

    fn post(target: &str, len: usize, kind: &str) -> String {
        format!("POST {target} HTTP/1.1\r\nHost: x\r\nContent-Type: {kind}\r\nContent-Length: {len}\r\n\r\n")
    }

    const OK: &str = "/c/0123456789abcdef0123456789abcdef/";

    #[test]
    fn the_wifi_address_wins_over_vpn_and_host_only_adapters() {
        let c = |ip: [u8; 4], gateway, if_type, metric| Candidate { ip: ip.into(), gateway, if_type, metric };
        // The machine this was reported on: a Tailscale exit node holds the default route.
        let tunnel = 53; // IF_TYPE_PROP_VIRTUAL
        let seen = [
            c([100, 99, 213, 100], true, tunnel, 5),
            c([192, 168, 56, 1], false, IF_TYPE_ETHERNET, 25),  // VirtualBox host-only
            c([192, 168, 158, 1], false, IF_TYPE_ETHERNET, 35), // VMware VMnet1
            c([192, 168, 109, 1], false, IF_TYPE_ETHERNET, 35), // VMware VMnet8
            c([172, 28, 240, 1], false, IF_TYPE_ETHERNET, 15),  // WSL vEthernet
            c([169, 254, 12, 7], false, IF_TYPE_ETHERNET, 75),  // disconnected
            c([192, 168, 1, 186], true, IF_TYPE_WIFI, 45),      // Wi-Fi, gateway 192.168.1.1
        ];
        assert_eq!(choose(&seen), Some(Ipv4Addr::new(192, 168, 1, 186)));
        // Wi-Fi or Ethernet before other kinds, then the lower metric.
        let two = [c([10, 0, 0, 5], true, tunnel, 1), c([10, 1, 0, 5], true, IF_TYPE_ETHERNET, 30), c([10, 2, 0, 5], true, IF_TYPE_WIFI, 20)];
        assert_eq!(choose(&two), Some(Ipv4Addr::new(10, 2, 0, 5)));
        // No private address with a gateway: nothing, and `lan_ipv4` falls back to the route.
        let none: Vec<_> = seen.iter().filter(|c| !c.ip.is_private()).copied().chain(seen[1..6].iter().copied()).collect();
        assert_eq!(choose(&none), None);
        assert_eq!(choose(&[]), None);
    }

    /// Reads the real adapters (no socket is opened); passes with no network at all too.
    #[cfg(windows)]
    #[test]
    fn the_real_adapters_never_give_a_local_only_address() {
        let found = choose(&adapters());
        println!("phone capture address on this machine: {found:?}");
        if let Some(ip) = found {
            assert!(!ip.is_loopback() && !ip.is_link_local() && !ip.is_unspecified(), "{ip}");
        }
    }

    #[test]
    fn only_the_token_path_answers_and_a_wrong_token_reads_no_body() {
        let t = scratch();
        let big = 1 << 20;
        for target in [
            "/c/0123456789abcdef0123456789abcdee/upload?doc=abcdefgh&page=0&pages=1",
            "/c/0123456789abcdef0123456789abcdef0/upload?doc=abcdefgh&page=0&pages=1",
            "/upload?doc=abcdefgh&page=0&pages=1",
            "/c//upload",
        ] {
            let (top, body, read) = send(&t.1, &post(target, big, "image/jpeg"), big);
            assert!(top.starts_with("HTTP/1.1 404 "), "{target}: {top}");
            assert!(body.is_empty());
            assert!(read <= MAX_HEAD, "{target}: read {read} bytes, into the body");
        }
        assert!(fs::read_dir(t.0.join("staging")).unwrap().next().is_none());

        let (top, body, _) = send(&t.1, &format!("GET {OK} HTTP/1.1\r\nHost: x\r\n\r\n"), 0);
        assert!(top.starts_with("HTTP/1.1 200 ") && top.contains("text/html"));
        assert!(top.contains("Cache-Control: no-store") && top.contains("Content-Security-Policy: default-src 'none';"));
        assert!(body.contains("capture.js"));
        let (top, _, _) = send(&t.1, &format!("GET {OK}../folio.db HTTP/1.1\r\n\r\n"), 0);
        assert!(top.starts_with("HTTP/1.1 404 "));
    }

    #[test]
    fn uploads_are_checked_before_their_body_is_read() {
        let t = scratch();
        let cases = [
            (format!("{OK}upload?doc=abcdefgh&page=0&pages=1"), MAX_IMAGE_FILE_BYTES as usize + 1, "image/jpeg", "413"),
            (format!("{OK}upload?doc=abcdefgh&page=1&pages=1"), 10, "image/jpeg", "400"),
            (format!("{OK}upload?doc=abcdefgh&page=0&pages=0"), 10, "image/jpeg", "400"),
            (format!("{OK}upload?doc=abcdefgh&page=0&pages=201"), 10, "image/jpeg", "400"),
            (format!("{OK}upload?doc=abcdefgh&page=-1&pages=2"), 10, "image/jpeg", "400"),
            (format!("{OK}upload?doc=abcdefgh&page=+1&pages=2"), 10, "image/jpeg", "400"),
            (format!("{OK}upload?doc=..%2F..%2Fx&page=0&pages=1"), 10, "image/jpeg", "400"),
            (format!("{OK}upload?doc=abc&page=0&pages=1"), 10, "image/jpeg", "400"),
            (format!("{OK}upload?doc=abcdefgh&page=0&pages=1"), 10, "text/html", "415"),
            (format!("{OK}upload?doc=abcdefgh&page=0&pages=1"), 0, "image/jpeg", "400"),
        ];
        for (target, len, kind, status) in cases {
            // Only the head is sent: reading any body would find nothing and fail differently.
            let (top, body, _) = send(&t.1, &post(&target, len, kind), 0);
            assert!(top.starts_with(&format!("HTTP/1.1 {status} ")), "{target} {len} {kind}: {top}");
            assert!(!body.is_empty(), "{target}: no reason given");
        }
        let (top, _, _) = send(&t.1, &format!("POST {OK}upload?doc=abcdefgh&page=0&pages=1 HTTP/1.1\r\nContent-Type: image/jpeg\r\n\r\n"), 0);
        assert!(top.starts_with("HTTP/1.1 411 "));
        // A cut-off body is not kept.
        let (top, _, _) = send(&t.1, &post(&format!("{OK}upload?doc=abcdefgh&page=0&pages=2"), 100, "image/jpeg"), 40);
        assert!(top.starts_with("HTTP/1.1 400 "));
        assert_eq!(lock(&t.1.state).staged, 0);
        let staged: Vec<_> = fs::read_dir(t.0.join("staging")).unwrap().flatten().flat_map(|d| fs::read_dir(d.path()).unwrap()).collect();
        assert!(staged.is_empty());
    }
}
