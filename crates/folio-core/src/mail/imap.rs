//! The app-password route's IMAP client: implicit TLS on port 993 through the OS TLS stack and
//! its certificate checks (SChannel on Windows), `LOGIN`, then read-only commands only. The
//! complete command set is `LOGIN`, `EXAMINE`, `UID SEARCH`, `UID FETCH` with `BODY.PEEK` and
//! `LOGOUT`: folders are opened read-only and nothing marks a message read, moves or deletes
//! it. Every string that goes on the wire is printable ASCII and quoted; every answer is read
//! with a size bound and a timeout, and parsed into narrow values before use.

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::time::Duration;

use base64::Engine;
use base64::alphabet::Alphabet;
use base64::engine::GeneralPurpose;
use base64::engine::general_purpose::NO_PAD;

use super::google::Fail;

/// IMAP over TLS. There is no plaintext or STARTTLS route.
pub(crate) const PORT: u16 = 993;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
/// For the TLS handshake and every read and write after it (short in tests, which wait it out).
#[cfg(not(test))]
const IO_TIMEOUT: Duration = Duration::from_secs(60);
#[cfg(test)]
const IO_TIMEOUT: Duration = Duration::from_secs(2);
/// An answer longer than its command allows is read to its end and dropped, up to this much;
/// past it the connection is given up.
const MAX_DRAIN: u64 = 256 << 20;
/// A `UID SEARCH` answer (about 11 bytes per message).
pub(crate) const MAX_SEARCH: usize = 8 << 20;

/// The sign-in was refused: only a new app password (or account setting) helps.
pub(crate) const LOGIN_REFUSED: &str = "the mail server did not accept this address and app password. Check that the app \
password is right and has not been revoked (for Gmail: myaccount.google.com/apppasswords; app passwords need \
2-Step Verification), and that IMAP is turned on for the account";

trait Stream: Read + Write + Send {}
impl<T: Read + Write + Send> Stream for T {}

pub(crate) struct Session {
    io: BufReader<Box<dyn Stream>>,
    tag: u32,
}

/// What `UID FETCH` gave for one message.
pub(crate) enum Fetched {
    /// The message is no longer in the folder.
    Gone,
    /// The answer was larger than the command allowed (it was read and dropped).
    TooLarge,
    Items(Items),
}

/// The data items of one message's `FETCH` answer, by upper-case name (`BODY[1.2]`, origin
/// suffixes such as `<0>` removed).
pub(crate) struct Items(HashMap<String, Tok>);

/// One value of an IMAP answer.
#[derive(Debug, Clone, PartialEq)]
pub(crate) enum Tok {
    Nil,
    Atom(String),
    /// A quoted string or a literal.
    Str(Vec<u8>),
    List(Vec<Tok>),
}

/// One response: its bytes (first line, literals and the lines after them), or only its first
/// bytes when it was longer than the command allows (`over`).
struct Resp {
    bytes: Vec<u8>,
    over: bool,
}

/// How a command ended.
struct Done {
    untagged: Vec<Resp>,
    ok: bool,
    /// The completion's text after `OK`/`NO`/`BAD`, response code included.
    text: String,
}

impl Session {
    /// The mail server at `host`, port 993, over TLS with the OS's certificate validation.
    pub(crate) fn tls(host: &str) -> Result<Self, Fail> {
        let tcp = tcp((host, PORT))?;
        let connector = native_tls::TlsConnector::new().map_err(|_| Fail::Later("this computer's TLS support is not available".into()))?;
        let stream = connector.connect(host, tcp).map_err(|e| match e {
            native_tls::HandshakeError::Failure(e) => Fail::Later(bounded(format!("could not connect securely to {host}: {e}"))),
            native_tls::HandshakeError::WouldBlock(_) => Fail::Later(format!("{host} did not answer in time")),
        })?;
        Self::start(Box::new(stream))
    }

    /// A local fake server on `127.0.0.1:port`, without TLS. Tests only; not in release
    /// builds, and nothing at runtime builds one from settings or the webview.
    #[cfg(any(test, debug_assertions))]
    pub(crate) fn plain(port: u16) -> Result<Self, Fail> {
        Self::start(Box::new(tcp((std::net::Ipv4Addr::LOCALHOST, port))?))
    }

