//! The Gmail intake against a local fake of Google (token endpoint, revoke, Gmail API), and
//! the credential store under a test-only service name that each test cleans up.

use std::collections::{HashMap, HashSet};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use base64::engine::general_purpose::{URL_SAFE, URL_SAFE_NO_PAD};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use super::*;
use crate::catalog;
use crate::contract::{BackupRequest, ReviewState, RestoreRequest, Settings};

const CLIENT_ID: &str = "123-test.apps.googleusercontent.com";
const CLIENT_SECRET: &str = "GOCSPX-test-secret";
const PDF_A: &str = "INV-2026-0031.pdf";
const PDF_B: &str = "Policy_2026_Family.pdf";
const PDF_C: &str = "SignalBank_2026_12.pdf";
const PDF_D: &str = "LX1805_BoardingPass.pdf";
const JPEG: &str = "IMG_4821.jpg";

fn fixture(name: &str) -> Vec<u8> {
    std::fs::read(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../fixtures").join(name)).unwrap()
}

// ---------------------------------------------------------------------------
// Fake Google
// ---------------------------------------------------------------------------

#[derive(Default)]
struct State {
    /// Authorization code -> (PKCE challenge, redirect URI) the consent page saw.
    codes: HashMap<String, (String, String)>,
    refresh: HashSet<String>,
    access: HashSet<String>,
    issued: u32,
    revoked: Vec<String>,
    history_id: u64,
    oldest_history: u64,
    added: Vec<(u64, String)>,
    messages: HashMap<String, Value>,
    attachments: HashMap<String, String>,
    labels: Vec<(String, String)>,
    /// (path fragment, status): the next matching request gets this status instead.
    fail_next: Vec<(String, u16)>,
    requests: Vec<String>,
}

struct Fake {
    base: String,
    state: Arc<Mutex<State>>,
}

impl Fake {
    fn start() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let state = Arc::new(Mutex::new(State { history_id: 100, oldest_history: 1, ..State::default() }));
        let shared = Arc::clone(&state);
        std::thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                serve(stream, &shared);
            }
        });
        Self { base, state }
    }

    fn st(&self) -> MutexGuard<'_, State> {
        lock(&self.state)
    }

    /// A new message arrives: it gets a history record past the current cursor.
    fn deliver(&self, msg: Value, files: &[(&str, Vec<u8>)]) {
        let mut st = self.st();
        st.history_id += 1;
        let (h, id) = (st.history_id, msg["id"].as_str().unwrap().to_owned());
        st.added.push((h, id.clone()));
        st.messages.insert(id, msg);
        for (att, bytes) in files {
            st.attachments.insert((*att).into(), URL_SAFE.encode(bytes));
        }
    }

    fn count(&self, fragment: &str) -> usize {
        self.st().requests.iter().filter(|r| r.contains(fragment)).count()
    }

    fn exact(&self, request: &str) -> usize {
        self.st().requests.iter().filter(|r| *r == request).count()
    }
}

fn serve(stream: TcpStream, state: &Mutex<State>) {
    let mut reader = BufReader::new(stream.try_clone().unwrap());
    let mut line = String::new();
    if reader.read_line(&mut line).is_err() || line.is_empty() {
        return;
    }
    let mut headers = HashMap::new();
    loop {
        let mut h = String::new();
        if reader.read_line(&mut h).is_err() || h.trim().is_empty() {
            break;
        }
        if let Some((k, v)) = h.split_once(':') {
            headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_owned());
        }
    }
    let len: usize = headers.get("content-length").and_then(|l| l.parse().ok()).unwrap_or(0);
    let mut body = vec![0; len];
    reader.read_exact(&mut body).unwrap();
    let mut words = line.split(' ');
    let (method, target) = (words.next().unwrap_or(""), words.next().unwrap_or(""));
    let (status, reply) = route(&mut lock(state), method, target, &headers, &String::from_utf8_lossy(&body));
    let mut stream = stream;
    let _ = write!(
        stream,
        "HTTP/1.1 {status} X\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{reply}",
        reply.len()
    );
}

fn pairs(s: &str) -> HashMap<String, String> {
    let decode = |s: &str| percent_encoding::percent_decode_str(&s.replace('+', " ")).decode_utf8_lossy().into_owned();
    s.split('&').filter_map(|p| p.split_once('=')).map(|(k, v)| (decode(k), decode(v))).collect()
}

