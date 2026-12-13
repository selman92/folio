//! Telegram intake tests against a local fake Bot API HTTP server, plus a unique per-test
//! credential-store service name cleaned up on drop.

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use serde_json::{Value, json};

use super::*;
use crate::backup;
use crate::catalog;
use crate::contract::{BackupRequest, RestoreRequest, ReviewState};

const TOKEN: &str = "123456789:ABCdefGHIjklMNOpqrsTUVwxyz012345";
const PDF_A: &str = "INV-2026-0031.pdf";
const RECEIPT_JPG: &str = "IMG_4821.jpg";
const LEASE_PNG: &str = "kira_sozlesmesi_tarama.png";

fn fixture(name: &str) -> Vec<u8> {
    std::fs::read(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../fixtures").join(name)).unwrap()
}

// ---------------------------------------------------------------------------
// Fake Telegram Bot API
// ---------------------------------------------------------------------------

#[derive(Default)]
struct State {
    valid_token: String,
    bot_id: i64,
    bot_username: String,
    updates: Vec<Value>,
    files: HashMap<String, (String, Vec<u8>)>,
    sent_messages: Vec<(i64, Option<i64>, String)>,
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
        let state = Arc::new(Mutex::new(State {
            valid_token: TOKEN.into(),
            bot_id: 987654321,
            bot_username: "folio_test_bot".into(),
            ..State::default()
        }));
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

    fn push_update(&self, update: Value) {
        self.st().updates.push(update);
    }

    fn add_file(&self, file_id: &str, file_path: &str, bytes: Vec<u8>) {
        self.st().files.insert(file_id.into(), (file_path.into(), bytes));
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
    let (status, content_type, reply) = route(&mut lock(state), method, target, &body);
    let mut stream = stream;
    let _ = write!(
        stream,
        "HTTP/1.1 {status} OK\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        reply.len()
    );
    let _ = stream.write_all(&reply);
}

fn route(st: &mut State, method: &str, target: &str, body: &[u8]) -> (u16, &'static str, Vec<u8>) {
    let path = target.split('?').next().unwrap_or(target);
    st.requests.push(format!("{method} {path}"));

    if let Some(i) = st.fail_next.iter().position(|(p, _)| path.contains(p.as_str())) {
        let (_, code) = st.fail_next.remove(i);
        return (
            code,
            "application/json",
            json!({ "ok": false, "error_code": code, "description": "simulated failure" }).to_string().into_bytes(),
        );
    }

    if let Some(rest) = path.strip_prefix("/file/bot") {
        let Some((tok, file_path)) = rest.split_once('/') else {
            return (404, "application/json", br#"{"ok":false,"error_code":404}"#.to_vec());
        };
        if tok != st.valid_token {
            return (401, "application/json", br#"{"ok":false,"error_code":401}"#.to_vec());
        }
        if let Some((_, (_, bytes))) = st.files.iter().find(|(_, (p, _))| p == file_path) {
            return (200, "application/octet-stream", bytes.clone());
        }
        return (404, "application/json", br#"{"ok":false,"error_code":404}"#.to_vec());
    }

    let Some(rest) = path.strip_prefix("/bot") else {
        return (404, "application/json", br#"{"ok":false,"error_code":404}"#.to_vec());
    };
    let Some((tok, op)) = rest.split_once('/') else {
        return (404, "application/json", br#"{"ok":false,"error_code":404}"#.to_vec());
    };
    if tok != st.valid_token {
        return (
            401,
            "application/json",
            br#"{"ok":false,"error_code":401,"description":"Unauthorized"}"#.to_vec(),
        );
    }

    let json_ok = |result: Value| (200, "application/json", json!({ "ok": true, "result": result }).to_string().into_bytes());
    let req: Value = if body.is_empty() { Value::Null } else { serde_json::from_slice(body).unwrap_or(Value::Null) };

    match op {
        "getMe" => json_ok(json!({ "id": st.bot_id, "is_bot": true, "username": st.bot_username })),
        "getUpdates" => {
            let offset = req.get("offset").and_then(Value::as_i64).unwrap_or(0);
            let limit = req.get("limit").and_then(Value::as_u64).unwrap_or(100) as usize;
            let list: Vec<Value> = st
                .updates
                .iter()
                .filter(|u| u["update_id"].as_i64().unwrap_or(0) >= offset)
                .take(limit)
                .cloned()
                .collect();
            json_ok(Value::Array(list))
        }
        "getFile" => {
            let file_id = req["file_id"].as_str().unwrap_or("");
            if let Some((fp, bytes)) = st.files.get(file_id) {
                json_ok(json!({
                    "file_id": file_id,
                    "file_unique_id": format!("uniq_{file_id}"),
                    "file_size": bytes.len(),
                    "file_path": fp,
                }))
            } else {
                (400, "application/json", br#"{"ok":false,"error_code":400,"description":"Bad Request: invalid file_id"}"#.to_vec())
            }
        }
        "sendMessage" => {
            let chat_id = req["chat_id"].as_i64().unwrap_or(0);
            let reply_to = req.get("reply_to_message_id").and_then(Value::as_i64);
            let text = req["text"].as_str().unwrap_or("").to_owned();
            st.sent_messages.push((chat_id, reply_to, text));
            json_ok(json!({ "message_id": 999 }))
        }
        _ => (404, "application/json", br#"{"ok":false,"error_code":404}"#.to_vec()),
    }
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
    tg: Telegram,
    fake: Fake,
    service: String,
    _dir: Temp,
}

impl Drop for T {
    fn drop(&mut self) {
        if let Ok(Some(acct)) = self.lib.read(|c| account(c, self.lib.id())) {
            let _ = vault_delete(&self.service, &acct.key);
        }
    }
}

fn setup() -> T {
    let dir = std::env::temp_dir().join(new_id("folio-tg-test"));
    let lib = Library::open(dir.join("library")).unwrap();
    let fake = Fake::start();
    let service = format!("folio-test-tg-{}", uuid::Uuid::new_v4().simple());
    let tg = Telegram::with_settle(Api::fake(&fake.base), &service, Duration::ZERO);
    T { lib, tg, fake, service, _dir: Temp(dir) }
}

fn pair_user(t: &T) {
    let s = t.tg.connect(&t.lib, ConnectTelegramRequest { bot_token: TOKEN.into() }).unwrap();
    assert_eq!(s.state, TelegramState::Pairing);
    let code = s.pair_code.unwrap();
    // Stranger tries another code — ignored.
    t.fake.push_update(json!({
        "update_id": 10,
        "message": {
            "message_id": 1,
            "from": { "id": 555, "is_bot": false, "first_name": "Stranger", "username": "stranger" },
            "chat": { "id": 555, "type": "private" },
            "date": 1765615200,
            "text": "/start WRONG-CODE",
        }
    }));
    // Paired user sends the real /start code.
    t.fake.push_update(json!({
        "update_id": 11,
        "message": {
            "message_id": 2,
            "from": { "id": 1001, "is_bot": false, "first_name": "Selman", "username": "selman" },
            "chat": { "id": 1001, "type": "private" },
            "date": 1765615201,
            "text": format!("/start {code}"),
        }
    }));
    let s = t.tg.check_now(&t.lib).unwrap();
    assert_eq!(s.state, TelegramState::Connected);
    assert_eq!(s.paired_user.as_deref(), Some("@selman"));
    assert_eq!(s.pair_code, None);
    assert_eq!(t.fake.st().sent_messages.len(), 1);
    assert!(t.fake.st().sent_messages[0].2.contains("Paired with Folio"));
}

#[test]
fn rejects_bad_tokens_and_redacts_token_on_401() {
    let t = setup();
    let bad = t.tg.connect(&t.lib, ConnectTelegramRequest { bot_token: "not-a-token".into() });
    assert_eq!(bad.unwrap_err().class(), "invalid");

    // Server rejects token on getMe -> invalid, and error never contains token.
    let err = t
        .tg
        .connect(&t.lib, ConnectTelegramRequest { bot_token: "123456789:wrongSecretValue1234567890".into() })
        .unwrap_err();
    assert_eq!(err.class(), "invalid");
    assert!(!err.to_string().contains("wrongSecretValue"));

    // Connect valid token, pair, then revoke token at Telegram -> transitions to NeedsReconnect without leaking token.
    pair_user(&t);
    t.fake.st().valid_token = "999999999:revokedNow12345678901234".into();
    let s = t.tg.check_now(&t.lib).unwrap();
    assert_eq!(s.state, TelegramState::NeedsReconnect);
    let msg = s.last_error.unwrap_or_default();
    assert!(!msg.contains(TOKEN), "last_error must never leak token: {msg}");
}

#[test]
fn imports_pdf_with_caption_note_ignores_strangers_and_skips_duplicates() {
    let t = setup();
    pair_user(&t);
    let pdf_bytes = fixture(PDF_A);
    t.fake.add_file("fid_pdf_1", "documents/INV-2026-0031.pdf", pdf_bytes.clone());
    t.fake.add_file("fid_pdf_dup", "documents/INV-2026-0031_copy.pdf", pdf_bytes);

    // Stranger sends a PDF -> silently ignored.
    t.fake.push_update(json!({
        "update_id": 20,
        "message": {
            "message_id": 10,
            "from": { "id": 9999, "is_bot": false, "first_name": "Mallory" },
            "chat": { "id": 9999, "type": "private" },
            "date": 1765615210,
            "document": { "file_id": "fid_pdf_1", "file_unique_id": "u_stranger", "file_name": "evil.pdf", "file_size": 1000 }
        }
    }));
    // Paired user sends PDF with caption.
    t.fake.push_update(json!({
        "update_id": 21,
        "message": {
            "message_id": 11,
            "from": { "id": 1001, "is_bot": false, "first_name": "Selman", "username": "selman" },
            "chat": { "id": 1001, "type": "private" },
            "date": 1765615220,
            "caption": "Paid via EFT 99412",
            "document": { "file_id": "fid_pdf_1", "file_unique_id": "u_pdf_1", "file_name": "INV-2026-0031.pdf", "file_size": 1000 }
        }
    }));

    let s = t.tg.check_now(&t.lib).unwrap();
    assert_eq!((s.imported, s.receipts, s.duplicates, s.failed), (1, 0, 0, 0));

    let doc_id: String = t.lib.read(|c| Ok(c.query_row("SELECT id FROM document LIMIT 1", [], |r| r.get(0))?)).unwrap();
    let doc = catalog::get_document(&t.lib, &doc_id).unwrap();
    assert_eq!(doc.review_state, ReviewState::Inbox);
    assert_eq!(doc.note_count, 1);

    let notes = catalog::list_notes(&t.lib, &doc_id).unwrap();
    assert_eq!(notes[0].body, "Paid via EFT 99412");

    let src = source(&t.lib, &doc_id).unwrap().unwrap();
    assert_eq!(src.sender, "@selman");
    assert_eq!(src.caption, "Paid via EFT 99412");
    assert!(!src.is_receipt);

    // Confirmation reply sent for the PDF, not for the stranger.
    assert!(t.fake.st().sent_messages.iter().any(|(c, r, m)| *c == 1001 && *r == Some(11) && m.contains("Saved to Folio Inbox")));
    assert!(!t.fake.st().sent_messages.iter().any(|(c, _, _)| *c == 9999));

    // Sending identical bytes again records a duplicate.
    t.fake.push_update(json!({
        "update_id": 22,
        "message": {
            "message_id": 12,
            "from": { "id": 1001, "is_bot": false, "first_name": "Selman", "username": "selman" },
            "chat": { "id": 1001, "type": "private" },
            "date": 1765615230,
            "document": { "file_id": "fid_pdf_dup", "file_unique_id": "u_pdf_dup", "file_name": "INV-2026-0031.pdf", "file_size": 1000 }
        }
    }));
    let s = t.tg.check_now(&t.lib).unwrap();
    assert_eq!((s.imported, s.duplicates), (1, 1));
}

#[test]
fn auto_parses_receipt_photo_and_supports_doc_and_receipt_overrides() {
    let t = setup();
    pair_user(&t);
    // Create a Receipt category so auto-categorization can pick it up.
    let receipt_cat = catalog::save_category(
        &t.lib,
        crate::contract::CategoryInput { id: None, name: "Receipt".into(), color: None },
    )
    .unwrap();

    let jpg = fixture(RECEIPT_JPG);
    t.fake.add_file("fid_rec_1", "photos/r1.jpg", jpg.clone());
    t.fake.add_file("fid_rec_2", "photos/r2.jpg", jpg);

    // 1. Send receipt photo in Auto mode -> structured receipt in Inbox!
    t.fake.push_update(json!({
        "update_id": 30,
        "message": {
            "message_id": 20,
            "from": { "id": 1001, "is_bot": false, "first_name": "Selman", "username": "selman" },
            "chat": { "id": 1001, "type": "private" },
            "date": 1765615300,
            "caption": "Groceries",
            "photo": [
                { "file_id": "fid_small", "file_unique_id": "u_s", "width": 100, "height": 200, "file_size": 1000 },
                { "file_id": "fid_rec_1", "file_unique_id": "u_rec_1", "width": 800, "height": 1600, "file_size": 50000 }
            ]
        }
    }));
    let s = t.tg.check_now(&t.lib).unwrap();
    assert_eq!((s.imported, s.receipts, s.failed), (1, 1, 0), "status={s:?}");

    let doc_id: String = t.lib.read(|c| Ok(c.query_row("SELECT id FROM document LIMIT 1", [], |r| r.get(0))?)).unwrap();
    let doc = catalog::get_document(&t.lib, &doc_id).unwrap();
    assert_eq!(doc.review_state, ReviewState::Inbox);
    assert_eq!(doc.category_id.as_deref(), Some(receipt_cat.id.as_str()));
    assert_eq!(doc.note_count, 1);

    let (page_text, engine): (String, String) = t
        .lib
        .read(|c| {
            Ok(c.query_row(
                "SELECT text, engine_version FROM page WHERE revision_id = ?1 AND ordinal = 1",
                [&doc.revision_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )?)
        })
        .unwrap();
    assert_eq!(engine, "receipt-v1");
    assert!(page_text.contains("TOTAL:"), "{page_text}");
    assert!(source(&t.lib, &doc_id).unwrap().unwrap().is_receipt);
    assert!(t.fake.st().sent_messages.iter().any(|(_, r, m)| *r == Some(20) && m.contains("Saved receipt to Folio Inbox") && m.contains("Note saved")));

    // 2. Trash and purge first doc so exact bytes aren't a duplicate, then test /doc override skips receipt parsing.
    catalog::trash_documents(&t.lib, crate::contract::DocumentIdsRequest { document_ids: vec![doc_id.clone()], mutation_id: "t1".into() }).unwrap();
    crate::store::purge_documents(&t.lib, crate::contract::DocumentIdsRequest { document_ids: vec![doc_id], mutation_id: "p1".into() }).unwrap();
    t.fake.push_update(json!({
        "update_id": 31,
        "message": {
            "message_id": 21,
            "from": { "id": 1001, "is_bot": false, "first_name": "Selman", "username": "selman" },
            "chat": { "id": 1001, "type": "private" },
            "date": 1765615310,
            "caption": "/doc keep raw photo",
            "photo": [{ "file_id": "fid_rec_2", "file_unique_id": "u_rec_2", "width": 800, "height": 1600, "file_size": 50000 }]
        }
    }));
    let s = t.tg.check_now(&t.lib).unwrap();
    assert_eq!((s.imported, s.receipts), (2, 1));
    let doc2_id: String = t.lib.read(|c| Ok(c.query_row("SELECT id FROM document LIMIT 1", [], |r| r.get(0))?)).unwrap();
    let src2 = source(&t.lib, &doc2_id).unwrap().unwrap();
    assert!(!src2.is_receipt);
    assert_eq!(src2.caption, "keep raw photo");
}

#[test]
fn groups_multi_photo_album_into_one_document_and_handles_command_mode() {
    let t = setup();
    pair_user(&t);
    set_options(
        &t.lib,
        TelegramOptions { receipt_mode: TelegramReceiptMode::Command, reply_confirmations: true, translate_receipts_to: String::new() },
    )
    .unwrap();

    // Use a non-receipt scan image twice to form a 2-page album.
    let img = fixture(LEASE_PNG);
    t.fake.add_file("fid_p1", "photos/p1.png", img.clone());
    t.fake.add_file("fid_p2", "photos/p2.png", img);

    t.fake.push_update(json!({
        "update_id": 40,
        "message": {
            "message_id": 30,
            "media_group_id": "album_1",
            "from": { "id": 1001, "is_bot": false, "first_name": "Selman", "username": "selman" },
            "chat": { "id": 1001, "type": "private" },
            "date": 1765615400,
            "caption": "Apartment lease scan",
            "photo": [{ "file_id": "fid_p1", "file_unique_id": "u_p1", "width": 600, "height": 800 }]
        }
    }));
    t.fake.push_update(json!({
        "update_id": 41,
        "message": {
            "message_id": 31,
            "media_group_id": "album_1",
            "from": { "id": 1001, "is_bot": false, "first_name": "Selman", "username": "selman" },
            "chat": { "id": 1001, "type": "private" },
            "date": 1765615400,
            "photo": [{ "file_id": "fid_p2", "file_unique_id": "u_p2", "width": 600, "height": 800 }]
        }
    }));

    let s = t.tg.check_now(&t.lib).unwrap();
    assert_eq!(s.imported, 2); // 2 items in ledger for the 2 album frames
    let count: u32 = t.lib.read(|c| Ok(c.query_row("SELECT count(*) FROM document", [], |r| r.get(0))?)).unwrap();
    assert_eq!(count, 1, "album must produce exactly one multi-page document");
    assert!(t.fake.st().sent_messages.iter().any(|(_, _, m)| m.contains("2-page scan")));
}

#[test]
fn rejects_unsupported_and_oversized_files_and_resets_on_backup_restore() {
    let t = setup();
    pair_user(&t);
    t.fake.add_file("fid_bin", "files/app.exe", b"MZ\x90\x00not a doc".to_vec());

    // Unsupported binary file.
    t.fake.push_update(json!({
        "update_id": 50,
        "message": {
            "message_id": 40,
            "from": { "id": 1001, "is_bot": false, "first_name": "Selman", "username": "selman" },
            "chat": { "id": 1001, "type": "private" },
            "date": 1765615500,
            "document": { "file_id": "fid_bin", "file_unique_id": "u_bin", "file_name": "app.exe", "file_size": 12 }
        }
    }));
    // Oversized file (> 20 MB declared).
    t.fake.push_update(json!({
        "update_id": 51,
        "message": {
            "message_id": 41,
            "from": { "id": 1001, "is_bot": false, "first_name": "Selman", "username": "selman" },
            "chat": { "id": 1001, "type": "private" },
            "date": 1765615501,
            "document": { "file_id": "fid_big", "file_unique_id": "u_big", "file_name": "huge.pdf", "file_size": (25 << 20) }
        }
    }));

    let s = t.tg.check_now(&t.lib).unwrap();
    assert_eq!(s.failed, 2);

    // Import one real doc so provenance survives backup & restore.
    let pdf_bytes = fixture(PDF_A);
    t.fake.add_file("fid_ok", "documents/INV.pdf", pdf_bytes);
    t.fake.push_update(json!({
        "update_id": 52,
        "message": {
            "message_id": 42,
            "from": { "id": 1001, "is_bot": false, "first_name": "Selman", "username": "selman" },
            "chat": { "id": 1001, "type": "private" },
            "date": 1765615502,
            "document": { "file_id": "fid_ok", "file_unique_id": "u_ok", "file_name": "INV.pdf", "file_size": 1000 }
        }
    }));
    let s = t.tg.check_now(&t.lib).unwrap();
    assert_eq!(s.imported, 1);

    set_options(
        &t.lib,
        TelegramOptions { receipt_mode: TelegramReceiptMode::Always, reply_confirmations: false, translate_receipts_to: "en".into() },
    )
    .unwrap();

    let backup_dir = t._dir.0.join("backup");
    std::fs::create_dir_all(&backup_dir).unwrap();
    let receipt = backup::backup_now(
        &t.lib,
        BackupRequest { destination_dir: backup_dir.to_string_lossy().into_owned(), passphrase: "test-passphrase-123".into() },
    )
    .unwrap();
    let restored_dir = t._dir.0.join("restored");
    backup::restore_backup(RestoreRequest {
        archive_path: receipt.path,
        target_dir: restored_dir.to_string_lossy().into_owned(),
        passphrase: "test-passphrase-123".into(),
    })
    .unwrap();

    let restored = Library::open(&restored_dir).unwrap();
    let rs = status(&restored).unwrap();
    assert_eq!(rs.state, TelegramState::Off);
    assert_eq!(rs.imported, 1);
    assert_eq!(rs.options.receipt_mode, TelegramReceiptMode::Always);
    assert!(!rs.options.reply_confirmations);
    assert_eq!(rs.options.translate_receipts_to, "en");

    // Disconnect cleans up account and credential store.
    assert_eq!(t.tg.disconnect(&t.lib).unwrap().state, TelegramState::Off);
}