    fn start(stream: Box<dyn Stream>) -> Result<Self, Fail> {
        let mut s = Self { io: BufReader::new(stream), tag: 0 };
        let greeting = s.response(4096)?;
        if greeting.bytes.starts_with(b"* OK") {
            Ok(s)
        } else if greeting.bytes.starts_with(b"* BYE") {
            Err(Fail::Later("the mail server is not taking connections right now".into()))
        } else {
            Err(Fail::Bad("that does not look like a mail (IMAP) server".into()))
        }
    }

    /// Signs in. A refusal is lasting (`Revoked`) unless the server says it is temporary.
    pub(crate) fn login(&mut self, user: &str, password: &str) -> Result<(), Fail> {
        let done = self.run(&format!("LOGIN {} {}", quote(user)?, quote(password)?), 64 << 10)?;
        if done.ok {
            return Ok(());
        }
        let text = done.text.to_ascii_lowercase();
        // ponytail: "try later" is told apart by RFC 5530 codes and a few words Gmail uses
        // ("Too many simultaneous connections"); add more as servers show them.
        let temporary = ["[unavailable]", "[inuse]", "[limit]", "simultaneous", "too many", "try again", "temporar"];
        if temporary.iter().any(|t| text.contains(t)) {
            Err(Fail::Later("the mail server is busy; Folio will try again".into()))
        } else {
            // Never the server's own text: it is not needed, and it could echo what was sent.
            Err(Fail::Revoked(LOGIN_REFUSED.into()))
        }
    }

    /// Opens `folder` read-only; returns its UIDVALIDITY and UIDNEXT.
    pub(crate) fn examine(&mut self, folder: &str) -> Result<(u32, u32), Fail> {
        if folder.chars().any(char::is_control) {
            return Err(Fail::Bad("that is not a folder name".into()));
        }
        let done = self.run(&format!("EXAMINE {}", quote(&mutf7(folder))?), 64 << 10)?;
        if !done.ok {
            return Err(Fail::Bad(format!("the mail server has no folder named {:?}", super::clean(folder, 100))));
        }
        let code = |name: &str| {
            done.untagged.iter().find_map(|r| {
                let line = String::from_utf8_lossy(&r.bytes);
                let rest = line.strip_prefix("* OK [")?;
                let (key, value) = rest.split_once(']')?.0.split_once(' ')?;
                key.eq_ignore_ascii_case(name).then(|| value.trim().parse::<u32>().ok()).flatten()
            })
        };
        match (code("UIDVALIDITY"), code("UIDNEXT")) {
            (Some(validity), Some(next)) if validity > 0 && next > 0 => Ok((validity, next)),
            _ => Err(Fail::Bad("the mail server's answer was malformed".into())),
        }
    }

    /// UIDs matching `criteria`, which Folio builds from numbers and dates only.
    pub(crate) fn search(&mut self, criteria: &str) -> Result<Vec<u32>, Fail> {
        let done = self.run(&format!("UID SEARCH {criteria}"), MAX_SEARCH)?;
        if !done.ok || done.untagged.iter().any(|r| r.over) {
            return Err(Fail::Bad("the mail server could not search the folder".into()));
        }
        let mut uids = Vec::new();
        for r in &done.untagged {
            let line = String::from_utf8_lossy(&r.bytes);
            let Some(rest) = line.strip_prefix("* SEARCH") else { continue };
            uids.extend(rest.split_ascii_whitespace().filter_map(|n| n.parse::<u32>().ok()).filter(|n| *n > 0));
        }
        Ok(uids)
    }

    /// `UID FETCH uid (items)`, the answer bounded by `cap` bytes. `items` must ask for body
    /// sections with `BODY.PEEK` only, so nothing is marked read.
    pub(crate) fn fetch(&mut self, uid: u32, items: &str, cap: usize) -> Result<Fetched, Fail> {
        let done = self.run(&format!("UID FETCH {uid} (UID {items})"), cap)?;
        if !done.ok {
            return Err(Fail::Later("the mail server could not read a message".into()));
        }
        let mut found: Option<HashMap<String, Tok>> = None;
        for r in &done.untagged {
            if r.over {
                // The answer for this command's only message (others' flag updates are small).
                return Ok(Fetched::TooLarge);
            }
            let Some(items) = fetch_items(&r.bytes) else { continue };
            if items.get("UID").and_then(number) == Some(u64::from(uid)) {
                found.get_or_insert_with(HashMap::new).extend(items);
            }
        }
        Ok(found.map_or(Fetched::Gone, |m| Fetched::Items(Items(m))))
    }

