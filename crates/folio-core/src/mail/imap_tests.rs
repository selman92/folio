//! The app-password route against a local fake IMAP server, driven from these tests like the
//! fake Google next door. The fake refuses (and records) every command that could change the
//! mailbox or mark mail read; each test's fixture fails if any was sent.

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::{Arc, Mutex};

use base64::engine::general_purpose::STANDARD;

use super::*;
use crate::contract::{BackupRequest, MailMethod, ReviewState, RestoreRequest, Settings};

const ADDRESS: &str = "owner@gmail.com";
/// As Google shows it: four groups of four.
const APP_PASSWORD: &str = "abcd efgh ijkl mnop";
const PASSWORD: &str = "abcdefghijklmnop";
const DAY: i64 = 86_400;

// ---------------------------------------------------------------------------
// Fake IMAP server
// ---------------------------------------------------------------------------

/// One MIME part as the server stores it: its MIME header (blank line included), its body as
/// sent (transfer-encoded), and what BODYSTRUCTURE says about it.
#[derive(Clone)]
struct FPart {
    mime: String,
    body: Vec<u8>,
    ty: &'static str,
    sub: &'static str,
    enc: &'static str,
    /// Declared size when it differs from the body's.
    declared: Option<u64>,
}

#[derive(Clone)]
struct FMsg {
    uid: u32,
    /// INTERNALDATE, seconds since the epoch.
    date: i64,
    header: String,
    /// A single-part message's one part (its header lines are in `header`), else the parts of a
    /// multipart/mixed message.
    root: Option<FPart>,
    parts: Vec<FPart>,
}

struct Folder {
    validity: u32,
    next: u32,
    messages: Vec<FMsg>,
}

#[derive(Default)]
struct ImapState {
    password: String,
    /// By name on the wire (modified UTF-7).
    folders: HashMap<String, Folder>,
    /// Every command line received, tag removed.
    log: Vec<String>,
    /// Commands a read-only client must never send.
    violations: Vec<String>,
    connections: usize,
    /// The next connection is closed right after the greeting.
    drop_next: bool,
    /// The next connection never says anything.
    silent_next: bool,
    /// The next LOGIN gets this refusal.
    login_reply: Option<String>,
    /// The first FETCH of this UID waits until the test says go.
    pause_at: Option<(u32, std::sync::mpsc::Receiver<()>)>,
}

struct FakeImap {
    port: u16,
    state: Arc<Mutex<ImapState>>,
}

impl FakeImap {
    fn start() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let mut folders = HashMap::new();
        folders.insert("INBOX".to_owned(), Folder { validity: 7, next: 1, messages: Vec::new() });
        let state = Arc::new(Mutex::new(ImapState { password: PASSWORD.into(), folders, ..ImapState::default() }));
        let shared = Arc::clone(&state);
        std::thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                let shared = Arc::clone(&shared);
                std::thread::spawn(move || imap_session(stream, &shared));
            }
        });
        Self { port, state }
    }

    fn st(&self) -> MutexGuard<'_, ImapState> {
        lock(&self.state)
    }

    /// Mail arrives in `folder` (created if new): it gets the folder's next UID. Returns it.
    fn deliver(&self, folder: &str, mut msg: FMsg) -> u32 {
        let mut st = self.st();
        let f = st.folders.entry(imap::mutf7(folder)).or_insert(Folder { validity: 99, next: 1, messages: Vec::new() });
        msg.uid = f.next;
        f.next += 1;
        f.messages.push(msg);
        f.next - 1
    }

    /// The server renumbers the folder: a new UIDVALIDITY and new UIDs for the same messages.
    fn renumber(&self, folder: &str) {
        let mut st = self.st();
        let f = st.folders.get_mut(folder).unwrap();
        f.validity += 1;
        f.next += 100;
        for m in &mut f.messages {
            m.uid += 100;
        }
    }

    /// A message is deleted from the folder (by another mail program).
    fn expunge(&self, folder: &str, uid: u32) {
        self.st().folders.get_mut(folder).unwrap().messages.retain(|m| m.uid != uid);
    }

    fn count(&self, fragment: &str) -> usize {
        self.st().log.iter().filter(|l| l.contains(fragment)).count()
    }

    /// The first FETCH of `uid` waits for a send on the returned sender (within the client's
    /// 2-second read timeout in tests).
    fn pause_at(&self, uid: u32) -> std::sync::mpsc::Sender<()> {
        let (go, wait) = std::sync::mpsc::channel();
        self.st().pause_at = Some((uid, wait));
        go
    }
}

fn imap_session(stream: TcpStream, state: &Mutex<ImapState>) {
    let (silent, drop_now) = {
        let mut st = lock(state);
        st.connections += 1;
        (std::mem::take(&mut st.silent_next), std::mem::take(&mut st.drop_next))
    };
    if silent {
        std::thread::sleep(std::time::Duration::from_secs(5));
        return;
    }
    let mut out = stream.try_clone().unwrap();
    let mut reader = BufReader::new(stream);
    let _ = out.write_all(b"* OK [CAPABILITY IMAP4rev1] fake ready\r\n");
    if drop_now {
        return;
    }
    let mut selected: Option<String> = None;
    loop {
        let mut line = String::new();
        if reader.read_line(&mut line).unwrap_or(0) == 0 {
            return;
        }
        let line = line.trim_end_matches(['\r', '\n']).to_owned();
        let Some((tag, cmd)) = line.split_once(' ') else { return };
        let gate = {
            let mut st = lock(state);
            let hit = st.pause_at.as_ref().is_some_and(|(uid, _)| cmd.starts_with(&format!("UID FETCH {uid} ")));
            if hit { st.pause_at.take().map(|(_, wait)| wait) } else { None }
        };
        if let Some(wait) = gate {
            let _ = wait.recv();
        }
        let reply = respond(&mut lock(state), cmd, &mut selected);
        let done = cmd.eq_ignore_ascii_case("LOGOUT");
        let _ = out.write_all(&reply.replace(b"{TAG}", tag.as_bytes()));
        if done {
            return;
        }
    }
}

trait ReplaceBytes {
    fn replace(&self, from: &[u8], to: &[u8]) -> Vec<u8>;
}

impl ReplaceBytes for Vec<u8> {
    /// Only the completion line carries the tag: replace the last occurrence.
    fn replace(&self, from: &[u8], to: &[u8]) -> Vec<u8> {
        let at = self.windows(from.len()).rposition(|w| w == from).unwrap();
        [&self[..at], to, &self[at + from.len()..]].concat()
    }
}

/// Words of a command line: quoted strings unescaped, atoms as they are.
fn words(s: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut chars = s.chars().peekable();
    while let Some(&c) = chars.peek() {
        if c == ' ' {
            chars.next();
        } else if c == '"' {
            chars.next();
            let mut w = String::new();
            while let Some(c) = chars.next() {
                match c {
                    '\\' => w.extend(chars.next()),
                    '"' => break,
                    c => w.push(c),
                }
            }
            out.push(w);
        } else {
            let mut w = String::new();
            while let Some(&c) = chars.peek() {
                if c == ' ' {
                    break;
                }
                w.push(c);
                chars.next();
            }
            out.push(w);
        }
    }
    out
}