fn route(st: &mut State, method: &str, target: &str, headers: &HashMap<String, String>, body: &str) -> (u16, String) {
    let (path, query) = target.split_once('?').unwrap_or((target, ""));
    let q = pairs(query);
    st.requests.push(format!("{method} {path}"));
    if let Some(i) = st.fail_next.iter().position(|(p, _)| path.contains(p.as_str())) {
        let (_, code) = st.fail_next.remove(i);
        return (code, "{}".into());
    }
    let issue = |st: &mut State, refresh: bool| {
        st.issued += 1;
        let access = format!("at-{}-{}", st.issued, uuid::Uuid::new_v4().simple());
        st.access.insert(access.clone());
        let mut answer = json!({ "access_token": access, "expires_in": 3599, "scope": SCOPE, "token_type": "Bearer" });
        if refresh {
            let token = format!("rt-{}-{}", st.issued, uuid::Uuid::new_v4().simple());
            st.refresh.insert(token.clone());
            answer["refresh_token"] = token.into();
        }
        (200, answer.to_string())
    };
    let refuse = |code: u16, error: &str| (code, json!({ "error": error }).to_string());
    match (method, path) {
        ("POST", "/token") => {
            let f = pairs(body);
            let get = |k: &str| f.get(k).map(String::as_str).unwrap_or("");
            if get("client_id") != CLIENT_ID || get("client_secret") != CLIENT_SECRET {
                return refuse(401, "invalid_client");
            }
            match get("grant_type") {
                "authorization_code" => {
                    let Some((challenge, redirect)) = st.codes.remove(get("code")) else { return refuse(400, "invalid_grant") };
                    let derived = URL_SAFE_NO_PAD.encode(Sha256::digest(get("code_verifier").as_bytes()));
                    if derived != challenge || redirect != get("redirect_uri") {
                        return refuse(400, "invalid_grant");
                    }
                    issue(st, true)
                }
                "refresh_token" if st.refresh.contains(get("refresh_token")) => issue(st, false),
                _ => refuse(400, "invalid_grant"),
            }
        }
        ("POST", "/revoke") => {
            let token = pairs(body).remove("token").unwrap_or_default();
            st.refresh.remove(&token);
            st.revoked.push(token);
            (200, "{}".into())
        }
        ("GET", p) if p.starts_with("/gmail/v1/users/me/") => {
            let bearer = headers.get("authorization").and_then(|a| a.strip_prefix("Bearer ")).unwrap_or("");
            if !st.access.contains(bearer) {
                return (401, "{}".into());
            }
            let parts: Vec<&str> = p["/gmail/v1/users/me/".len()..].split('/').collect();
            match parts.as_slice() {
                ["profile"] => (200, json!({ "emailAddress": "owner@example.com", "historyId": st.history_id.to_string() }).to_string()),
                ["history"] => {
                    let start: u64 = q["startHistoryId"].parse().unwrap();
                    if start < st.oldest_history {
                        return (404, "{}".into());
                    }
                    let history: Vec<Value> = st
                        .added
                        .iter()
                        .filter(|(h, _)| *h > start)
                        .map(|(h, id)| json!({ "id": h.to_string(), "messagesAdded": [{ "message": { "id": id } }] }))
                        .collect();
                    (200, json!({ "history": history, "historyId": st.history_id.to_string() }).to_string())
                }
                ["labels"] => {
                    let labels: Vec<Value> = st.labels.iter().map(|(id, name)| json!({ "id": id, "name": name })).collect();
                    (200, json!({ "labels": labels }).to_string())
                }
                ["messages"] => {
                    let mut ids: Vec<&(u64, String)> = st.added.iter().collect();
                    ids.reverse(); // newest first, like Gmail
                    let messages: Vec<Value> = ids.iter().map(|(_, id)| json!({ "id": id })).collect();
                    (200, json!({ "messages": messages }).to_string())
                }
                ["messages", id] => st.messages.get(*id).map_or((404, "{}".into()), |m| (200, m.to_string())),
                ["messages", _, "attachments", att] => st
                    .attachments
                    .get(*att)
                    .map_or((404, "{}".into()), |d| (200, json!({ "size": d.len() * 3 / 4, "data": d }).to_string())),
                _ => (404, "{}".into()),
            }
        }
        _ => (404, "{}".into()),
    }
}

fn message(id: &str, from: &str, subject: &str, labels: &[&str], parts: Vec<Value>) -> Value {
    json!({
        "id": id,
        "labelIds": labels,
        "internalDate": "1765615200000",
        "payload": {
            "partId": "", "mimeType": "multipart/mixed", "filename": "",
            "headers": [{ "name": "From", "value": from }, { "name": "Subject", "value": subject }],
            "body": { "size": 0 },
            "parts": parts,
        }
    })
}

fn body_part(id: &str) -> Value {
    json!({ "partId": id, "mimeType": "text/plain", "filename": "", "headers": [],
            "body": { "size": 12, "data": URL_SAFE.encode("hello there") } })
}

fn attachment(id: &str, filename: &str, mime: &str, att: &str, size: usize, headers: Value) -> Value {
    json!({ "partId": id, "mimeType": mime, "filename": filename, "headers": headers,
            "body": { "attachmentId": att, "size": size } })
}

fn pdf(id: &str, filename: &str, att: &str, bytes: &[u8]) -> Value {
    attachment(id, filename, "application/pdf", att, bytes.len(), json!([{ "name": "Content-Disposition", "value": "attachment" }]))
}

// ---------------------------------------------------------------------------
// Fixture
// ---------------------------------------------------------------------------