    /// Best effort: the server closes the connection either way.
    pub(crate) fn logout(mut self) {
        let _ = self.run("LOGOUT", 4096);
    }

    /// Sends one command and reads until its completion.
    fn run(&mut self, command: &str, cap: usize) -> Result<Done, Fail> {
        // Every argument was quoted or built from numbers: nothing can end the line early.
        if command.bytes().any(|b| !(0x20..0x7f).contains(&b)) {
            return Err(Fail::Bad("refused to send a malformed command".into()));
        }
        self.tag += 1;
        let tag = format!("F{}", self.tag);
        let stream = self.io.get_mut();
        stream.write_all(format!("{tag} {command}\r\n").as_bytes()).map_err(io_fail)?;
        stream.flush().map_err(io_fail)?;
        let mut untagged = Vec::new();
        loop {
            let r = self.response(cap)?;
            if let Some(rest) = r.bytes.strip_prefix(format!("{tag} ").as_bytes()) {
                let line = String::from_utf8_lossy(rest).trim_end().to_owned();
                let (status, text) = line.split_once(' ').unwrap_or((&line, ""));
                return Ok(Done { untagged, ok: status.eq_ignore_ascii_case("OK"), text: text.into() });
            }
            if r.bytes.starts_with(b"* BYE") && !command.eq_ignore_ascii_case("LOGOUT") {
                return Err(Fail::Later("the mail server closed the connection".into()));
            }
            if r.bytes.starts_with(b"+") {
                // A continuation request: Folio never sends literals.
                return Err(Fail::Bad("the mail server's answer was malformed".into()));
            }
            untagged.push(r);
        }
    }

    /// Reads one response: a line, and for each literal it announces (`{n}` at its end) the
    /// literal and the line after it. Past `cap` bytes the rest is read and dropped.
    fn response(&mut self, cap: usize) -> Result<Resp, Fail> {
        let mut r = Resp { bytes: Vec::new(), over: false };
        let mut drained = 0u64;
        loop {
            let tail = self.line(&mut r, cap, &mut drained)?;
            let Some(n) = literal_len(&tail) else { return Ok(r) };
            if !r.over && r.bytes.len() as u64 + n <= cap as u64 {
                let start = r.bytes.len();
                r.bytes.resize(start + n as usize, 0);
                self.io.read_exact(&mut r.bytes[start..]).map_err(io_fail)?;
            } else {
                r.over = true;
                r.bytes.truncate(64);
                drained += n;
                if drained > MAX_DRAIN {
                    return Err(Fail::Bad("the mail server's answer was larger than Folio accepts".into()));
                }
                let copied = std::io::copy(&mut (&mut self.io).take(n), &mut std::io::sink()).map_err(io_fail)?;
                if copied < n {
                    return Err(Fail::Later("the mail server closed the connection".into()));
                }
            }
        }
    }

    /// Appends one line (through its LF) to `r` while it fits `cap`; returns the line's end.
    fn line(&mut self, r: &mut Resp, cap: usize, drained: &mut u64) -> Result<Vec<u8>, Fail> {
        let mut tail = Vec::new();
        loop {
            let buf = self.io.fill_buf().map_err(io_fail)?;
            if buf.is_empty() {
                return Err(Fail::Later("the mail server closed the connection".into()));
            }
            let (n, end) = match buf.iter().position(|&b| b == b'\n') {
                Some(i) => (i + 1, true),
                None => (buf.len(), false),
            };
            let chunk = &buf[..n];
            if !r.over && r.bytes.len() + n <= cap {
                r.bytes.extend_from_slice(chunk);
            } else {
                if !r.over {
                    r.over = true;
                    r.bytes.extend_from_slice(&chunk[..n.min(64)]);
                    r.bytes.truncate(64);
                }
                *drained += n as u64;
                if *drained > MAX_DRAIN {
                    return Err(Fail::Bad("the mail server's answer was larger than Folio accepts".into()));
                }
            }
            tail.extend_from_slice(chunk);
            if tail.len() > 32 {
                tail.drain(..tail.len() - 32);
            }
            self.io.consume(n);
            if end {
                return Ok(tail);
            }
        }
    }
}