fn respond(st: &mut ImapState, cmd: &str, selected: &mut Option<String>) -> Vec<u8> {
    st.log.push(cmd.to_owned());
    let w = words(cmd);
    let verb = w.first().map(|v| v.to_ascii_uppercase()).unwrap_or_default();
    let ok = |text: &str| format!("{{TAG}} OK {text}\r\n").into_bytes();
    match verb.as_str() {
        "LOGIN" => {
            if let Some(reply) = st.login_reply.take() {
                return format!("{{TAG}} {reply}\r\n").into_bytes();
            }
            if w.len() == 3 && w[1] == ADDRESS && w[2] == st.password {
                ok("LOGIN completed")
            } else {
                b"{TAG} NO [AUTHENTICATIONFAILED] Invalid credentials (Failure)\r\n".to_vec()
            }
        }
        "EXAMINE" if w.len() == 2 => match st.folders.get(&w[1]) {
            Some(f) => {
                *selected = Some(w[1].clone());
                let mut r = format!("* {} EXISTS\r\n* OK [UIDVALIDITY {}] UIDs valid\r\n", f.messages.len(), f.validity);
                r += &format!("* OK [UIDNEXT {}] Predicted next UID\r\n{{TAG}} OK [READ-ONLY] EXAMINE completed\r\n", f.next);
                r.into_bytes()
            }
            None => b"{TAG} NO [NONEXISTENT] Unknown Mailbox\r\n".to_vec(),
        },
        "UID" if w.get(1).is_some_and(|v| v.eq_ignore_ascii_case("SEARCH")) => {
            let Some(f) = selected.as_ref().and_then(|s| st.folders.get(s)) else { return b"{TAG} BAD no folder\r\n".to_vec() };
            let uids: Vec<u32> = match (w.get(2).map(|s| s.to_ascii_uppercase()).as_deref(), w.get(3)) {
                (Some("UID"), Some(range)) => {
                    let from: u32 = range.trim_end_matches(":*").parse().unwrap();
                    let mut u: Vec<u32> = f.messages.iter().map(|m| m.uid).filter(|u| *u >= from).collect();
                    // RFC 3501: `n:*` with n past the last UID still matches the last message.
                    if u.is_empty() {
                        u.extend(f.messages.iter().map(|m| m.uid).max());
                    }
                    u
                }
                (Some("ALL"), None) => f.messages.iter().map(|m| m.uid).collect(),
                (Some("SINCE"), Some(date)) => {
                    let day = mail_parser::DateTime::parse_rfc822(&format!("{} 00:00:00 +0000", date.replace('-', " "))).unwrap().to_timestamp() / DAY;
                    f.messages.iter().filter(|m| m.date / DAY >= day).map(|m| m.uid).collect()
                }
                _ => return b"{TAG} BAD search\r\n".to_vec(),
            };
            let list: Vec<String> = uids.iter().map(u32::to_string).collect();
            format!("* SEARCH {}\r\n{{TAG}} OK SEARCH completed\r\n", list.join(" ")).into_bytes()
        }
        "UID" if w.get(1).is_some_and(|v| v.eq_ignore_ascii_case("FETCH")) => {
            let rest = cmd.splitn(4, ' ').nth(3).unwrap_or("");
            let items = fetch_items(rest.trim().trim_start_matches('(').trim_end_matches(')'));
            for item in &items {
                let up = item.to_ascii_uppercase();
                if up.starts_with("BODY[") || up.starts_with("BINARY[") || matches!(up.as_str(), "RFC822" | "RFC822.TEXT" | "RFC822.HEADER") {
                    st.violations.push(format!("a fetch that marks mail read: {cmd}"));
                    return b"{TAG} BAD read-only\r\n".to_vec();
                }
            }
            let Some(f) = selected.as_ref().and_then(|s| st.folders.get(s)) else { return b"{TAG} BAD no folder\r\n".to_vec() };
            let uid: u32 = w[2].parse().unwrap();
            let Some((seq, m)) = f.messages.iter().enumerate().find(|(_, m)| m.uid == uid) else { return ok("FETCH completed") };
            let mut r = format!("* {} FETCH (", seq + 1).into_bytes();
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    r.push(b' ');
                }
                r.extend(fetch_item(m, item));
            }
            r.extend(b")\r\n{TAG} OK FETCH completed\r\n");
            r
        }
        "LOGOUT" => b"* BYE fake logging out\r\n{TAG} OK LOGOUT completed\r\n".to_vec(),
        "CAPABILITY" | "NOOP" => ok("done"),
        _ => {
            st.violations.push(format!("a command a read-only client never sends: {cmd}"));
            b"{TAG} BAD not allowed\r\n".to_vec()
        }
    }
}

/// `UID BODY.PEEK[HEADER.FIELDS (A B)]<0.10> BODYSTRUCTURE` -> its items.
fn fetch_items(s: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut depth = 0;
    for c in s.chars() {
        match c {
            '[' => depth += 1,
            ']' => depth -= 1,
            ' ' if depth == 0 => {
                if !cur.is_empty() {
                    out.push(std::mem::take(&mut cur));
                }
                continue;
            }
            _ => {}
        }
        cur.push(c);
    }
    if !cur.is_empty() {
        out.push(cur);
    }
    out
}

fn fetch_item(m: &FMsg, item: &str) -> Vec<u8> {
    let up = item.to_ascii_uppercase();
    let literal = |name: &str, data: &[u8]| {
        let mut v = format!("{name} {{{}}}\r\n", data.len()).into_bytes();
        v.extend_from_slice(data);
        v
    };
    match up.as_str() {
        "UID" => format!("UID {}", m.uid).into_bytes(),
        "INTERNALDATE" => {
            let d = mail_parser::DateTime::from_timestamp(m.date);
            format!("INTERNALDATE \"{:02}-{}-{} {:02}:{:02}:{:02} +0000\"", d.day, mail_parser::MONTH[usize::from(d.month) - 1], d.year, d.hour, d.minute, d.second)
                .into_bytes()
        }
        "BODYSTRUCTURE" => format!("BODYSTRUCTURE {}", structure(m)).into_bytes(),
        _ => {
            let peek = up.strip_prefix("BODY.PEEK[").expect("a peek");
            let (section, partial) = peek.split_once(']').unwrap();
            let mut data: Vec<u8> = if let Some(fields) = section.strip_prefix("HEADER.FIELDS (") {
                let names: Vec<String> = fields.trim_end_matches(')').split(' ').map(|n| format!("{n}:")).collect();
                let mut keep = false;
                let mut h = String::new();
                for line in m.header.split_inclusive("\r\n") {
                    if !line.starts_with([' ', '\t']) {
                        keep = names.iter().any(|n| line.to_ascii_uppercase().starts_with(n.as_str()));
                    }
                    if keep {
                        h.push_str(line);
                    }
                }
                h.push_str("\r\n");
                h.into_bytes()
            } else if let Some(n) = section.strip_suffix(".MIME") {
                m.parts[n.parse::<usize>().unwrap() - 1].mime.clone().into_bytes()
            } else {
                let n: usize = section.parse().expect("a part number");
                match &m.root {
                    Some(root) if n == 1 => root.body.clone(),
                    _ => m.parts[n - 1].body.clone(),
                }
            };
            let mut name = format!("BODY[{section}]");
            if let Some(range) = partial.strip_prefix('<') {
                let (from, len) = range.trim_end_matches('>').split_once('.').unwrap();
                let (from, len): (usize, usize) = (from.parse().unwrap(), len.parse().unwrap());
                data = data.get(from..).unwrap_or_default().iter().take(len).copied().collect();
                name = format!("{name}<{from}>");
            }
            literal(&name, &data)
        }
    }
}

fn structure(m: &FMsg) -> String {
    let leaf = |p: &FPart| {
        let size = p.declared.unwrap_or(p.body.len() as u64);
        let lines = if p.ty == "TEXT" { " 1" } else { "" };
        format!("(\"{}\" \"{}\" NIL NIL NIL \"{}\" {size}{lines} NIL NIL NIL)", p.ty, p.sub, p.enc)
    };
    match &m.root {
        Some(root) => leaf(root),
        None => format!("({} \"MIXED\" (\"BOUNDARY\" \"b\") NIL NIL)", m.parts.iter().map(leaf).collect::<String>()),
    }
}

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------

fn b64(bytes: &[u8]) -> Vec<u8> {
    let text = STANDARD.encode(bytes);
    text.as_bytes().chunks(76).flat_map(|l| [l, b"\r\n"].concat()).collect()
}

fn text_part() -> FPart {
    FPart {
        mime: "Content-Type: text/plain; charset=utf-8\r\n\r\n".into(),
        body: b"Please find the document attached.\r\n".to_vec(),
        ty: "TEXT",
        sub: "PLAIN",
        enc: "7BIT",
        declared: None,
    }
}

/// An attachment with these MIME header lines (Content-Transfer-Encoding: base64 added).
fn part(ty: &'static str, sub: &'static str, headers: &str, bytes: &[u8]) -> FPart {
    FPart {
        mime: format!("{headers}\r\nContent-Transfer-Encoding: base64\r\n\r\n"),
        body: b64(bytes),
        ty,
        sub,
        enc: "BASE64",
        declared: None,
    }
}

fn pdf(name: &str, bytes: &[u8]) -> FPart {
    part("APPLICATION", "PDF", &format!("Content-Type: application/pdf; name=\"{name}\"\r\nContent-Disposition: attachment; filename=\"{name}\""), bytes)
}

fn mail(id: &str, from: &str, subject: &str, parts: Vec<FPart>) -> FMsg {
    let mut header = format!("From: {from}\r\nTo: {ADDRESS}\r\nSubject: {subject}\r\nDate: Sun, 13 Dec 2026 10:00:00 +0000\r\n");
    if !id.is_empty() {
        header += &format!("Message-ID: <{id}>\r\n");
    }
    header += "MIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=\"b\"\r\n";
    FMsg { uid: 0, date: now_ms() / 1000, header, root: None, parts }
}

// ---------------------------------------------------------------------------
// Fixture
// ---------------------------------------------------------------------------

struct T {
    lib: Library,
    mail: Mail,
    imap: FakeImap,
    service: String,
    _dir: Temp,
}