struct Temp(PathBuf);
impl Drop for Temp {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

struct T {
    lib: Library,
    mail: Mail,
    fake: Fake,
    service: String,
    _dir: Temp,
}

impl Drop for T {
    /// Leaves nothing in the real credential store.
    fn drop(&mut self) {
        if let Ok(Some(acct)) = self.lib.read(|c| account(c, self.lib.id())) {
            let _ = vault_delete(&self.service, &acct.key);
        }
    }
}

fn setup() -> T {
    let dir = std::env::temp_dir().join(new_id("folio-mail-test"));
    let lib = Library::open(dir.join("library")).unwrap();
    let fake = Fake::start();
    let service = format!("folio-test-mail-{}", uuid::Uuid::new_v4().simple());
    let mail = Mail::new(Google::fake(&fake.base), &service);
    T { lib, mail, fake, service, _dir: Temp(dir) }
}

#[derive(Clone, Copy, PartialEq)]
enum Browser {
    Honest,
    /// The answer carries another sign-in's state.
    WrongState,
    /// The code was issued for another PKCE challenge than the one Folio sent.
    WrongChallenge,
    /// The user clicked Cancel on Google's page.
    Declined,
}

/// Plays the user's browser: reads the consent URL, has the fake issue a code, then calls the
/// loopback redirect, after one idle connection like a browser's speculative one.
fn browser(fake: &Fake, url: &str, how: Browser) {
    assert!(url.starts_with(&format!("{}/auth?", fake.base)));
    let q = pairs(url.split_once('?').unwrap().1);
    assert_eq!(q["client_id"], CLIENT_ID);
    assert_eq!(q["scope"], SCOPE);
    assert_eq!(q["code_challenge_method"], "S256");
    assert_eq!(q["access_type"], "offline");
    let redirect = q["redirect_uri"].clone();
    assert!(redirect.starts_with("http://127.0.0.1:"), "{redirect}");
    let code = uuid::Uuid::new_v4().simple().to_string();
    let challenge = if how == Browser::WrongChallenge { "x".repeat(43) } else { q["code_challenge"].clone() };
    lock(&fake.state).codes.insert(code.clone(), (challenge, redirect.clone()));
    let state = if how == Browser::WrongState { "someone-else".into() } else { q["state"].clone() };
    let query = if how == Browser::Declined { format!("error=access_denied&state={state}") } else { format!("state={state}&code={code}&scope=x") };
    let addr = redirect.trim_start_matches("http://").to_owned();
    std::thread::spawn(move || {
        drop(TcpStream::connect(&addr).unwrap()); // speculative, sends nothing
        let mut s = TcpStream::connect(&addr).unwrap();
        write!(s, "GET /?{query} HTTP/1.1\r\nHost: {addr}\r\n\r\n").unwrap();
        let mut page = String::new();
        let _ = s.read_to_string(&mut page);
        assert!(page.starts_with("HTTP/1.1 200"), "{page}");
    });
}

fn connect_with(t: &T, days: u32, how: Browser) -> R<MailStatus> {
    let req = ConnectMailRequest { client_id: CLIENT_ID.into(), client_secret: CLIENT_SECRET.into(), backfill_days: days, ..Default::default() };
    t.mail.connect(&t.lib, req, |url| {
        browser(&t.fake, url, how);
        Ok(())
    })
}

fn connect(t: &T) -> MailStatus {
    connect_with(t, 0, Browser::Honest).unwrap()
}

fn docs(lib: &Library) -> Vec<(String, String)> {
    lib.read(|c| {
        let mut q = c.prepare("SELECT d.id, r.original_filename FROM document d JOIN revision r ON r.id = d.current_revision_id ORDER BY d.rowid")?;
        Ok(q.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<Result<_, _>>()?)
    })
    .unwrap()
}

fn names(lib: &Library) -> Vec<String> {
    docs(lib).into_iter().map(|d| d.1).collect()
}

fn db_bytes(lib: &Library) -> Vec<u8> {
    let mut all = Vec::new();
    for f in ["folio.db", "folio.db-wal"] {
        all.extend(std::fs::read(lib.root().join(f)).unwrap_or_default());
    }
    all
}

fn contains(hay: &[u8], needle: &str) -> bool {
    hay.windows(needle.len()).any(|w| w == needle.as_bytes())
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[test]
fn connect_starts_from_now_and_imports_new_pdfs_once() {
    let t = setup();
    let old = fixture(PDF_A);
    t.fake.deliver(message("m1", "Bank <bills@bank.example>", "Old statement", &["INBOX"], vec![pdf("1", "old.pdf", "a1", &old)]), &[("a1", old)]);

    let status = connect(&t);
    assert_eq!(status.state, MailState::Connected);
    assert_eq!(status.address.as_deref(), Some("owner@example.com"));
    assert_eq!(status.client_id.as_deref(), Some(CLIENT_ID));

    // The refresh token is in the credential store only: not in the catalog, not in the status.
    let refresh = t.fake.st().refresh.iter().next().unwrap().clone();
    let key = t.lib.read(|c| account(c, t.lib.id())).unwrap().unwrap().key;
    assert_eq!(vault_get(&t.service, &key).unwrap().unwrap().refresh_token, refresh);
    assert!(!contains(&db_bytes(&t.lib), &refresh) && !contains(&db_bytes(&t.lib), CLIENT_SECRET));
    assert!(!format!("{status:?}").contains(&refresh));

    // First check: mail from before connecting is not imported.
    t.mail.check_now(&t.lib).unwrap();
    assert!(docs(&t.lib).is_empty());
    assert_eq!(t.fake.count("/messages/m1"), 0);

    let new = fixture(PDF_B);
    t.fake.deliver(
        message("m2", "\"Insurer\" <policy@insure.example>", "Your policy\u{7}", &["INBOX", "UNREAD"], vec![body_part("0"), pdf("1", "Policy 2026.pdf", "a2", &new)]),
        &[("a2", new)],
    );
    let status = t.mail.check_now(&t.lib).unwrap();
    assert_eq!((status.imported, status.duplicates, status.failed), (1, 0, 0));
    assert!(status.last_check_at.is_some() && status.last_error.is_none());
    let (doc_id, name) = docs(&t.lib).pop().unwrap();
    assert_eq!(name, "Policy 2026.pdf");
    let doc = catalog::get_document(&t.lib, &doc_id).unwrap();
    assert_eq!(doc.review_state, ReviewState::Inbox);
    assert_eq!(doc.media_type, "application/pdf");
    let src = source(&t.lib, &doc_id).unwrap().unwrap();
    assert_eq!((src.sender.as_str(), src.subject.as_str()), ("\"Insurer\" <policy@insure.example>", "Your policy"));
    assert_eq!((src.message_id.as_str(), src.received_at), ("m2", Some(1_765_615_200_000)));
    let path: String = t.lib.read(|c| Ok(c.query_row("SELECT original_path FROM import_source", [], |r| r.get(0))?)).unwrap();
    assert_eq!(path, "gmail:m2/Policy 2026.pdf");
    assert!(!std::env::temp_dir().join("folio-mail").join(t.lib.id()).join("m2-1").exists(), "the temporary copy is removed");

    // Checking again, after a restart (no cached access token: a refresh), and after the
    // history is replayed from the start: still one document.
    t.mail.check_now(&t.lib).unwrap();
    let again = Mail::new(Google::fake(&t.fake.base), &t.service);
    let issued = t.fake.st().issued;
    t.lib.write(|tx| Ok(tx.execute("UPDATE mail_account SET history_id = '101'", [])?)).unwrap();
    let status = again.check_now(&t.lib).unwrap();
    assert_eq!(t.fake.st().issued, issued + 1, "a restart refreshes the access token");
    assert_eq!(status.imported, 1);
    assert_eq!(docs(&t.lib).len(), 1);
    assert_eq!(t.fake.exact("GET /gmail/v1/users/me/messages/m2"), 1, "a handled message is not fetched again");

    // An access token Google stopped accepting is refreshed once, transparently.
    t.fake.st().access.clear();
    let pdf_c = fixture(PDF_C);
    t.fake.deliver(message("m3", "a@b.example", "Statement", &["INBOX"], vec![pdf("2", "c.pdf", "a3", &pdf_c)]), &[("a3", pdf_c)]);
    assert_eq!(again.check_now(&t.lib).unwrap().imported, 2);

    // The same bytes in a new message: a duplicate, not a second document.
    let dup = fixture(PDF_B);
    t.fake.deliver(message("m4", "a@b.example", "Fwd", &["INBOX"], vec![pdf("1", "again.pdf", "a4", &dup)]), &[("a4", dup)]);
    let status = again.check_now(&t.lib).unwrap();
    assert_eq!((status.imported, status.duplicates), (2, 1));
    assert_eq!(docs(&t.lib).len(), 2);

    // The timer does not check again before the interval.
    let before = t.fake.count("/history");
    again.check_if_due(&t.lib).unwrap();
    assert_eq!(t.fake.count("/history"), before);
}

#[test]
fn consent_answers_that_do_not_match_are_refused() {
    let t = setup();
    let e = connect_with(&t, 0, Browser::WrongState).unwrap_err();
    assert!(matches!(&e, FolioError::Invalid(m) if m.contains("did not belong")), "{e:?}");
    let e = connect_with(&t, 0, Browser::WrongChallenge).unwrap_err();
    assert!(matches!(&e, FolioError::Invalid(m) if m.contains("no longer accepts")), "{e:?}");
    let e = connect_with(&t, 0, Browser::Declined).unwrap_err();
    assert_eq!(e.class(), "conflict");
    assert_eq!(status(&t.lib).unwrap().state, MailState::Off);
    assert!(t.fake.st().refresh.is_empty(), "no tokens were issued");

    // Bad client details never reach the browser.
    let bad = |id: &str, secret: &str, days: u32| {
        let req = ConnectMailRequest { client_id: id.into(), client_secret: secret.into(), backfill_days: days, ..Default::default() };
        t.mail.connect(&t.lib, req, |_| panic!("opened the browser")).unwrap_err().class()
    };
    assert_eq!(bad("evil.example.com", "", 0), "invalid");
    assert_eq!(bad("x y.apps.googleusercontent.com", "", 0), "invalid");
    assert_eq!(bad(CLIENT_ID, "secret with space", 0), "invalid");
    assert_eq!(bad(CLIENT_ID, CLIENT_SECRET, 91), "invalid");
}

#[test]
fn backfill_imports_recent_mail_once() {
    let t = setup();
    let a = fixture(PDF_A);
    t.fake.deliver(message("m1", "a@b.example", "Earlier", &["INBOX"], vec![pdf("1", "earlier.pdf", "a1", &a)]), &[("a1", a)]);
    connect_with(&t, 7, Browser::Honest).unwrap();
    let status = t.mail.check_now(&t.lib).unwrap();
    assert_eq!(status.imported, 1);
    assert_eq!(t.fake.exact("GET /gmail/v1/users/me/messages"), 1, "one list");
    t.mail.check_now(&t.lib).unwrap();
    assert_eq!(t.fake.exact("GET /gmail/v1/users/me/messages"), 1, "the backfill runs once");
}

#[test]
fn only_document_attachments_of_incoming_mail_are_taken() {
    let t = setup();
    connect(&t);
    let (doc, jpeg, small) = (fixture(PDF_A), fixture(JPEG), vec![0xFF, 0xD8, 0xFF, 0xE0, 1, 2, 3]);
    let inline = json!([{ "name": "Content-Disposition", "value": "inline; filename=logo.jpg" }, { "name": "Content-ID", "value": "<logo>" }]);
    let parts = vec![
        body_part("0"),
        pdf("1", "invoice.pdf", "pdf", &doc),
        attachment("2", "logo.jpg", "image/jpeg", "inline", jpeg.len(), inline),
        attachment("3", "photo.jpg", "image/jpeg", "photo", jpeg.len(), json!([])),
        attachment("4", "tiny.png", "image/png", "tiny", small.len(), json!([])),
        attachment("5", "report.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document", "docx", 5000, json!([])),
    ];
    let files = [("pdf", doc.clone()), ("inline", jpeg.clone()), ("photo", jpeg.clone()), ("tiny", small.clone()), ("docx", vec![1; 5000])];
    t.fake.deliver(message("m1", "a@b.example", "Mixed", &["INBOX"], parts.clone()), &files);
    // Sent by the user, drafts and spam are not incoming mail.
    let other = fixture(PDF_C);
    t.fake.deliver(message("m2", "owner@example.com", "Sent", &["SENT"], vec![pdf("1", "sent.pdf", "o1", &other)]), &[("o1", other.clone())]);
    t.fake.deliver(message("m3", "x@spam.example", "Spam", &["SPAM"], vec![pdf("1", "spam.pdf", "o2", &other)]), &[("o2", other.clone())]);
    t.fake.deliver(message("m4", "owner@example.com", "Draft", &["DRAFT"], vec![pdf("1", "draft.pdf", "o3", &other)]), &[("o3", other)]);

    t.mail.check_now(&t.lib).unwrap();
    assert_eq!(names(&t.lib), ["invoice.pdf"]);
    assert_eq!(t.fake.count("/attachments/"), 1, "only the PDF was downloaded");

    // With images on: the real photo, never the inline logo or the tiny image.
    let opts = MailOptions { include_images: true, ..MailOptions::default() };
    set_options(&t.lib, opts).unwrap();
    let mut parts = parts;
    parts[1] = pdf("1", "invoice-copy.pdf", "pdf2", &fixture(PDF_B));
    t.fake.deliver(message("m5", "a@b.example", "Mixed again", &["INBOX"], parts), &[("pdf2", fixture(PDF_B)), ("photo", jpeg)]);
    t.mail.check_now(&t.lib).unwrap();
    assert_eq!(names(&t.lib), ["invoice.pdf", "invoice-copy.pdf", "photo.jpg"]);
    assert_eq!(t.fake.count("/attachments/inline") + t.fake.count("/attachments/tiny") + t.fake.count("/attachments/docx"), 0);
}

#[test]
fn sender_and_label_filters_apply() {
    let t = setup();
    connect(&t);
    t.fake.st().labels = vec![("Label_7".into(), "Receipts".into()), ("INBOX".into(), "INBOX".into())];
    set_options(&t.lib, MailOptions { senders: vec![" @Bank.example ".into(), "boss@work.example".into()], ..MailOptions::default() }).unwrap();
    let st = status(&t.lib).unwrap();
    assert_eq!(st.options.senders, ["bank.example", "boss@work.example"]);

    let mut n = 0;
    let mut send = |from: &str, labels: &[&str], file: &str| {
        n += 1;
        let (id, att, bytes) = (format!("m{n}"), format!("a{n}"), fixture(file));
        t.fake.deliver(message(&id, from, "s", labels, vec![pdf("1", &format!("{id}.pdf"), &att, &bytes)]), &[(&att, bytes)]);
    };
    send("Bank <alerts@mail.bank.example>", &["INBOX"], PDF_A); // subdomain of a listed domain
    send("someone@else.example", &["INBOX"], PDF_B);
    send("boss@work.example", &["INBOX"], PDF_C);
    send("notboss@work.example", &["INBOX"], PDF_D);
    t.mail.check_now(&t.lib).unwrap();
    assert_eq!(names(&t.lib), ["m1.pdf", "m3.pdf"]);

    // A label filter, by name in any case.
    set_options(&t.lib, MailOptions { label: "receipts".into(), ..MailOptions::default() }).unwrap();
    send("x@y.example", &["INBOX"], JPEG);
    send("x@y.example", &["Label_7"], PDF_B);
    t.mail.check_now(&t.lib).unwrap();
    assert_eq!(names(&t.lib), ["m1.pdf", "m3.pdf", "m6.pdf"]);

    // A label that does not exist is a visible error, not silence.
    set_options(&t.lib, MailOptions { label: "Nope".into(), ..MailOptions::default() }).unwrap();
    let st = t.mail.check_now(&t.lib).unwrap();
    assert!(st.last_error.unwrap().contains("no Gmail label named"));
    assert_eq!(st.state, MailState::Connected);

    let many: Vec<String> = (0..51).map(|i| format!("s{i}.example")).collect();
    for bad in [vec!["a b@c.example".to_owned()], vec!["<x>@y.example".into()], vec!["nodot".into()], many] {
        assert_eq!(set_options(&t.lib, MailOptions { senders: bad, ..MailOptions::default() }).unwrap_err().class(), "invalid");
    }
    assert_eq!(set_options(&t.lib, MailOptions { label: "a\nb".into(), ..MailOptions::default() }).unwrap_err().class(), "invalid");
}

#[test]
fn expired_history_falls_back_to_listing_recent_mail() {
    let t = setup();
    connect(&t);
    let bytes = fixture(PDF_A);
    t.fake.deliver(message("m1", "a@b.example", "s", &["INBOX"], vec![pdf("1", "late.pdf", "a1", &bytes)]), &[("a1", bytes)]);
    // Gmail no longer has history from Folio's cursor.
    t.fake.st().oldest_history = 1000;
    t.fake.st().history_id = 1000;
    let status = t.mail.check_now(&t.lib).unwrap();
    assert_eq!(status.imported, 1, "{:?}", status.last_error);
    let cursor = t.lib.read(|c| account(c, t.lib.id())).unwrap().unwrap().history_id;
    assert_eq!(cursor, "1000", "the cursor moves to the mailbox's current position");
    t.mail.check_now(&t.lib).unwrap();
    assert_eq!(docs(&t.lib).len(), 1);
}

#[test]
fn a_revoked_connection_needs_reconnecting_and_stops_checking() {
    let t = setup();
    connect(&t);
    {
        let mut st = t.fake.st();
        st.refresh.clear(); // revoked at myaccount.google.com, or 7 days in testing mode
        st.access.clear();
    }
    let status = t.mail.check_now(&t.lib).unwrap();
    assert_eq!(status.state, MailState::NeedsReconnect);
    assert!(status.last_error.as_deref().unwrap().contains("no longer accepts"));
    let tokens = t.fake.count("/token");
    t.mail.check_now(&t.lib).unwrap();
    t.mail.check_if_due(&t.lib).unwrap();
    assert_eq!(t.fake.count("/token"), tokens, "no retry loop against Google");

    // Reconnecting replaces the stored token and resumes.
    let old_key = t.lib.read(|c| account(c, t.lib.id())).unwrap().unwrap().key;
    assert_eq!(connect(&t).state, MailState::Connected);
    assert!(vault_get(&t.service, &old_key).unwrap().is_none(), "the old token is deleted");
}

#[test]
fn busy_or_failing_gmail_backs_off() {
    let t = setup();
    connect(&t);
    t.fake.st().fail_next.push(("/history".into(), 503));
    let status = t.mail.check_now(&t.lib).unwrap();
    assert_eq!(status.state, MailState::Connected);
    assert!(status.last_error.unwrap().contains("503"));
    let before = t.fake.count("/history");
    t.mail.check_if_due(&t.lib).unwrap();
    assert_eq!(t.fake.count("/history"), before, "the timer waits out the back-off");
    // "Check now" tries at once and clears the error.
    t.fake.st().fail_next.push(("/history".into(), 429));
    assert!(t.mail.check_now(&t.lib).unwrap().last_error.unwrap().contains("429"));
    assert!(t.mail.check_now(&t.lib).unwrap().last_error.is_none());

    // An attachment that fails for a while is retried, not lost.
    let bytes = fixture(PDF_A);
    t.fake.deliver(message("m1", "a@b.example", "s", &["INBOX"], vec![pdf("1", "x.pdf", "a1", &bytes)]), &[("a1", bytes)]);
    t.fake.st().fail_next.push(("/attachments/".into(), 500));
    assert_eq!(t.mail.check_now(&t.lib).unwrap().imported, 0);
    assert_eq!(t.mail.check_now(&t.lib).unwrap().imported, 1);
}

#[test]
fn oversized_garbled_and_disguised_attachments_fail_cleanly() {
    let t = setup();
    connect(&t);
    let huge = attachment("1", "huge.pdf", "application/pdf", "huge", (MAX_ATTACHMENT_BYTES + 1) as usize, json!([]));
    let garbled = attachment("2", "garbled.pdf", "application/pdf", "garbled", 100, json!([]));
    let disguised = attachment("3", "invoice.pdf", "application/pdf", "exe", 100, json!([]));
    let unsafe_name = pdf("4", "..\\..\\CON.pdf", "ok", &fixture(PDF_A));
    let inline_data = json!({ "partId": "5", "mimeType": "application/pdf", "filename": "inline.pdf", "headers": [],
                              "body": { "size": 9, "data": "not base64 at all!" } });
    t.fake.deliver(message("m1", "a@b.example", "s", &["INBOX"], vec![huge, garbled, disguised, unsafe_name, inline_data]), &[
        ("garbled", Vec::new()),
        ("exe", b"MZ\x90\x00 this is a program".to_vec()),
        ("ok", fixture(PDF_A)),
    ]);
    t.fake.st().attachments.insert("garbled".into(), "%%%%".into());
    let status = t.mail.check_now(&t.lib).unwrap();
    assert_eq!((status.imported, status.failed), (1, 4), "{:?}", status.last_error);
    assert!(status.last_error.is_none(), "per-attachment failures do not stop the check");
    assert_eq!(names(&t.lib), ["_CON.pdf"]);
    assert_eq!(t.fake.count("/attachments/huge"), 0, "the declared size is checked before downloading");
    let reasons: Vec<String> = t
        .lib
        .read(|c| {
            let mut q = c.prepare("SELECT reason FROM mail_item WHERE outcome = 'failed' ORDER BY part_id")?;
            Ok(q.query_map([], |r| r.get(0))?.collect::<Result<_, _>>()?)
        })
        .unwrap();
    assert_eq!(reasons, ["larger than 50 MB", "could not be decoded", "not a PDF", "could not be decoded"]);

    // A body over the read limit is an error, never a panic or a partial read.
    let access = t.fake.st().access.iter().next().unwrap().clone();
    assert!(matches!(t.mail.google.get(&access, "messages/m1", &[], 64), Err(Fail::Bad(_))));
    // An ID outside Gmail's alphabet never reaches a URL path.
    assert!(!message_id("../profile") && !attachment_id("a/b") && !part_id("1/2") && !history_id("1 OR 1"));
}

#[test]
fn disconnect_revokes_deletes_the_token_and_keeps_documents() {
    let t = setup();
    connect(&t);
    let bytes = fixture(PDF_A);
    t.fake.deliver(message("m1", "a@b.example", "s", &["INBOX"], vec![pdf("1", "x.pdf", "a1", &bytes)]), &[("a1", bytes)]);
    t.mail.check_now(&t.lib).unwrap();
    let key = t.lib.read(|c| account(c, t.lib.id())).unwrap().unwrap().key;
    let refresh = vault_get(&t.service, &key).unwrap().unwrap().refresh_token;

    let status = t.mail.disconnect(&t.lib).unwrap();
    assert_eq!(status.state, MailState::Off);
    assert_eq!(status.imported, 1);
    assert_eq!(t.fake.st().revoked, [refresh]);
    assert!(vault_get(&t.service, &key).unwrap().is_none());
    assert_eq!(docs(&t.lib).len(), 1);
    let requests = t.fake.st().requests.len();
    t.mail.check_now(&t.lib).unwrap();
    assert_eq!(t.fake.st().requests.len(), requests, "nothing is checked once disconnected");
}

#[test]
fn settings_from_the_webview_cannot_turn_mail_on_or_redirect_it() {
    let t = setup();
    // Whatever a webview adds to the settings document, there is no mail field to set.
    let sneaky: Settings = serde_json::from_value(json!({
        "mail": { "state": "connected", "clientId": "evil.apps.googleusercontent.com", "apiBase": "http://evil.example" },
        "mailState": "connected", "gmailToken": "rt-evil", "ocrLanguages": ["eng"],
    }))
    .unwrap();
    crate::settings::update(&t.lib, sneaky).unwrap();
    let stored: String = t.lib.read(|c| Ok(c.query_row("SELECT json FROM settings", [], |r| r.get(0))?)).unwrap();
    assert!(!stored.contains("evil") && !stored.contains("mail"), "{stored}");
    assert_eq!(status(&t.lib).unwrap().state, MailState::Off);
    // Filters are the only mail state the webview writes, and they turn nothing on.
    let st = set_options(&t.lib, MailOptions { include_images: true, senders: vec!["a.example".into()], label: "x".into() }).unwrap();
    assert_eq!((st.state, st.address), (MailState::Off, None));
    t.mail.check_now(&t.lib).unwrap();
    assert!(t.fake.st().requests.is_empty(), "nothing talks to Google while off");
}

#[test]
fn restore_resets_mail_and_backups_hold_no_token() {
    let t = setup();
    connect(&t);
    let bytes = fixture(PDF_A);
    t.fake.deliver(message("m1", "Bank <a@b.example>", "Bill", &["INBOX"], vec![pdf("1", "bill.pdf", "a1", &bytes)]), &[("a1", bytes)]);
    t.mail.check_now(&t.lib).unwrap();
    let refresh = t.fake.st().refresh.iter().next().unwrap().clone();

    let dest = t._dir.0.join("backups");
    std::fs::create_dir_all(&dest).unwrap();
    let passphrase = "correct horse battery staple 42";
    let receipt = crate::backup::backup_now(&t.lib, BackupRequest { destination_dir: dest.display().to_string(), passphrase: passphrase.into() }).unwrap();
    let target = t._dir.0.join("restored");
    crate::backup::restore_backup(RestoreRequest {
        archive_path: receipt.path,
        target_dir: target.display().to_string(),
        passphrase: passphrase.into(),
    })
    .unwrap();
    let restored = Library::open(&target).unwrap();
    assert!(!contains(&db_bytes(&restored), &refresh), "no token in the backed-up catalog");
    let st = status(&restored).unwrap();
    assert_eq!((st.state, st.address, st.imported), (MailState::Off, None, 1), "disconnected, provenance kept");
    let doc = docs(&restored).pop().unwrap().0;
    assert_eq!(source(&restored, &doc).unwrap().unwrap().subject, "Bill");
    // The restored library checks nothing until the user connects it here.
    let requests = t.fake.st().requests.len();
    t.mail.check_now(&restored).unwrap();
    assert_eq!(t.fake.st().requests.len(), requests);
}

#[test]
fn helpers() {
    assert_eq!(safe_filename("..\\..\\a:b?.pdf"), "a_b_.pdf");
    assert_eq!(safe_filename("CON.pdf"), "_CON.pdf");
    assert_eq!(safe_filename("com1.tar.pdf"), "_com1.tar.pdf");
    assert_eq!(safe_filename(" . "), "attachment");
    assert_eq!(safe_filename(&format!("{}.pdf", "x".repeat(500))).len(), 124);
    assert_eq!(address("\"Bank, Inc\" <Bills@Bank.example>"), "bills@bank.example");
    assert!(sender_ok("a@mail.bank.example", &["bank.example".into()]));
    assert!(!sender_ok("a@evilbank.example", &["bank.example".into()]));
    assert!(wanted(&["SENT".into(), "INBOX".into()], None), "mail to yourself is incoming");
    assert!(!wanted(&["INBOX".into()], Some("Label_1")));
    assert_eq!(clean("a\u{0}b\u{202e}c\r\n", 10), "abc");
}

#[test]
fn past_gmail_mail_comes_newest_first_up_to_the_cap_and_once() {
    let t = setup();
    connect(&t);
    let send = |n: u32, files: &[(&str, &str)]| {
        let parts = files.iter().enumerate().map(|(i, (name, att))| pdf(&(i + 1).to_string(), name, att, &fixture(name))).collect();
        let bytes: Vec<(&str, Vec<u8>)> = files.iter().map(|(name, att)| (*att, fixture(name))).collect();
        t.fake.deliver(message(&format!("m{n}"), "a@x.example", "Doc", &["INBOX"], parts), &bytes);
    };
    send(1, &[(PDF_A, "a")]);
    send(2, &[(PDF_B, "b")]);
    send(3, &[(PDF_C, "c"), (PDF_D, "d")]);
    let past = |cap| t.mail.import_past(&t.lib, PastMailRequest { days: Some(30), cap }).unwrap();
    let seen = Arc::new(Mutex::new(Vec::new()));
    let sink = Arc::clone(&seen);
    t.lib.set_event_sink(move |e| {
        if let FolioEvent::MailProgress(p) = e {
            lock(&sink).push(p.clone());
        }
    });
    // The cap is reached inside the newest message: its second attachment waits.
    let r = past(1);
    assert_eq!((r.imported, r.messages, r.earlier, r.stopped), (1, 1, 0, PastMailStop::Cap));
    // Shown before the listing (no total yet), then with the total once listed, then its end.
    let events: Vec<MailProgress> = lock(&seen).clone();
    assert_eq!((events[0].running, events[0].total), (true, None));
    assert_eq!((events[1].running, events[1].total), (true, Some(3)));
    assert_eq!(events.last(), t.mail.progress().as_ref());
    assert_eq!((events.last().unwrap().imported, events.last().unwrap().stopped), (1, Some(PastMailStop::Cap)));
    assert_eq!(t.fake.count("/attachments/d"), 0, "not downloaded");
    let r = past(2);
    assert_eq!((r.imported, r.messages, r.earlier, r.stopped), (2, 2, 0, PastMailStop::Cap));
    let r = past(2);
    assert_eq!((r.imported, r.messages, r.earlier, r.stopped), (1, 1, 2, PastMailStop::End));
    assert_eq!(names(&t.lib), [PDF_C, PDF_D, PDF_B, PDF_A]);
    // New-mail checks see the same messages and know them: nothing downloaded again.
    let status = t.mail.check_now(&t.lib).unwrap();
    assert_eq!((status.imported, docs(&t.lib).len()), (4, 4));
    assert_eq!(t.fake.count("/attachments/"), 4);
}

/// The app-password route, against a fake IMAP server, with the helpers above.
#[path = "imap_tests.rs"]
mod imap_tests;