fn tcp(addr: impl ToSocketAddrs) -> Result<TcpStream, Fail> {
    // ponytail: the name lookup has the OS resolver's own timeout, not ours; resolve on a
    // helper thread with a deadline if a hanging resolver is ever seen to stall checks.
    let addrs = addr.to_socket_addrs().map_err(|_| Fail::Later("could not find the mail server (check the name and the network)".into()))?;
    let mut last = None;
    for a in addrs {
        match TcpStream::connect_timeout(&a, CONNECT_TIMEOUT) {
            Ok(s) => {
                s.set_read_timeout(Some(IO_TIMEOUT)).map_err(io_fail)?;
                s.set_write_timeout(Some(IO_TIMEOUT)).map_err(io_fail)?;
                return Ok(s);
            }
            Err(e) => last = Some(e),
        }
    }
    Err(last.map_or_else(|| Fail::Later("could not find the mail server".into()), io_fail))
}

fn io_fail(e: std::io::Error) -> Fail {
    use std::io::ErrorKind::{TimedOut, WouldBlock};
    match e.kind() {
        TimedOut | WouldBlock => Fail::Later("the mail server did not answer in time".into()),
        _ => Fail::Later(bounded(format!("could not reach the mail server: {e}"))),
    }
}

fn bounded(s: String) -> String {
    super::clean(&s, 200)
}

/// `{123}` at the end of a line (before CRLF): the length of the literal that follows.
fn literal_len(tail: &[u8]) -> Option<u64> {
    let t = tail.strip_suffix(b"\n")?;
    let t = t.strip_suffix(b"\r").unwrap_or(t).strip_suffix(b"}")?;
    let open = t.iter().rposition(|&b| b == b'{')?;
    let digits = &t[open + 1..];
    if digits.is_empty() || digits.len() > 12 || !digits.iter().all(u8::is_ascii_digit) {
        return None;
    }
    std::str::from_utf8(digits).ok()?.parse().ok()
}

/// A quoted string: printable ASCII only (so no CR, LF or NUL can reach the wire), with `\`
/// and `"` escaped.
pub(crate) fn quote(s: &str) -> Result<String, Fail> {
    if s.bytes().any(|b| !(0x20..0x7f).contains(&b)) {
        return Err(Fail::Bad("refused to send text with control or non-ASCII characters".into()));
    }
    Ok(format!("\"{}\"", s.replace('\\', "\\\\").replace('"', "\\\"")))
}

/// A folder name in IMAP's modified UTF-7 (RFC 3501 §5.1.3): `Rechnungen/Öl` -> `Rechnungen/&ANY-l`.
pub(crate) fn mutf7(name: &str) -> String {
    const ALPHABET: &str = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+,";
    let b64 = GeneralPurpose::new(&Alphabet::new(ALPHABET).expect("a valid alphabet"), NO_PAD);
    let mut out = String::new();
    let mut run: Vec<u8> = Vec::new();
    let flush = |run: &mut Vec<u8>, out: &mut String| {
        if !run.is_empty() {
            out.push('&');
            out.push_str(&b64.encode(&run));
            out.push('-');
            run.clear();
        }
    };
    for c in name.chars() {
        if (' '..='~').contains(&c) {
            flush(&mut run, &mut out);
            if c == '&' {
                out.push_str("&-");
            } else {
                out.push(c);
            }
        } else {
            let mut units = [0u16; 2];
            run.extend(c.encode_utf16(&mut units).iter().flat_map(|u| u.to_be_bytes()));
        }
    }
    flush(&mut run, &mut out);
    out
}

/// `SINCE 13-Dec-2026` for a time in seconds since the epoch (UTC date).
pub(crate) fn since(secs: i64) -> String {
    let d = mail_parser::DateTime::from_timestamp(secs);
    let month = mail_parser::MONTH.get(usize::from(d.month.clamp(1, 12)) - 1).copied().unwrap_or("Jan");
    format!("SINCE {}-{month}-{}", d.day, d.year)
}

/// An `INTERNALDATE` (`17-Jul-1996 02:44:25 -0700`) in milliseconds since the epoch.
pub(crate) fn internal_date(s: &str) -> Option<i64> {
    let d = mail_parser::DateTime::parse_rfc822(&s.trim().replacen('-', " ", 2))?;
    d.is_valid().then(|| d.to_timestamp() * 1000).filter(|t| *t > 0)
}