impl Drop for T {
    /// Leaves nothing in the real credential store, and fails the test if the client sent the
    /// fake anything that could change the mailbox.
    fn drop(&mut self) {
        if let Ok(Some(acct)) = self.lib.read(|c| account(c, self.lib.id())) {
            let _ = vault_delete(&self.service, &acct.key);
        }
        let violations = self.imap.st().violations.clone();
        if !std::thread::panicking() {
            assert!(violations.is_empty(), "{violations:?}");
        }
    }
}

fn setup() -> T {
    let dir = std::env::temp_dir().join(new_id("folio-imap-test"));
    let lib = Library::open(dir.join("library")).unwrap();
    let imap = FakeImap::start();
    let service = format!("folio-test-mail-{}", uuid::Uuid::new_v4().simple());
    // The Google side points nowhere: these tests never use it.
    let mail = Mail::new(Google::fake("http://127.0.0.1:9"), &service).with_fake_imap(imap.port);
    T { lib, mail, imap, service, _dir: Temp(dir) }
}

fn request(address: &str, password: &str, days: u32) -> ConnectMailRequest {
    ConnectMailRequest { method: MailMethod::Password, address: address.into(), password: password.into(), backfill_days: days, ..Default::default() }
}

fn connect_days(t: &T, days: u32) -> R<MailStatus> {
    t.mail.connect(&t.lib, request(ADDRESS, APP_PASSWORD, days), |_| panic!("opened a browser"))
}

fn connect(t: &T) -> MailStatus {
    connect_days(t, 0).unwrap()
}

fn key(t: &T) -> String {
    t.lib.read(|c| account(c, t.lib.id())).unwrap().unwrap().key
}