// ---------------------------------------------------------------------------
// Answers
// ---------------------------------------------------------------------------

/// `* 12 FETCH (UID 7 BODY[1] {3}\r\nabc)` -> {UID: 7, BODY[1]: "abc"}.
fn fetch_items(bytes: &[u8]) -> Option<HashMap<String, Tok>> {
    let mut p = Parser { b: bytes, i: 0 };
    let (Some(Tok::Atom(star)), Some(Tok::Atom(_)), Some(Tok::Atom(kind)), Some(Tok::List(list))) = (p.tok(0), p.tok(0), p.tok(0), p.tok(0)) else {
        return None;
    };
    if star != "*" || !kind.eq_ignore_ascii_case("FETCH") || list.len() % 2 != 0 {
        return None;
    }
    let mut items = HashMap::new();
    for pair in list.chunks(2) {
        let Tok::Atom(name) = &pair[0] else { return None };
        let mut name = name.to_ascii_uppercase();
        if name.starts_with("BODY[")
            && let Some(at) = name.rfind(']')
        {
            name.truncate(at + 1);
        }
        items.insert(name, pair[1].clone());
    }
    Some(items)
}

pub(crate) fn number(t: &Tok) -> Option<u64> {
    match t {
        Tok::Atom(a) => a.parse().ok(),
        _ => None,
    }
}

impl Items {
    pub(crate) fn get(&self, name: &str) -> Option<&Tok> {
        self.0.get(name)
    }

    /// A body section's bytes (`BODY[1.MIME]`), or of the first one starting with `prefix`.
    pub(crate) fn section(&self, prefix: &str) -> Option<&[u8]> {
        let value = self.0.get(prefix).or_else(|| self.0.iter().find(|(k, _)| k.starts_with(prefix)).map(|(_, v)| v))?;
        match value {
            Tok::Str(b) => Some(b),
            Tok::Nil => Some(&[]),
            _ => None,
        }
    }
}

/// Reads IMAP values: atoms (with `[...]` sections kept whole, as in `BODY[HEADER.FIELDS (A B)]`),
/// quoted strings, literals, `NIL` and parenthesised lists, nested at most 64 deep.
struct Parser<'a> {
    b: &'a [u8],
    i: usize,
}

impl Parser<'_> {
    fn tok(&mut self, depth: usize) -> Option<Tok> {
        while self.b.get(self.i) == Some(&b' ') {
            self.i += 1;
        }
        match *self.b.get(self.i)? {
            b'(' => {
                if depth >= 64 {
                    return None;
                }
                self.i += 1;
                let mut list = Vec::new();
                loop {
                    while self.b.get(self.i) == Some(&b' ') {
                        self.i += 1;
                    }
                    if *self.b.get(self.i)? == b')' {
                        self.i += 1;
                        return Some(Tok::List(list));
                    }
                    list.push(self.tok(depth + 1)?);
                }
            }
            b'"' => {
                self.i += 1;
                let mut s = Vec::new();
                loop {
                    match *self.b.get(self.i)? {
                        b'\\' => {
                            s.push(*self.b.get(self.i + 1)?);
                            self.i += 2;
                        }
                        b'"' => {
                            self.i += 1;
                            return Some(Tok::Str(s));
                        }
                        b'\r' | b'\n' => return None,
                        c => {
                            s.push(c);
                            self.i += 1;
                        }
                    }
                }
            }
            b'{' => {
                let close = self.i + self.b[self.i..].iter().position(|&b| b == b'}')?;
                let n: usize = std::str::from_utf8(&self.b[self.i + 1..close]).ok()?.parse().ok()?;
                let start = close + 1 + if self.b[close + 1..].starts_with(b"\r\n") { 2 } else { 1 };
                let end = start.checked_add(n).filter(|e| *e <= self.b.len())?;
                self.i = end;
                Some(Tok::Str(self.b[start..end].to_vec()))
            }
            b')' | b'\r' | b'\n' => None,
            _ => {
                let start = self.i;
                let mut bracket = 0u32;
                while let Some(&c) = self.b.get(self.i) {
                    match c {
                        b'\r' | b'\n' => break,
                        b'[' => bracket += 1,
                        b']' => bracket = bracket.saturating_sub(1),
                        b' ' | b'(' | b')' if bracket == 0 => break,
                        _ => {}
                    }
                    self.i += 1;
                }
                let atom = String::from_utf8_lossy(&self.b[start..self.i]).into_owned();
                Some(if atom.eq_ignore_ascii_case("NIL") { Tok::Nil } else { Tok::Atom(atom) })
            }
        }
    }
}

/// A part of a message worth a look: not text, not a container. `root` marks a message that is
/// a single part (its MIME header is the message header).
#[derive(Debug, PartialEq)]
pub(crate) struct Leaf {
    /// IMAP's part number (`1`, `2.1`): the ledger's part key and the section to fetch.
    pub section: String,
    pub root: bool,
    pub base64: bool,
    /// Encoded size in bytes, as the server declares it.
    pub size: u64,
}

/// The non-text leaves of a `BODYSTRUCTURE`, in MIME order, bounded in depth and count, into
/// multipart messages forwarded as attachments too.
pub(crate) fn leaves(structure: &Tok, max: usize) -> Vec<Leaf> {
    let mut out = Vec::new();
    walk(structure, "", 0, max, &mut out);
    out
}

fn walk(t: &Tok, section: &str, depth: usize, max: usize, out: &mut Vec<Leaf>) {
    let Tok::List(v) = t else { return };
    if depth > 16 || out.len() >= max {
        return;
    }
    if matches!(v.first(), Some(Tok::List(_))) {
        for (i, child) in v.iter().take_while(|c| matches!(c, Tok::List(_))).enumerate() {
            let s = if section.is_empty() { (i + 1).to_string() } else { format!("{section}.{}", i + 1) };
            walk(child, &s, depth + 1, max, out);
        }
        return;
    }
    let text = |i: usize| match v.get(i) {
        Some(Tok::Str(s)) => String::from_utf8_lossy(s).to_ascii_lowercase(),
        Some(Tok::Atom(a)) => a.to_ascii_lowercase(),
        _ => String::new(),
    };
    let root = section.is_empty();
    let section = if root { "1".to_owned() } else { section.to_owned() };
    match (text(0).as_str(), text(1).as_str()) {
        ("text" | "multipart", _) => {}
        ("message", "rfc822" | "global") => {
            // The forwarded message's own parts are `section.1`, `section.2`, ...
            // ponytail: a forwarded message that is itself one attachment is skipped.
            if let Some(inner @ Tok::List(parts)) = v.get(8)
                && matches!(parts.first(), Some(Tok::List(_)))
            {
                walk(inner, &section, depth + 1, max, out);
            }
        }
        ("message", _) => {}
        _ => out.push(Leaf { section, root, base64: text(5) == "base64", size: v.get(6).and_then(number).unwrap_or(0) }),
    }
}

// ---------------------------------------------------------------------------
// Addresses and servers
// ---------------------------------------------------------------------------

/// The mail server of the providers Folio knows, by address domain.
pub(crate) fn known_server(domain: &str) -> Option<&'static str> {
    match domain {
        "gmail.com" | "googlemail.com" => Some("imap.gmail.com"),
        "icloud.com" | "me.com" | "mac.com" => Some("imap.mail.me.com"),
        "yahoo.com" => Some("imap.mail.yahoo.com"),
        "fastmail.com" => Some("imap.fastmail.com"),
        _ => None,
    }
}

/// Outlook.com and Hotmail addresses: Microsoft no longer accepts passwords for IMAP there.
pub(crate) fn microsoft(domain: &str) -> bool {
    let labels: Vec<&str> = domain.split('.').collect();
    let brand = matches!(labels.first(), Some(&("outlook" | "hotmail" | "live" | "msn")));
    // outlook.com, hotmail.de, live.co.uk; not outlook.example.com.
    brand && (labels.len() == 2 || (labels.len() == 3 && matches!(labels[1], "co" | "com")))
}