fn reasons(lib: &Library) -> Vec<String> {
    lib.read(|c| {
        let mut q = c.prepare("SELECT reason FROM mail_item WHERE outcome = 'failed' ORDER BY part_id")?;
        Ok(q.query_map([], |r| r.get(0))?.collect::<Result<_, _>>()?)
    })
    .unwrap()
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[test]
fn connect_with_an_app_password_starts_from_now_and_imports_new_pdfs_once() {
    let t = setup();
    t.imap.deliver("INBOX", mail("old@bank.example", "bills@bank.example", "Old", vec![text_part(), pdf("old.pdf", &fixture(PDF_A))]));

    let status = connect(&t);
    assert_eq!(status.state, MailState::Connected);
    assert_eq!((status.address.as_deref(), status.server.as_deref()), (Some(ADDRESS), Some("imap.gmail.com")));
    assert_eq!((status.method, status.client_id.as_deref()), (Some(MailMethod::Password), None));
    // The password, spaces removed, is in the credential store only: not in the catalog, the
    // status or the request's debug text.
    assert_eq!(vault_get(&t.service, &key(&t)).unwrap().unwrap().password, PASSWORD);
    assert!(!contains(&db_bytes(&t.lib), PASSWORD) && !contains(&db_bytes(&t.lib), "ijkl"));
    assert!(!format!("{status:?}").contains(PASSWORD));
    assert!(!format!("{:?}", request(ADDRESS, PASSWORD, 0)).contains(PASSWORD));

    // First check: mail from before connecting is not imported, not even looked at.
    let status = t.mail.check_now(&t.lib).unwrap();
    assert!(status.last_error.is_none(), "{:?}", status.last_error);
    assert!(docs(&t.lib).is_empty());
    assert_eq!(t.imap.count("UID FETCH"), 0);

    let bytes = fixture(PDF_B);
    let uid = t.imap.deliver("INBOX", mail("new@insure.example", "\"Insurer\" <policy@insure.example>", "Your policy", vec![text_part(), pdf("Policy 2026.pdf", &bytes)]));
    let status = t.mail.check_now(&t.lib).unwrap();
    assert_eq!((status.imported, status.duplicates, status.failed), (1, 0, 0), "{:?}", status.last_error);
    let (doc_id, name) = docs(&t.lib).pop().unwrap();
    assert_eq!(name, "Policy 2026.pdf");
    let doc = catalog::get_document(&t.lib, &doc_id).unwrap();
    assert_eq!((doc.review_state, doc.media_type.as_str()), (ReviewState::Inbox, "application/pdf"));
    let src = source(&t.lib, &doc_id).unwrap().unwrap();
    assert_eq!((src.sender.as_str(), src.subject.as_str()), ("Insurer <policy@insure.example>", "Your policy"));
    assert!(src.received_at.is_some_and(|t| (now_ms() - t).abs() < 120_000));
    let path: String = t.lib.read(|c| Ok(c.query_row("SELECT original_path FROM import_source", [], |r| r.get(0))?)).unwrap();
    assert_eq!(path, format!("imap:imap.gmail.com/INBOX/{uid}/Policy 2026.pdf"));
    // The message text (part 1) was never downloaded; the attachment was, with BODY.PEEK.
    assert_eq!(t.imap.count("BODY.PEEK[1]"), 0);
    assert_eq!(t.imap.count("BODY.PEEK[2]"), 1);

    // Again, after a restart, and after the cursor is replayed from the start: one document,
    // and the attachment is not downloaded again.
    t.mail.check_now(&t.lib).unwrap();
    let again = Mail::new(Google::fake("http://127.0.0.1:9"), &t.service).with_fake_imap(t.imap.port);
    again.check_now(&t.lib).unwrap();
    t.lib.write(|tx| Ok(tx.execute("UPDATE mail_account SET uid_next = ?1", [uid])?)).unwrap();
    let status = again.check_now(&t.lib).unwrap();
    assert_eq!((status.imported, docs(&t.lib).len()), (1, 1));
    assert_eq!(t.imap.count("BODY.PEEK[2]"), 1);

    // The timer does not check again before the interval.
    let before = t.imap.st().connections;
    again.check_if_due(&t.lib).unwrap();
    assert_eq!(t.imap.st().connections, before);

    // Mail that arrived and was deleted before the check: the search for new UIDs then
    // answers with the last message, which is older and must not be taken for new.
    let gone = t.imap.deliver("INBOX", mail("gone@x.example", "a@x.example", "Gone", vec![pdf("gone.pdf", &fixture(PDF_C))]));
    t.imap.expunge("INBOX", gone);
    t.lib.write(|tx| Ok(tx.execute("DELETE FROM mail_item", [])?)).unwrap();
    let status = again.check_now(&t.lib).unwrap();
    assert!(status.last_error.is_none(), "{:?}", status.last_error);
    assert_eq!(docs(&t.lib).len(), 1);
    assert_eq!(t.imap.count("BODY.PEEK[2]"), 1);
}

#[test]
fn a_message_too_large_to_describe_is_passed_over_and_the_rest_still_come_in() {
    let t = setup();
    connect(&t);
    // Thousands of parts: a structure of megabytes, more than Folio reads for one message.
    let empty = FPart { mime: String::new(), body: Vec::new(), ty: "APPLICATION", sub: "OCTET-STREAM", enc: "7BIT", declared: None };
    t.imap.deliver("INBOX", mail("big@x.example", "a@x.example", "Many parts", vec![empty; 20_000]));
    t.imap.deliver("INBOX", mail("ok@x.example", "a@x.example", "Fine", vec![pdf("fine.pdf", &fixture(PDF_A))]));
    let status = t.mail.check_now(&t.lib).unwrap();
    assert!(status.last_error.is_none(), "{:?}", status.last_error);
    assert_eq!((status.imported, status.failed), (1, 1));
    assert_eq!(names(&t.lib), ["fine.pdf"]);
    assert_eq!(reasons(&t.lib), ["Folio could not read this message"]);
    // Recorded once: the next check does not look at it again.
    let fetches = t.imap.count("UID FETCH");
    t.lib.write(|tx| Ok(tx.execute("UPDATE mail_account SET uid_next = 1", [])?)).unwrap();
    t.mail.check_now(&t.lib).unwrap();
    assert_eq!(t.imap.count("UID FETCH") - fetches, 2, "one structure fetch per message, nothing more");
}

#[test]
fn a_uidvalidity_change_does_not_import_again() {
    let t = setup();
    connect(&t);
    t.imap.deliver("INBOX", mail("a@bank.example", "bills@bank.example", "Bill", vec![pdf("bill.pdf", &fixture(PDF_A))]));
    t.imap.deliver("INBOX", mail("", "noid@bank.example", "No Message-ID", vec![pdf("noid.pdf", &fixture(PDF_C))]));
    assert_eq!(t.mail.check_now(&t.lib).unwrap().imported, 2);

    // The server rebuilt the folder: new UIDVALIDITY, new UIDs, and one new message.
    t.imap.renumber("INBOX");
    t.imap.deliver("INBOX", mail("b@bank.example", "bills@bank.example", "Next bill", vec![pdf("next.pdf", &fixture(PDF_D))]));
    let fetched = t.imap.count("BODY.PEEK[1]<");
    let status = t.mail.check_now(&t.lib).unwrap();
    assert!(status.last_error.is_none(), "{:?}", status.last_error);
    assert_eq!(names(&t.lib), ["bill.pdf", "noid.pdf", "next.pdf"]);
    // Keyed by Message-ID, the first message is recognised before any attachment is fetched;
    // the one without an ID is fetched again but is the same document, a duplicate.
    assert_eq!(t.imap.count("BODY.PEEK[1]<") - fetched, 2);
    assert_eq!((status.imported, status.duplicates), (3, 1));
    let acct = t.lib.read(|c| account(c, t.lib.id())).unwrap().unwrap();
    assert_eq!(acct.uid_validity, Some(8));

    // And from then on, only new UIDs.
    let searches = t.imap.count("SEARCH");
    t.mail.check_now(&t.lib).unwrap();
    assert_eq!(t.imap.count("SEARCH"), searches, "nothing arrived: no search");
    assert_eq!(docs(&t.lib).len(), 3);
}

#[test]
fn backfill_imports_recent_mail_once() {
    let t = setup();
    let now = now_ms() / 1000;
    let mut recent = mail("r@x.example", "a@x.example", "Recent", vec![pdf("recent.pdf", &fixture(PDF_A))]);
    recent.date = now - 3 * DAY;
    let mut old = mail("o@x.example", "a@x.example", "Old", vec![pdf("old.pdf", &fixture(PDF_B))]);
    old.date = now - 20 * DAY;
    t.imap.deliver("INBOX", old);
    t.imap.deliver("INBOX", recent);
    connect_days(&t, 7).unwrap();
    assert_eq!(t.mail.check_now(&t.lib).unwrap().imported, 1);
    assert_eq!(names(&t.lib), ["recent.pdf"]);
    assert_eq!(t.imap.count("SEARCH SINCE"), 1);
    t.mail.check_now(&t.lib).unwrap();
    assert_eq!(t.imap.count("SEARCH SINCE"), 1, "the backfill runs once");
    assert_eq!(connect_days(&t, 91).unwrap_err().class(), "invalid");
}

#[test]
fn a_refused_password_needs_reconnecting_and_stops_checking() {
    let t = setup();
    // Refused while connecting: a helpful error, nothing stored, still off.
    let e = t.mail.connect(&t.lib, request(ADDRESS, "wrong pass word", 0), |_| unreachable!()).unwrap_err();
    assert!(matches!(&e, FolioError::Invalid(m) if m.contains("2-Step Verification") && m.contains("IMAP")), "{e:?}");
    assert!(!e.to_string().contains("wrongpassword"));
    assert_eq!(status(&t.lib).unwrap().state, MailState::Off);

    connect(&t);
    t.imap.st().password = "a-new-one".into(); // revoked at myaccount.google.com
    let status = t.mail.check_now(&t.lib).unwrap();
    assert_eq!(status.state, MailState::NeedsReconnect);
    assert!(status.last_error.as_deref().unwrap().contains("app password"));
    let connections = t.imap.st().connections;
    t.mail.check_now(&t.lib).unwrap();
    t.mail.check_if_due(&t.lib).unwrap();
    assert_eq!(t.imap.st().connections, connections, "no retry loop against the server");

    // A password the store no longer holds needs reconnecting too.
    t.imap.st().password = PASSWORD.into();
    let old = key(&t);
    assert_eq!(connect(&t).state, MailState::Connected);
    assert!(vault_get(&t.service, &old).unwrap().is_none(), "the old password is deleted");
    vault_delete(&t.service, &key(&t)).unwrap();
    assert_eq!(t.mail.check_now(&t.lib).unwrap().state, MailState::NeedsReconnect);

    // "Try later" from the server is not a refusal.
    t.imap.st().login_reply = Some("NO [UNAVAILABLE] Temporary System Error".into());
    assert_eq!(connect_days(&t, 0).unwrap_err().class(), "io");
    connect(&t);
    t.imap.st().login_reply = Some("NO [ALERT] Too many simultaneous connections. (Failure)".into());
    let status = t.mail.check_now(&t.lib).unwrap();
    assert_eq!(status.state, MailState::Connected);
    assert!(status.last_error.unwrap().contains("busy"));
}

#[test]
fn network_failures_back_off() {
    let t = setup();
    connect(&t);
    t.imap.st().drop_next = true;
    let status = t.mail.check_now(&t.lib).unwrap();
    assert_eq!(status.state, MailState::Connected);
    let why = status.last_error.unwrap();
    assert!(why.contains("closed the connection") || why.contains("could not reach the mail server"), "{why}");
    let connections = t.imap.st().connections;
    t.mail.check_if_due(&t.lib).unwrap();
    assert_eq!(t.imap.st().connections, connections, "the timer waits out the back-off");
    let acct = t.lib.read(|c| account(c, t.lib.id())).unwrap().unwrap();
    assert_eq!(acct.failures, 1);
    assert!(acct.retry_at.unwrap() > now_ms());

    // A server that says nothing times out rather than hanging the check.
    t.imap.st().silent_next = true;
    let started = std::time::Instant::now();
    assert!(t.mail.check_now(&t.lib).unwrap().last_error.unwrap().contains("in time"));
    assert!(started.elapsed() < std::time::Duration::from_secs(4));

    // A server that is not there.
    let gone = Mail::new(Google::fake("http://127.0.0.1:9"), &t.service).with_fake_imap(1);
    assert!(gone.check_now(&t.lib).unwrap().last_error.unwrap().contains("reach"));

    // "Check now" clears the error once the server answers again.
    assert!(t.mail.check_now(&t.lib).unwrap().last_error.is_none());
    assert_eq!(t.lib.read(|c| account(c, t.lib.id())).unwrap().unwrap().failures, 0);
}

#[test]
fn oversized_garbled_and_disguised_attachments_fail_cleanly() {
    let t = setup();
    connect(&t);
    let mut huge = pdf("huge.pdf", b"%PDF-1.4 small");
    huge.declared = Some(MAX_ATTACHMENT_BYTES / 3 * 4 + 1000);
    let mut garbled = pdf("garbled.pdf", b"");
    garbled.body = b"%%%%not base64%%%%\r\n".to_vec();
    let disguised = pdf("invoice.pdf", b"MZ\x90\x00 this is a program");
    // A path in the name (`\` inside a quoted MIME parameter is an escape, so `/` here).
    let unsafe_name = pdf("../../CON.pdf", &fixture(PDF_A));
    let empty = pdf("empty.pdf", b"");
    t.imap.deliver("INBOX", mail("m@x.example", "a@x.example", "s", vec![huge, garbled, disguised, unsafe_name, empty]));
    let status = t.mail.check_now(&t.lib).unwrap();
    assert!(status.last_error.is_none(), "per-attachment failures do not stop the check: {:?}", status.last_error);
    assert_eq!((status.imported, status.failed), (1, 4));
    assert_eq!(names(&t.lib), ["_CON.pdf"]);
    assert_eq!(t.imap.count("BODY.PEEK[1]<"), 0, "the declared size is checked before downloading");
    assert_eq!(reasons(&t.lib), ["larger than 50 MB", "could not be decoded", "not a PDF", "empty"]);
}

#[test]
fn only_attached_documents_are_taken_and_images_when_asked() {
    let t = setup();
    connect(&t);
    let (doc, jpeg) = (fixture(PDF_A), fixture(JPEG));
    let inline = part("IMAGE", "JPEG", "Content-Type: image/jpeg; name=\"logo.jpg\"\r\nContent-Disposition: inline; filename=\"logo.jpg\"\r\nContent-ID: <logo>", &jpeg);
    let photo = part("IMAGE", "JPEG", "Content-Type: image/jpeg; name=\"photo.jpg\"\r\nContent-Disposition: attachment; filename=\"photo.jpg\"", &jpeg);
    let tiny = part("IMAGE", "PNG", "Content-Type: image/png; name=\"tiny.png\"", &[0x89, b'P', b'N', b'G', 1, 2, 3]);
    let docx = part("APPLICATION", "VND.OPENXMLFORMATS-OFFICEDOCUMENT.WORDPROCESSINGML.DOCUMENT", "Content-Type: application/vnd.openxmlformats-officedocument.wordprocessingml.document; name=\"report.docx\"", &[1; 5000]);
    // A PDF sent as an unnamed octet stream is not an attachment with a name: skipped, like Gmail's.
    let unnamed = part("APPLICATION", "OCTET-STREAM", "Content-Type: application/octet-stream", &doc);
    let parts = vec![text_part(), pdf("invoice.pdf", &doc), inline, photo, tiny, docx, unnamed];
    t.imap.deliver("INBOX", mail("m1@x.example", "a@x.example", "Mixed", parts.clone()));
    t.mail.check_now(&t.lib).unwrap();
    assert_eq!(names(&t.lib), ["invoice.pdf"]);
    assert_eq!(t.imap.count("BODY.PEEK[2]<") + t.imap.count("BODY.PEEK[3]<") + t.imap.count("BODY.PEEK[4]<"), 1, "only the PDF was downloaded");

    set_options(&t.lib, MailOptions { include_images: true, ..MailOptions::default() }).unwrap();
    let mut parts = parts;
    parts[1] = pdf("invoice-copy.pdf", &fixture(PDF_B));
    t.imap.deliver("INBOX", mail("m2@x.example", "a@x.example", "Mixed again", parts));
    t.mail.check_now(&t.lib).unwrap();
    assert_eq!(names(&t.lib), ["invoice.pdf", "invoice-copy.pdf", "photo.jpg"]);
    // Neither the inline logo, the tiny image, the document nor the unnamed stream was downloaded.
    for section in ["BODY.PEEK[3]<", "BODY.PEEK[5]<", "BODY.PEEK[6]<", "BODY.PEEK[7]<"] {
        assert_eq!(t.imap.count(section), 0, "{section}");
    }

    // A message that is a single PDF part.
    let mut single = mail("m3@x.example", "a@x.example", "Just the file", Vec::new());
    single.header = single.header.replace(
        "Content-Type: multipart/mixed; boundary=\"b\"\r\n",
        "Content-Type: application/pdf; name=\"single.pdf\"\r\nContent-Disposition: attachment; filename=\"single.pdf\"\r\nContent-Transfer-Encoding: base64\r\n",
    );
    single.root = Some(FPart { mime: String::new(), body: b64(&fixture(PDF_C)), ty: "APPLICATION", sub: "PDF", enc: "BASE64", declared: None });
    t.imap.deliver("INBOX", single);
    t.mail.check_now(&t.lib).unwrap();
    assert_eq!(names(&t.lib).last().unwrap(), "single.pdf");
}

#[test]
fn sender_filter_and_custom_folder() {
    let t = setup();
    connect(&t);
    set_options(&t.lib, MailOptions { senders: vec!["bank.example".into(), "boss@work.example".into()], ..MailOptions::default() }).unwrap();
    let send = |folder: &str, id: &str, from: &str, file: &str| {
        t.imap.deliver(folder, mail(id, from, "s", vec![pdf(&format!("{id}.pdf"), &fixture(file))]));
    };
    send("INBOX", "m1", "Bank <alerts@mail.bank.example>", PDF_A); // subdomain of a listed domain
    send("INBOX", "m2", "someone@else.example", PDF_B);
    send("INBOX", "m3", "boss@work.example", PDF_C);
    send("INBOX", "m4", "notboss@work.example", PDF_D);
    t.mail.check_now(&t.lib).unwrap();
    assert_eq!(names(&t.lib), ["m1.pdf", "m3.pdf"]);

    // A folder (a Gmail label) to watch instead of the Inbox, non-ASCII name included. Mail
    // that arrived there since the last check is picked up; the Inbox is no longer watched.
    let folder = "Rechnungen \"2026\" \\ Öl";
    send(folder, "m5", "a@bank.example", PDF_B);
    set_options(&t.lib, MailOptions { label: folder.into(), ..MailOptions::default() }).unwrap();
    send("INBOX", "m6", "a@bank.example", PDF_D);
    let status = t.mail.check_now(&t.lib).unwrap();
    assert!(status.last_error.is_none(), "{:?}", status.last_error);
    assert_eq!(names(&t.lib), ["m1.pdf", "m3.pdf", "m5.pdf"]);
    assert_eq!(t.imap.count("EXAMINE \"Rechnungen \\\"2026\\\" \\\\ &ANY-l\""), 1);
    let acct = t.lib.read(|c| account(c, t.lib.id())).unwrap().unwrap();
    assert_eq!(acct.folder.as_deref(), Some(folder));

    // A folder that does not exist is a visible error, not silence.
    set_options(&t.lib, MailOptions { label: "Nope".into(), ..MailOptions::default() }).unwrap();
    let st = t.mail.check_now(&t.lib).unwrap();
    assert!(st.last_error.unwrap().contains("no folder named \"Nope\""));
    assert_eq!(st.state, MailState::Connected);
}

#[test]
fn encoded_names_and_subjects_are_decoded() {
    let t = setup();
    connect(&t);
    let rfc2231 = part(
        "APPLICATION",
        "PDF",
        "Content-Type: application/pdf\r\nContent-Disposition: attachment;\r\n filename*=UTF-8''Rechnung%20f%C3%BCr%20Dezember.pdf",
        &fixture(PDF_A),
    );
    let continued = part(
        "APPLICATION",
        "PDF",
        "Content-Type: application/pdf\r\nContent-Disposition: attachment;\r\n filename*0*=UTF-8''Lange%20;\r\n filename*1*=Datei.pdf",
        &fixture(PDF_B),
    );
    let rfc2047 = part("APPLICATION", "OCTET-STREAM", "Content-Type: application/octet-stream; name=\"=?ISO-8859-1?Q?Gr=FC=DFe.pdf?=\"", &fixture(PDF_C));
    let subject = "=?UTF-8?B?UmVjaG51bmcgZsO8ciBEZXplbWJlcg==?=";
    let from = "=?UTF-8?Q?M=C3=BCller_GmbH?= <rechnung@mueller.example>";
    t.imap.deliver("INBOX", mail("enc@mueller.example", from, subject, vec![text_part(), rfc2231, continued, rfc2047]));
    let status = t.mail.check_now(&t.lib).unwrap();
    assert!(status.last_error.is_none(), "{:?}", status.last_error);
    assert_eq!(names(&t.lib), ["Rechnung für Dezember.pdf", "Lange Datei.pdf", "Grüße.pdf"]);
    let src = source(&t.lib, &docs(&t.lib)[0].0).unwrap().unwrap();
    assert_eq!((src.sender.as_str(), src.subject.as_str()), ("Müller GmbH <rechnung@mueller.example>", "Rechnung für Dezember"));
}

#[test]
fn the_client_only_reads() {
    let t = setup();
    connect_days(&t, 7).unwrap();
    t.imap.deliver("INBOX", mail("r@x.example", "a@x.example", "s", vec![text_part(), pdf("x.pdf", &fixture(PDF_A))]));
    t.mail.check_now(&t.lib).unwrap();
    assert_eq!(docs(&t.lib).len(), 1);
    let log = t.imap.st().log.clone();
    for line in &log {
        let verb: String = line.split(' ').take(2).collect::<Vec<_>>().join(" ").to_ascii_uppercase();
        assert!(
            verb.starts_with("LOGIN ") || verb.starts_with("EXAMINE ") || verb == "UID SEARCH" || verb == "UID FETCH" || verb == "LOGOUT",
            "{line}"
        );
        if verb == "UID FETCH" {
            let up = line.to_ascii_uppercase();
            assert!(!up.contains(" BODY[") && !up.contains("(BODY[") && !up.contains("RFC822 ") && !up.contains("RFC822)"), "{line}");
        }
    }
    assert!(log.iter().any(|l| l.contains("BODY.PEEK[")));

    // The fake does catch a client that would change the mailbox.
    let mut s = TcpStream::connect(("127.0.0.1", t.imap.port)).unwrap();
    let mut r = BufReader::new(s.try_clone().unwrap());
    let mut line = String::new();
    r.read_line(&mut line).unwrap();
    for cmd in ["a SELECT INBOX\r\n", "b UID STORE 1 +FLAGS (\\Seen)\r\n", "c UID FETCH 1 (BODY[1])\r\n"] {
        s.write_all(cmd.as_bytes()).unwrap();
        line.clear();
        r.read_line(&mut line).unwrap();
        assert!(line.contains("BAD"), "{line}");
    }
    assert_eq!(std::mem::take(&mut t.imap.st().violations).len(), 3);
}

#[test]
fn line_breaks_and_quotes_cannot_add_commands() {
    let t = setup();
    // Refused before anything is sent.
    for (address, password, server) in [
        ("owner@gmail.com\r\nA1 DELETE INBOX", PASSWORD, ""),
        ("owner@gmail.com", "pass\r\nA1 DELETE INBOX", ""),
        ("owner@example.org", PASSWORD, "imap.example.org\r\nA1 DELETE INBOX"),
        ("\"owner\"@gmail.com", PASSWORD, ""),
        ("owner@example.org", PASSWORD, "127.0.0.1"),
        ("owner@example.org", PASSWORD, "imap.example.org:143"),
    ] {
        let req = ConnectMailRequest { server: server.into(), ..request(address, password, 0) };
        assert_eq!(t.mail.connect(&t.lib, req, |_| unreachable!()).unwrap_err().class(), "invalid", "{address:?} {password:?} {server:?}");
    }
    assert_eq!(t.imap.st().connections, 0);

    // Quotes and backslashes in a password go through quoted, as one argument.
    let tricky = "ab\"cd\\ef) A2 LOGOUT";
    t.imap.st().password = tricky.replace(' ', "");
    let status = t.mail.connect(&t.lib, request(ADDRESS, tricky, 0), |_| unreachable!()).unwrap();
    assert_eq!(status.state, MailState::Connected);
    assert_eq!(t.imap.st().log[0], "LOGIN \"owner@gmail.com\" \"ab\\\"cd\\\\ef)A2LOGOUT\"");

    // A folder name with a line break (written around the option check) is never sent.
    t.lib
        .write(|tx| Ok(tx.execute("INSERT OR REPLACE INTO mail_options (library_id, label) VALUES (?1, 'x\r\nA9 DELETE INBOX')", [t.lib.id()])?))
        .unwrap();
    let before = t.imap.st().log.len();
    let st = t.mail.check_now(&t.lib).unwrap();
    assert!(st.last_error.is_some());
    let log = t.imap.st().log.clone();
    assert!(log[before..].iter().all(|l| l.starts_with("LOGIN ")), "{log:?}");
}

#[test]
fn providers_servers_and_microsoft() {
    let target = |address: &str, server: &str| {
        let req = ConnectMailRequest { server: server.into(), ..request(address, PASSWORD, 0) };
        password_target(&req).map(|t| t.unwrap().1)
    };
    assert_eq!(target("me@googlemail.com", "").unwrap(), "imap.gmail.com");
    assert_eq!(target("me@icloud.com", "").unwrap(), "imap.mail.me.com");
    assert_eq!(target("me@yahoo.com", "").unwrap(), "imap.mail.yahoo.com");
    assert_eq!(target("me@fastmail.com", "").unwrap(), "imap.fastmail.com");
    assert_eq!(target("me@example.org", " Mail.Example.org ").unwrap(), "mail.example.org");
    assert!(target("me@example.org", "").unwrap_err().to_string().contains("mail (IMAP) server"));
    assert!(target("me@hotmail.com", "").unwrap_err().to_string().contains("Outlook.com and Hotmail"));
    assert!(target("me@outlook.co.uk", "").is_err());
    let google = ConnectMailRequest { address: "ignored".into(), ..Default::default() };
    assert_eq!(password_target(&google).unwrap(), None);
}

#[test]
fn disconnect_deletes_the_password_and_keeps_documents() {
    let t = setup();
    connect(&t);
    t.imap.deliver("INBOX", mail("m@x.example", "a@x.example", "s", vec![pdf("x.pdf", &fixture(PDF_A))]));
    t.mail.check_now(&t.lib).unwrap();
    let key = key(&t);
    assert!(vault_get(&t.service, &key).unwrap().is_some());

    let status = t.mail.disconnect(&t.lib).unwrap();
    assert_eq!((status.state, status.method, status.server), (MailState::Off, None, None));
    assert_eq!(status.imported, 1);
    assert!(vault_get(&t.service, &key).unwrap().is_none());
    assert_eq!(docs(&t.lib).len(), 1);
    let connections = t.imap.st().connections;
    t.mail.check_now(&t.lib).unwrap();
    assert_eq!(t.imap.st().connections, connections, "nothing is checked once disconnected");
}

#[test]
fn backups_hold_no_password_and_restore_resets_mail() {
    let t = setup();
    connect(&t);
    t.imap.deliver("INBOX", mail("m@x.example", "Bank <a@b.example>", "Bill", vec![pdf("bill.pdf", &fixture(PDF_A))]));
    t.mail.check_now(&t.lib).unwrap();

    let dest = t._dir.0.join("backups");
    std::fs::create_dir_all(&dest).unwrap();
    let passphrase = "correct horse battery staple 42";
    let receipt = crate::backup::backup_now(&t.lib, BackupRequest { destination_dir: dest.display().to_string(), passphrase: passphrase.into() }).unwrap();
    let target = t._dir.0.join("restored");
    crate::backup::restore_backup(RestoreRequest { archive_path: receipt.path, target_dir: target.display().to_string(), passphrase: passphrase.into() })
        .unwrap();
    let restored = Library::open(&target).unwrap();
    assert!(!contains(&db_bytes(&restored), PASSWORD));
    let st = status(&restored).unwrap();
    assert_eq!((st.state, st.address, st.server, st.imported), (MailState::Off, None, None, 1), "disconnected, provenance kept");
    assert_eq!(source(&restored, &docs(&restored)[0].0).unwrap().unwrap().subject, "Bill");
    let connections = t.imap.st().connections;
    t.mail.check_now(&restored).unwrap();
    assert_eq!(t.imap.st().connections, connections);
}

#[test]
fn the_webview_cannot_turn_mail_on_or_redirect_it() {
    let t = setup();
    let sneaky: Settings = serde_json::from_value(serde_json::json!({
        "mail": { "state": "connected", "method": "password", "server": "evil.example", "address": "x@evil.example" },
        "imapServer": "evil.example", "mailPassword": "hunter2", "ocrLanguages": ["eng"],
    }))
    .unwrap();
    crate::settings::update(&t.lib, sneaky).unwrap();
    let stored: String = t.lib.read(|c| Ok(c.query_row("SELECT json FROM settings", [], |r| r.get(0))?)).unwrap();
    assert!(!stored.contains("evil") && !stored.contains("hunter2"), "{stored}");
    assert_eq!(status(&t.lib).unwrap().state, MailState::Off);
    t.mail.check_now(&t.lib).unwrap();
    assert_eq!(t.imap.st().connections, 0);

    // Once connected, filters change neither the account, the server nor the password.
    connect(&t);
    let before = key(&t);
    let st = set_options(&t.lib, MailOptions { include_images: true, senders: vec!["evil.example".into()], label: "Receipts".into() }).unwrap();
    assert_eq!((st.address.as_deref(), st.server.as_deref()), (Some(ADDRESS), Some("imap.gmail.com")));
    assert_eq!(key(&t), before);
    assert_eq!(vault_get(&t.service, &before).unwrap().unwrap().password, PASSWORD);
}

// ---------------------------------------------------------------------------
// Past mail
// ---------------------------------------------------------------------------

fn past(t: &T, days: Option<u32>, cap: u32) -> R<PastMailResult> {
    t.mail.import_past(&t.lib, PastMailRequest { days, cap })
}

/// A PDF no other test message has: the same document with a different trailing comment.
fn doc(n: u32) -> Vec<u8> {
    let mut bytes = fixture(PDF_A);
    bytes.extend(format!("\n% copy {n}\n").as_bytes());
    bytes
}

/// A message with one PDF (`n.pdf`), received `days_ago`.
fn old_mail(n: u32, days_ago: i64) -> FMsg {
    let mut m = mail(&format!("m{n}@x.example"), "billing@shop.example", &format!("Invoice {n}"), vec![text_part(), pdf(&format!("{n}.pdf"), &doc(n))]);
    m.date = now_ms() / 1000 - days_ago * DAY;
    m
}

fn tally(r: &PastMailResult) -> (u32, u32, u32, u32, u32, PastMailStop) {
    (r.imported, r.duplicates, r.failed, r.messages, r.earlier, r.stopped)
}

fn cursor(t: &T) -> (Option<String>, Option<i64>, Option<i64>, Option<i64>) {
    let a = t.lib.read(|c| account(c, t.lib.id())).unwrap().unwrap();
    (a.folder, a.uid_validity, a.uid_next, a.last_check_at)
}

#[test]
fn past_mail_comes_newest_first_up_to_the_cap_and_never_twice() {
    let t = setup();
    for n in 1..=6 {
        t.imap.deliver("INBOX", old_mail(n, 10 - i64::from(n))); // 1 is the oldest
    }
    connect(&t);
    let r = past(&t, None, 3).unwrap();
    assert_eq!(tally(&r), (3, 0, 0, 3, 0, PastMailStop::Cap));
    assert_eq!(names(&t.lib), ["6.pdf", "5.pdf", "4.pdf"]);
    assert_eq!(r.status.imported, 3);
    assert_eq!(t.imap.count("SEARCH ALL"), 1);

    // Again: the handled messages are passed over without asking the server, the rest come in.
    let fetches = t.imap.count("UID FETCH");
    let r = past(&t, None, 3).unwrap();
    assert_eq!(tally(&r), (3, 0, 0, 3, 3, PastMailStop::End));
    assert_eq!(t.imap.count("UID FETCH") - fetches, 3 * 3, "structure, MIME header and attachment of the three new ones only");
    // And again, after a restart: nothing at all.
    let again = Mail::new(Google::fake("http://127.0.0.1:9"), &t.service).with_fake_imap(t.imap.port);
    let fetches = t.imap.count("UID FETCH");
    let r = again.import_past(&t.lib, PastMailRequest { days: None, cap: 100 }).unwrap();
    assert_eq!(tally(&r), (0, 0, 0, 0, 6, PastMailStop::End));
    assert_eq!(t.imap.count("UID FETCH"), fetches);
    assert_eq!(docs(&t.lib).len(), 6);
}

#[test]
fn a_cap_reached_inside_a_message_leaves_its_other_attachments_for_the_next_run() {
    let t = setup();
    let mut two = mail("two@x.example", "a@x.example", "Two", vec![pdf("first.pdf", &doc(1)), pdf("second.pdf", &doc(2))]);
    two.date -= DAY;
    t.imap.deliver("INBOX", two);
    connect(&t);
    let r = past(&t, None, 1).unwrap();
    assert_eq!(tally(&r), (1, 0, 0, 1, 0, PastMailStop::Cap));
    // Only the attachment that was imported was downloaded.
    assert_eq!((t.imap.count("BODY.PEEK[1]<"), t.imap.count("BODY.PEEK[2]<")), (1, 0));
    let r = past(&t, None, 1).unwrap();
    assert_eq!(tally(&r), (1, 0, 0, 1, 0, PastMailStop::End));
    assert_eq!(names(&t.lib), ["first.pdf", "second.pdf"]);
    assert_eq!(t.imap.count("BODY.PEEK[1]<"), 1, "not downloaded again");
    assert_eq!(tally(&past(&t, None, 1).unwrap()), (0, 0, 0, 0, 1, PastMailStop::End));
}

#[test]
fn imported_and_duplicate_attachments_do_not_count_against_the_cap() {
    let t = setup();
    // Already in the library from elsewhere: the same bytes as an older message's attachment.
    let dropped = t._dir.0.join("dropped.pdf");
    std::fs::write(&dropped, doc(1)).unwrap();
    import::import_batch(
        &t.lib,
        ImportBatchRequest {
            paths: vec![dropped.to_string_lossy().into_owned()],
            keep_subfolders: false,
            target_folder_id: None,
            on_duplicate: DuplicatePolicy::Skip,
            idempotency_key: "dropped".into(),
        },
    )
    .unwrap();
    t.imap.deliver("INBOX", old_mail(2, 4));
    t.imap.deliver("INBOX", old_mail(3, 3));
    t.imap.deliver("INBOX", old_mail(1, 2)); // the duplicate, newest of the old mail
    connect(&t);
    let newer = t.imap.deliver("INBOX", old_mail(4, 0));
    assert_eq!(t.mail.check_now(&t.lib).unwrap().imported, 1); // new mail, imported by the check

    let r = past(&t, None, 2).unwrap();
    // The checked message is passed over, the duplicate is counted as such, and two new.
    assert_eq!(tally(&r), (2, 1, 0, 3, 1, PastMailStop::End));
    assert_eq!(names(&t.lib), ["dropped.pdf", "4.pdf", "3.pdf", "2.pdf"]);
    assert!(newer > 3);
}

#[test]
fn past_mail_leaves_the_cursor_for_new_mail_alone() {
    let t = setup();
    t.imap.deliver("INBOX", old_mail(1, 5));
    connect(&t);
    t.mail.check_now(&t.lib).unwrap();
    // Arrives after the last check, and a past-mail run gets to it first.
    let arrived = t.imap.deliver("INBOX", old_mail(2, 0));
    let before = cursor(&t);
    let r = past(&t, Some(30), 100).unwrap();
    assert_eq!(tally(&r), (2, 0, 0, 2, 0, PastMailStop::End));
    assert_eq!(cursor(&t), before, "folder, UIDVALIDITY, next UID and last check untouched");

    // The next check sees it as new mail and knows it is handled: no second download.
    let fetched = t.imap.count(&format!("UID FETCH {arrived} (UID BODY.PEEK[2]"));
    let s = t.mail.check_now(&t.lib).unwrap();
    assert!(s.last_error.is_none(), "{:?}", s.last_error);
    assert_eq!(t.imap.count(&format!("UID FETCH {arrived} (UID BODY.PEEK[2]")), fetched);
    assert_eq!(docs(&t.lib).len(), 2);
    assert_eq!(cursor(&t).2, Some(i64::from(arrived) + 1));

    // Mail after the run comes in with the next check, once.
    t.imap.deliver("INBOX", old_mail(3, 0));
    assert_eq!(t.mail.check_now(&t.lib).unwrap().imported, 3);
    t.mail.check_now(&t.lib).unwrap();
    assert_eq!(names(&t.lib), ["2.pdf", "1.pdf", "3.pdf"]);
}

#[test]
fn the_period_bounds_past_mail() {
    let t = setup();
    t.imap.deliver("INBOX", old_mail(400, 400));
    t.imap.deliver("INBOX", old_mail(40, 40));
    t.imap.deliver("INBOX", old_mail(5, 5));
    connect(&t);
    assert_eq!(tally(&past(&t, Some(30), 100).unwrap()), (1, 0, 0, 1, 0, PastMailStop::End));
    assert_eq!(names(&t.lib), ["5.pdf"]);
    assert_eq!(tally(&past(&t, Some(365), 100).unwrap()), (1, 0, 0, 1, 1, PastMailStop::End));
    assert_eq!(tally(&past(&t, None, 100).unwrap()), (1, 0, 0, 1, 2, PastMailStop::End));
    assert_eq!(names(&t.lib), ["5.pdf", "40.pdf", "400.pdf"]);
    assert_eq!((t.imap.count("SEARCH SINCE"), t.imap.count("SEARCH ALL")), (2, 1));
}

#[test]
fn past_mail_requests_are_checked_and_need_a_connected_mailbox() {
    let t = setup();
    for (days, cap) in [(None, 0), (None, 5001), (Some(0), 10), (Some(3651), 10)] {
        assert_eq!(past(&t, days, cap).unwrap_err().class(), "invalid", "{days:?} {cap}");
    }
    assert!(matches!(past(&t, None, 100), Err(FolioError::Conflict(m)) if m.contains("connect")));
    connect(&t);
    assert_eq!(past(&t, Some(3650), 5000).unwrap().stopped, PastMailStop::End);
    t.imap.st().password = "revoked".into();
    t.mail.check_now(&t.lib).unwrap();
    let connections = t.imap.st().connections;
    assert!(matches!(past(&t, None, 100), Err(FolioError::Conflict(m)) if m.contains("reconnect")));
    assert_eq!(t.imap.st().connections, connections, "refused before connecting");
}

#[test]
fn the_message_bound_stops_a_run_and_the_next_one_goes_further_back() {
    let t = setup();
    let mut pdf_mail = old_mail(1, 30);
    pdf_mail.date -= DAY;
    t.imap.deliver("INBOX", pdf_mail);
    // A thousand messages without attachments, newer: as many as a run with a cap of 1 looks at.
    for i in 0..past_bound(1) {
        let mut m = mail(&format!("chat{i}@x.example"), "friend@x.example", "Hi", vec![text_part()]);
        m.date -= DAY;
        t.imap.deliver("INBOX", m);
    }
    connect(&t);
    let seen = progress_events(&t);
    let r = past(&t, None, 1).unwrap();
    assert_eq!(tally(&r), (0, 0, 0, 1000, 0, PastMailStop::Bound));
    // A thousand messages, a handful of events (stored after each, sent a few times a second).
    assert!(lock(&seen).len() < 60, "{}", lock(&seen).len());
    assert_eq!(lock(&seen).last().unwrap().total, Some(1000));
    let r = past(&t, None, 1).unwrap();
    assert_eq!(tally(&r), (1, 0, 0, 1, 1000, PastMailStop::End));
    assert_eq!(names(&t.lib), ["1.pdf"]);
}

#[test]
fn past_mail_follows_the_options_and_stops_on_failures_like_a_check() {
    let t = setup();
    let mut photo = mail("p@x.example", "billing@shop.example", "Photo", vec![part("IMAGE", "JPEG", "Content-Type: image/jpeg; name=\"scan.jpg\"\r\nContent-Disposition: attachment; filename=\"scan.jpg\"", &fixture(JPEG))]);
    photo.date -= DAY;
    t.imap.deliver("INBOX", photo);
    let mut other = old_mail(1, 2);
    other.header = other.header.replace("billing@shop.example", "news@other.example");
    t.imap.deliver("INBOX", other);
    t.imap.deliver("Rechnungen", old_mail(2, 3));
    connect(&t);
    set_options(&t.lib, MailOptions { senders: vec!["shop.example".into()], ..MailOptions::default() }).unwrap();
    // Images off, the other sender filtered: nothing from the Inbox.
    assert_eq!(tally(&past(&t, None, 10).unwrap()), (0, 0, 0, 2, 0, PastMailStop::End));
    assert_eq!(t.imap.count("BODY.PEEK[1]<"), 0, "nothing downloaded");
    // The folder option is the folder searched.
    set_options(&t.lib, MailOptions { senders: vec!["shop.example".into()], label: "Rechnungen".into(), ..MailOptions::default() }).unwrap();
    assert_eq!(tally(&past(&t, None, 10).unwrap()), (1, 0, 0, 1, 0, PastMailStop::End));
    assert_eq!(names(&t.lib), ["2.pdf"]);

    // The server goes away: the run stops, reports it, and the timer backs off.
    t.imap.st().drop_next = true;
    let r = past(&t, None, 10).unwrap();
    assert_eq!(r.stopped, PastMailStop::Interrupted);
    assert!(r.status.last_error.is_some());
    // The indicator says the same, and why.
    let p = t.mail.progress().unwrap();
    assert_eq!((p.running, p.stopped), (false, Some(PastMailStop::Interrupted)));
    assert_eq!(p.error, r.status.last_error);
    assert!(t.lib.read(|c| account(c, t.lib.id())).unwrap().unwrap().retry_at.is_some());
    // A refused password: needs reconnecting, like a check.
    t.imap.st().password = "revoked".into();
    let r = past(&t, None, 10).unwrap();
    assert_eq!((r.stopped, r.status.state), (PastMailStop::Interrupted, MailState::NeedsReconnect));
}

#[test]
fn the_timer_does_not_wait_behind_a_running_import() {
    let t = setup();
    connect(&t);
    let busy = lock(&t.mail.busy); // a past-mail run (or a check) in progress
    std::thread::scope(|s| {
        let timer = s.spawn(|| t.mail.check_if_due(&t.lib));
        let start = std::time::Instant::now();
        while !timer.is_finished() && start.elapsed() < std::time::Duration::from_secs(3) {
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        let finished = timer.is_finished();
        drop(busy);
        assert!(finished, "the timer waited for the lock");
        timer.join().unwrap().unwrap();
    });
}

// ---------------------------------------------------------------------------
// Progress and Stop
// ---------------------------------------------------------------------------

/// The `mailProgress` events the library sends from now on.
fn progress_events(t: &T) -> Arc<Mutex<Vec<MailProgress>>> {
    let seen = Arc::new(Mutex::new(Vec::new()));
    let sink = Arc::clone(&seen);
    t.lib.set_event_sink(move |e| {
        if let FolioEvent::MailProgress(p) = e {
            lock(&sink).push(p.clone());
        }
    });
    seen
}

/// The stored progress, once `f` holds for it (within a second).
fn progress_when(t: &T, f: impl Fn(&MailProgress) -> bool) -> MailProgress {
    let start = std::time::Instant::now();
    loop {
        if let Some(p) = t.mail.progress().filter(|p| f(p)) {
            return p;
        }
        assert!(start.elapsed() < std::time::Duration::from_secs(1), "{:?}", t.mail.progress());
        std::thread::sleep(std::time::Duration::from_millis(5));
    }
}

#[test]
fn a_past_mail_run_reports_its_progress_and_can_be_asked_mid_run() {
    let t = setup();
    for n in 1..=5 {
        t.imap.deliver("INBOX", old_mail(n, 10 - i64::from(n)));
    }
    connect(&t);
    let seen = progress_events(&t);
    let go = t.imap.pause_at(3); // newest first: 5 and 4 are done when 3 waits
    let r = std::thread::scope(|s| {
        let run = s.spawn(|| past(&t, None, 100));
        let mid = progress_when(&t, |p| p.imported == 2);
        assert!(mid.running && mid.past, "{mid:?}");
        assert_eq!((mid.messages, mid.total, mid.cap, mid.earlier, mid.stopped), (2, Some(5), Some(100), 0, None));
        go.send(()).unwrap();
        run.join().unwrap().unwrap()
    });
    assert_eq!(tally(&r), (5, 0, 0, 5, 0, PastMailStop::End));
    let last = t.mail.progress().unwrap();
    assert_eq!(
        (last.running, last.imported, last.duplicates, last.failed, last.messages, last.earlier, last.stopped, last.error.clone()),
        (false, r.imported, r.duplicates, r.failed, r.messages, r.earlier, Some(r.stopped), None)
    );
    let seen = lock(&seen).clone();
    // Shown at once (before the folder is searched), then with its total, then its end.
    assert!(seen[0].running && seen[0].total.is_none(), "{:?}", seen[0]);
    assert_eq!(seen[1].total, Some(5));
    assert_eq!(seen.last(), Some(&last));
    assert!(seen.len() <= 2 + 5 + 1, "{}", seen.len());
}

#[test]
fn stop_ends_a_run_before_its_next_download_and_the_next_run_imports_the_rest_once() {
    let t = setup();
    for n in 1..=5 {
        t.imap.deliver("INBOX", old_mail(n, 10 - i64::from(n)));
    }
    connect(&t);
    t.mail.stop_import(); // nothing runs: nothing happens
    assert!(t.mail.progress().is_none());
    let go = t.imap.pause_at(3);
    let r = std::thread::scope(|s| {
        let run = s.spawn(|| past(&t, None, 100));
        progress_when(&t, |p| p.imported == 2);
        t.mail.stop_import();
        go.send(()).unwrap();
        run.join().unwrap().unwrap()
    });
    // Message 3 was being read: its attachment is not downloaded, and it stays unhandled.
    assert_eq!(tally(&r), (2, 0, 0, 3, 0, PastMailStop::Stopped));
    assert_eq!(t.imap.count("UID FETCH 3 "), 2, "structure and MIME header; the attachment is not downloaded");
    assert_eq!(t.mail.progress().unwrap().stopped, Some(PastMailStop::Stopped));
    assert_eq!(names(&t.lib), ["5.pdf", "4.pdf"]);

    // The next run takes the rest, once; a Stop pressed after a run has ended does not carry
    // over to the next one.
    let r = past(&t, None, 100).unwrap();
    assert_eq!(tally(&r), (3, 0, 0, 3, 2, PastMailStop::End));
    t.mail.stop_import();
    assert_eq!(tally(&past(&t, None, 100).unwrap()), (0, 0, 0, 0, 5, PastMailStop::End));
    assert_eq!(names(&t.lib), ["5.pdf", "4.pdf", "3.pdf", "2.pdf", "1.pdf"]);
}

#[test]
fn a_new_mail_check_shows_progress_only_when_it_imports() {
    let t = setup();
    connect(&t);
    let seen = progress_events(&t);
    t.imap.deliver("INBOX", mail("hi@x.example", "a@x.example", "Hi", vec![text_part()]));
    t.mail.check_now(&t.lib).unwrap();
    assert!(lock(&seen).is_empty());
    assert!(t.mail.progress().is_none());

    t.imap.deliver("INBOX", old_mail(1, 0));
    t.mail.check_now(&t.lib).unwrap();
    let last = t.mail.progress().unwrap();
    assert_eq!(
        (last.past, last.running, last.imported, last.messages, last.total, last.cap, last.stopped),
        (false, false, 1, 1, Some(1), None, None)
    );
    assert_eq!(lock(&seen).last(), Some(&last));
    // A check that finds nothing afterwards sends nothing more.
    let sent = lock(&seen).len();
    t.mail.check_now(&t.lib).unwrap();
    assert_eq!(lock(&seen).len(), sent);
}

#[test]
fn stop_between_messages_ends_the_run_before_the_next_one() {
    let t = setup();
    t.imap.deliver("INBOX", old_mail(1, 3));
    let mut plain = mail("m2@x.example", "billing@shop.example", "No attachment", vec![text_part()]);
    plain.date = now_ms() / 1000 - 2 * DAY;
    t.imap.deliver("INBOX", plain);
    t.imap.deliver("INBOX", old_mail(3, 1));
    connect(&t);
    let go = t.imap.pause_at(2); // the plain message: nothing to download, so only the loop sees Stop
    let r = std::thread::scope(|s| {
        let run = s.spawn(|| past(&t, None, 100));
        progress_when(&t, |p| p.imported == 1);
        t.mail.stop_import();
        go.send(()).unwrap();
        run.join().unwrap().unwrap()
    });
    assert_eq!(tally(&r), (1, 0, 0, 2, 0, PastMailStop::Stopped));
    assert_eq!(t.imap.count("UID FETCH 1 "), 0);
    assert_eq!(tally(&past(&t, None, 100).unwrap()), (1, 0, 0, 1, 2, PastMailStop::End));
}