/// A host name: letters, digits and hyphens in dot-separated labels, lower-cased. Never an IP
/// literal or a port.
pub(crate) fn hostname(s: &str) -> Option<String> {
    if s.chars().any(char::is_control) {
        return None;
    }
    let h = s.trim().strip_suffix('.').unwrap_or(s.trim()).to_ascii_lowercase();
    let labels: Vec<&str> = h.split('.').collect();
    let ok = h.len() <= 253
        && labels.len() >= 2
        && labels.iter().all(|l| {
            !l.is_empty() && l.len() <= 63 && !l.starts_with('-') && !l.ends_with('-') && l.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
        })
        && !labels.last().is_some_and(|tld| tld.bytes().all(|b| b.is_ascii_digit()));
    ok.then_some(h)
}

/// A mailbox address to sign in with: `local@host`, the local part from the usual unquoted
/// alphabet, the domain lower-cased.
pub(crate) fn login_address(s: &str) -> Option<String> {
    if s.chars().any(char::is_control) {
        return None;
    }
    let s = s.trim();
    let (local, domain) = s.rsplit_once('@')?;
    let local_ok = !local.is_empty()
        && local.len() <= 64
        && !local.starts_with('.')
        && !local.ends_with('.')
        && !local.contains("..")
        && local.bytes().all(|b| b.is_ascii_alphanumeric() || b"!#$%&'*+-/=?^_`{|}~.".contains(&b));
    let domain = hostname(domain)?;
    (local_ok && local.len() + 1 + domain.len() <= 254).then(|| format!("{local}@{domain}"))
}

/// An app password as pasted: surrounding whitespace and inner spaces removed (Google shows it
/// in four groups); then printable ASCII only.
pub(crate) fn app_password(s: &str) -> Option<String> {
    let p: String = s.trim().chars().filter(|c| *c != ' ').collect();
    (!p.is_empty() && p.len() <= 256 && p.bytes().all(|b| b.is_ascii_graphic())).then_some(p)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse(s: &[u8]) -> Option<Tok> {
        Parser { b: s, i: 0 }.tok(0)
    }

    #[test]
    fn values_are_parsed() {
        let t = parse(b"(\"a \\\"b\\\\\" NIL {3}\r\nx)y (A B) atom[HEADER.FIELDS (X Y)]<0>)").unwrap();
        assert_eq!(
            t,
            Tok::List(vec![
                Tok::Str(b"a \"b\\".to_vec()),
                Tok::Nil,
                Tok::Str(b"x)y".to_vec()),
                Tok::List(vec![Tok::Atom("A".into()), Tok::Atom("B".into())]),
                Tok::Atom("atom[HEADER.FIELDS (X Y)]<0>".into()),
            ])
        );
        // Malformed or truncated input is refused, never read past its end.
        for bad in [&b"(\"open"[..], b"({9}\r\nab)", b"(a", b"\"a\r\nb\"", b"{x}\r\n", b")"] {
            assert_eq!(parse(bad), None, "{}", String::from_utf8_lossy(bad));
        }
        let deep = format!("{}{}", "(".repeat(100), ")".repeat(100));
        assert_eq!(parse(deep.as_bytes()), None);
    }

    #[test]
    fn fetch_answers_are_read_by_item() {
        let items = fetch_items(b"* 3 FETCH (UID 17 RFC822.SIZE 99 BODY[HEADER.FIELDS (FROM SUBJECT)]<0> {7}\r\nFrom:\r\n BODY[1.MIME] NIL)\r\n").unwrap();
        let items = Items(items);
        assert_eq!(items.get("UID").and_then(number), Some(17));
        assert_eq!(items.section("BODY[HEADER.FIELDS"), Some(&b"From:\r\n"[..]));
        assert_eq!(items.section("BODY[1.MIME]"), Some(&b""[..]));
        assert!(fetch_items(b"* 3 EXISTS\r\n").is_none());
        assert!(fetch_items(b"* 3 FETCH (UID)\r\n").is_none());
    }

    #[test]
    fn literal_lengths_end_a_line() {
        assert_eq!(literal_len(b"BODY[1] {12}\r\n"), Some(12));
        assert_eq!(literal_len(b"{0}\r\n"), Some(0));
        assert_eq!(literal_len(b"\"{12}\"\r\n"), None);
        assert_eq!(literal_len(b"{1x}\r\n"), None);
        assert_eq!(literal_len(b"{99999999999999}\r\n"), None);
    }

    #[test]
    fn structures_give_their_attachment_parts() {
        let s = parse(
            b"((\"TEXT\" \"PLAIN\" (\"CHARSET\" \"utf-8\") NIL NIL \"7BIT\" 12 1)\
              (\"APPLICATION\" \"PDF\" (\"NAME\" \"a.pdf\") NIL NIL \"BASE64\" 4000 NIL (\"ATTACHMENT\" NIL) NIL)\
              ((\"TEXT\" \"HTML\" NIL NIL NIL \"QUOTED-PRINTABLE\" 10 1)(\"IMAGE\" \"PNG\" NIL \"<x>\" NIL \"BASE64\" 900) \"RELATED\")\
              (\"MESSAGE\" \"RFC822\" NIL NIL NIL \"7BIT\" 5000 NIL\
                 ((\"TEXT\" \"PLAIN\" NIL NIL NIL \"7BIT\" 1 1)(\"APPLICATION\" \"OCTET-STREAM\" NIL NIL NIL \"BINARY\" 70 NIL) \"MIXED\") 40)\
              \"MIXED\")",
        )
        .unwrap();
        let got: Vec<(String, bool, u64)> = leaves(&s, 100).into_iter().map(|l| (l.section, l.base64, l.size)).collect();
        assert_eq!(got, [("2".into(), true, 4000), ("3.2".into(), true, 900), ("4.2".into(), false, 70)]);
        let single = parse(b"(\"APPLICATION\" \"PDF\" NIL NIL NIL \"BASE64\" 10 NIL)").unwrap();
        assert_eq!(leaves(&single, 100), [Leaf { section: "1".into(), root: true, base64: true, size: 10 }]);
        assert!(leaves(&parse(b"(\"TEXT\" \"PLAIN\" NIL NIL NIL \"7BIT\" 1 1)").unwrap(), 100).is_empty());
        assert_eq!(leaves(&s, 1).len(), 1, "bounded in count");
    }

    #[test]
    fn strings_on_the_wire() {
        assert_eq!(quote("a\"b\\c").unwrap(), "\"a\\\"b\\\\c\"");
        for bad in ["a\r\nb", "a\nb", "a\0", "ä"] {
            assert!(quote(bad).is_err(), "{bad:?}");
        }
        // RFC 3501 §5.1.3's example, and `&` itself.
        assert_eq!(mutf7("~peter/mail/台北/日本語"), "~peter/mail/&U,BTFw-/&ZeVnLIqe-");
        assert_eq!(mutf7("A&B Öl"), "A&-B &ANY-l");
        assert_eq!(since(1_765_584_000), "SINCE 13-Dec-2025");
        assert_eq!(internal_date("17-Jul-1996 02:44:25 -0700"), Some(837_596_665_000));
        assert_eq!(internal_date(" 1-Feb-2026 00:00:00 +0000"), Some(1_769_904_000_000));
        assert_eq!(internal_date("garbage"), None);
    }

    #[test]
    fn addresses_servers_and_passwords() {
        assert_eq!(login_address(" Me.Name+tag@Gmail.COM ").as_deref(), Some("Me.Name+tag@gmail.com"));
        for bad in ["me", "@gmail.com", "me@", "a b@gmail.com", "\"q\"@x.com", "me@gmail.com\r\nA1 LOGOUT", "me@[127.0.0.1]", "me@localhost", "me@x.com:143", "a..b@x.com"] {
            assert_eq!(login_address(bad), None, "{bad:?}");
        }
        assert_eq!(hostname("IMAP.Example.org.").as_deref(), Some("imap.example.org"));
        for bad in ["127.0.0.1", "imap.example.org:993", "[::1]", "-a.example", "a_b.example", "imap example.org", "localhost", "imap.example.org\r\n", ""] {
            assert_eq!(hostname(bad), None, "{bad:?}");
        }
        assert_eq!(known_server("googlemail.com"), Some("imap.gmail.com"));
        assert!(microsoft("outlook.com") && microsoft("hotmail.co.uk") && microsoft("live.de"));
        assert!(!microsoft("outlook.example.com") && !microsoft("gmail.com"));
        assert_eq!(app_password(" abcd efgh ijkl mnop\n").as_deref(), Some("abcdefghijklmnop"));
        for bad in ["", "   ", "abc\r\ndef", "abc\tdef", "pässword"] {
            assert_eq!(app_password(bad), None, "{bad:?}");
        }
    }
}
