//! Telegram bot intake: after the user enters a `@BotFather` bot token (`Telegram::connect`)
//! and pairs their private chat with a one-time `/start <code>` command, Folio polls
//! `getUpdates` over outbound HTTPS and imports documents, photos, and multi-photo albums
//! into the Inbox. Receipt images (or `/receipt`-captioned files) run through headless OCR and
//! structured line-item parsing so they appear in the Inbox with parsed items, totals, and
//! an active Reader Items ledger.
//!
//! Trust (plan §04): the bot token lives in the OS credential store only; none reaches SQLite,
//! settings, backups, events, logs, or the webview. Pairing binds polling to one `chat_id` and
//! `user_id`; updates from anyone else are silently ignored.

mod api;

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};
use std::time::Duration;

use rusqlite::{Connection, OptionalExtension};

pub use api::Api;
use api::{Fail, Message, PhotoSize, Update, User};

use crate::contract::{
    AddNoteRequest, ConnectTelegramRequest, DuplicatePolicy, ImportBatchRequest, ImportScanRequest,
    TelegramOptions, TelegramReceiptMode, TelegramSource, TelegramState, TelegramStatus,
};
use crate::db::{Library, enum_from_sql, enum_to_sql, new_id, now_ms};
use crate::error::FolioError;
use crate::{catalog, import, scan};

/// The OS credential store's service name for Folio's Telegram bot tokens.
pub const CREDENTIAL_SERVICE: &str = "app.folio.desktop/telegram";
/// How often the host wakes to poll Telegram when connected or pairing.
pub const POLL_INTERVAL: Duration = Duration::from_secs(5);
/// Telegram's Bot API download limit for standard bots.
pub const MAX_FILE_BYTES: u64 = 20 << 20;
const MAX_BACKOFF_MS: i64 = 30 * 60 * 1000;
const DEFAULT_MEDIA_GROUP_SETTLE: Duration = Duration::from_millis(2500);
const PAIR_ALPHABET: &[u8] = b"ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

type R<T> = Result<T, FolioError>;

/// The Telegram intake for the open library.
pub struct Telegram {
    api: Api,
    service: String,
    settle: Duration,
    /// One poll at a time (the background timer and "Check now").
    busy: Mutex<()>,
}

struct Account {
    state: String,
    bot_username: String,
    key: String,
    pair_code: Option<String>,
    allowed_chat_id: Option<i64>,
    allowed_user_id: Option<i64>,
    next_update_id: i64,
    last_check_at: Option<i64>,
    failures: i64,
    retry_at: Option<i64>,
}

enum Stop {
    Telegram(Fail),
    Library(FolioError),
}

impl From<Fail> for Stop {
    fn from(f: Fail) -> Self {
        Self::Telegram(f)
    }
}

impl From<FolioError> for Stop {
    fn from(e: FolioError) -> Self {
        Self::Library(e)
    }
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

impl Telegram {
    pub fn new(api: Api, service: &str) -> Self {
        Self { api, service: service.into(), settle: DEFAULT_MEDIA_GROUP_SETTLE, busy: Mutex::default() }
    }

    #[cfg(test)]
    fn with_settle(api: Api, service: &str, settle: Duration) -> Self {
        Self { api, service: service.into(), settle, busy: Mutex::default() }
    }

    // -----------------------------------------------------------------------------------
    // Commands
    // -----------------------------------------------------------------------------------

    /// `connectTelegram`: verifies the bot token via `getMe`, drains pending updates so old
    /// messages are not replayed, stores the token in the OS credential store, and enters
    /// `pairing` with a one-time `/start <code>`.
    pub fn connect(&self, lib: &Library, req: ConnectTelegramRequest) -> R<TelegramStatus> {
        let token = req.bot_token.trim();
        if !bot_token_ok(token) {
            return Err(FolioError::Invalid(
                "that does not look like a Telegram bot token from @BotFather (123456789:ABC…)".into(),
            ));
        }

        let bot = self.api.get_me(token).map_err(connect_error)?;
        if !bot.is_bot {
            return Err(FolioError::Invalid("Telegram rejected this bot token".into()));
        }
        let bot_username = clean(bot.username.as_deref().unwrap_or("folio_bot").trim_start_matches('@'), 64);

        let mut next_update_id = 0_i64;
        for _ in 0..10 {
            let batch = self.api.get_updates(token, next_update_id, 100).map_err(connect_error)?;
            if let Some(last) = batch.iter().map(|u| u.update_id).max() {
                next_update_id = last + 1;
            }
            if batch.len() < 100 {
                break;
            }
        }

        let key = new_id("tgk");
        vault_put(&self.service, &key, token)?;
        let code = generate_pair_code();
        let now = now_ms();
        let stored = lib.write(|tx| {
            let old: Option<String> = tx
                .query_row("SELECT credential_key FROM telegram_account WHERE library_id = ?1", [lib.id()], |r| r.get(0))
                .optional()?;
            tx.execute(
                "INSERT OR REPLACE INTO telegram_account
                   (library_id, state, bot_id, bot_username, credential_key, pair_code, next_update_id, connected_at)
                 VALUES (?1, 'pairing', ?2, ?3, ?4, ?5, ?6, ?7)",
                (lib.id(), bot.id, &bot_username, &key, &code, next_update_id, now),
            )?;
            Ok(old)
        });
        match stored {
            Ok(Some(old)) => {
                let _ = vault_delete(&self.service, &old);
            }
            Ok(None) => {}
            Err(e) => {
                let _ = vault_delete(&self.service, &key);
                return Err(e);
            }
        }
        status(lib)
    }

    /// `disconnectTelegram`: removes the token from the OS credential store and stops polling.
    /// Options and imported provenance stay.
    pub fn disconnect(&self, lib: &Library) -> R<TelegramStatus> {
        if let Some(acct) = lib.read(|c| account(c, lib.id()))? {
            vault_delete(&self.service, &acct.key)?;
            lib.write(|tx| Ok(tx.execute("DELETE FROM telegram_account WHERE library_id = ?1", [lib.id()])?))?;
        }
        status(lib)
    }

    pub fn check_now(&self, lib: &Library) -> R<TelegramStatus> {
        self.check(lib, true)?;
        status(lib)
    }

    pub fn check_if_due(&self, lib: &Library) -> R<()> {
        self.check(lib, false)
    }

    // -----------------------------------------------------------------------------------
    // Polling & sync
    // -----------------------------------------------------------------------------------

    fn check(&self, lib: &Library, forced: bool) -> R<()> {
        let _busy = lock(&self.busy);
        let Some(acct) = lib.read(|c| account(c, lib.id()))? else { return Ok(()) };
        if acct.state == "needsReconnect" {
            return Ok(());
        }
        let now = now_ms();
        let interval = POLL_INTERVAL.as_millis() as i64;
        if !forced && (acct.retry_at.is_some_and(|t| now < t) || acct.last_check_at.is_some_and(|t| now - t < interval)) {
            return Ok(());
        }

        let token = match vault_get(&self.service, &acct.key) {
            Ok(Some(t)) => t,
            Ok(None) => {
                lib.write(|tx| {
                    tx.execute(
                        "UPDATE telegram_account SET state = 'needsReconnect', last_error = ?3
                         WHERE library_id = ?1 AND credential_key = ?2",
                        (lib.id(), &acct.key, "this computer's credential store no longer holds the bot token"),
                    )?;
                    Ok(())
                })?;
                return Ok(());
            }
            Err(_) => {
                return record_failure(lib, &acct, "the credential store is not available");
            }
        };

        let outcome = if acct.state == "pairing" {
            self.sync_pairing(lib, &acct, &token)
        } else {
            self.sync_connected(lib, &acct, &token)
        };

        let now = now_ms();
        let backoff = (15_000_i64 << acct.failures.clamp(0, 8)).min(MAX_BACKOFF_MS);
        let (lib_id, key) = (lib.id(), &acct.key);
        match outcome {
            Ok(()) => {
                lib.write(|tx| {
                    tx.execute(
                        "UPDATE telegram_account SET last_check_at = ?3, last_error = NULL, failures = 0, retry_at = NULL
                         WHERE library_id = ?1 AND credential_key = ?2",
                        (lib_id, key, now),
                    )?;
                    Ok(())
                })?;
                Ok(())
            }
            Err(Stop::Telegram(Fail::Unauthorized)) => {
                lib.write(|tx| {
                    tx.execute(
                        "UPDATE telegram_account SET state = 'needsReconnect', last_error = ?3
                         WHERE library_id = ?1 AND credential_key = ?2",
                        (lib_id, key, "Telegram no longer accepts this bot token"),
                    )?;
                    Ok(())
                })?;
                Ok(())
            }
            Err(Stop::Telegram(fail)) => {
                let why = match fail {
                    Fail::Conflict(m) | Fail::Later(m) | Fail::Bad(m) => m,
                    Fail::Unauthorized => unreachable!(),
                };
                lib.write(|tx| {
                    tx.execute(
                        "UPDATE telegram_account SET failures = failures + 1, retry_at = ?3, last_error = ?4
                         WHERE library_id = ?1 AND credential_key = ?2",
                        (lib_id, key, now + backoff, why),
                    )?;
                    Ok(())
                })?;
                Ok(())
            }
            Err(Stop::Library(e)) => {
                let why = format!("could not import into the library ({})", e.class());
                let _ = lib.write(|tx| {
                    tx.execute(
                        "UPDATE telegram_account SET failures = failures + 1, retry_at = ?3, last_error = ?4
                         WHERE library_id = ?1 AND credential_key = ?2",
                        (lib_id, key, now + backoff, why),
                    )?;
                    Ok(())
                });
                Err(e)
            }
        }
    }

    fn sync_pairing(&self, lib: &Library, acct: &Account, token: &str) -> Result<(), Stop> {
        let updates = self.api.get_updates(token, acct.next_update_id, 50)?;
        let Some(expected) = acct.pair_code.as_deref() else { return Ok(()) };
        let mut next_id = acct.next_update_id;
        let mut matched: Option<(i64, i64, String)> = None;

        for u in &updates {
            next_id = next_id.max(u.update_id + 1);
            let Some(msg) = &u.message else { continue };
            if msg.chat.chat_type != "private" {
                continue;
            }
            let Some(from) = &msg.from else { continue };
            if from.is_bot {
                continue;
            }
            let Some(text) = &msg.text else { continue };
            if matches_start_code(text, expected) {
                matched = Some((msg.chat.id, from.id, sender_label(from)));
            }
        }

        if let Some((chat_id, user_id, username)) = matched {
            lib.write(|tx| {
                tx.execute(
                    "UPDATE telegram_account
                     SET state = 'connected', pair_code = NULL, allowed_chat_id = ?3, allowed_user_id = ?4,
                         allowed_username = ?5, next_update_id = ?6
                     WHERE library_id = ?1 AND credential_key = ?2",
                    (lib.id(), &acct.key, chat_id, user_id, &username, next_id),
                )?;
                Ok(())
            })?;
            let _ = self.api.send_message(
                token,
                chat_id,
                "Paired with Folio! Send any PDF, photo, or receipt and I'll process it into your Inbox.\n\nTips:\n• Caption with /receipt to force line-item receipt parsing\n• Caption with /doc to import as a normal document\n• Send multiple receipt photos together as an album",
                None,
            );
        } else if next_id > acct.next_update_id {
            advance_cursor(lib, &acct.key, next_id)?;
        }
        Ok(())
    }

    fn sync_connected(&self, lib: &Library, acct: &Account, token: &str) -> Result<(), Stop> {
        let mut updates = self.api.get_updates(token, acct.next_update_id, 50)?;
        if updates.is_empty() {
            return Ok(());
        }

        // If the tail of the batch is an album from the paired user, wait briefly so trailing
        // album frames arrive together in one document/receipt.
        let tail_is_album = updates.last().and_then(|u| u.message.as_ref()).is_some_and(|m| {
            m.media_group_id.as_deref().is_some_and(|g| !g.is_empty()) && is_paired(m, acct)
        });
        if tail_is_album && !self.settle.is_zero() {
            std::thread::sleep(self.settle);
            if let Some(last_id) = updates.iter().map(|u| u.update_id).max() {
                if let Ok(more) = self.api.get_updates(token, last_id + 1, 50) {
                    updates.extend(more);
                }
            }
        }

        let max_seen = updates.iter().map(|u| u.update_id).max().unwrap_or(acct.next_update_id - 1);
        let units = group_updates(updates, acct);
        let opts = lib.read(|c| options(c, lib.id()))?;

        for (i, unit) in units.iter().enumerate() {
            self.process_unit(lib, acct, token, &opts, unit)?;
            let next_safe = units
                .get(i + 1)
                .map_or(max_seen + 1, |next| next.min_update_id.min(unit.max_update_id + 1));
            advance_cursor(lib, &acct.key, next_safe)?;
        }

        if units.is_empty() && max_seen + 1 > acct.next_update_id {
            advance_cursor(lib, &acct.key, max_seen + 1)?;
        }
        Ok(())
    }

    fn process_unit(
        &self,
        lib: &Library,
        acct: &Account,
        token: &str,
        opts: &TelegramOptions,
        unit: &BatchUnit,
    ) -> Result<(), Stop> {
        if unit.attachments.is_empty() {
            if let Some(text) = &unit.command_text {
                self.handle_text_command(lib, acct, token, opts, unit.chat_id, unit.reply_to, text);
            }
            return Ok(());
        }

        let mut pending = Vec::new();
        for att in &unit.attachments {
            if !handled(lib, att.update_id, &att.file_unique_id)? {
                pending.push(att);
            }
        }
        if pending.is_empty() {
            return Ok(());
        }

        let (force_receipt, force_doc, note_caption) = parse_caption_flags(&unit.caption);

        // Enforce size cap before downloading.
        for att in &pending {
            if att.declared_size.is_some_and(|s| s > MAX_FILE_BYTES) {
                record_all(
                    lib,
                    &pending,
                    &unit.sender,
                    &note_caption,
                    unit.received_at,
                    Outcome::Failed("larger than 20 MB".into()),
                )?;
                self.reply(token, opts, unit.chat_id, unit.reply_to, "Skipped: file is larger than Telegram's 20 MB limit.");
                return Ok(());
            }
        }

        let unit_key = format!("u_{}_{}", unit.min_update_id, unit.max_update_id);
        let _temp_guard = TempDirGuard::create(lib.id(), &unit_key)?;
        let mut downloaded: Vec<DownloadedFile> = Vec::with_capacity(pending.len());

        for (idx, att) in pending.iter().enumerate() {
            let info = match self.api.get_file(token, &att.file_id) {
                Ok(info) => info,
                Err(Fail::Bad(m)) => {
                    record_all(lib, &pending, &unit.sender, &note_caption, unit.received_at, Outcome::Failed(m))?;
                    self.reply(token, opts, unit.chat_id, unit.reply_to, "Could not download file from Telegram.");
                    return Ok(());
                }
                Err(f) => return Err(f.into()),
            };
            if info.file_size.is_some_and(|s| s > MAX_FILE_BYTES) {
                record_all(
                    lib,
                    &pending,
                    &unit.sender,
                    &note_caption,
                    unit.received_at,
                    Outcome::Failed("larger than 20 MB".into()),
                )?;
                self.reply(token, opts, unit.chat_id, unit.reply_to, "Skipped: file is larger than Telegram's 20 MB limit.");
                return Ok(());
            }
            let Some(file_path) = info.file_path else {
                record_all(
                    lib,
                    &pending,
                    &unit.sender,
                    &note_caption,
                    unit.received_at,
                    Outcome::Failed("Telegram did not provide a file path".into()),
                )?;
                return Ok(());
            };
            let bytes = match self.api.download_file(token, &file_path, MAX_FILE_BYTES) {
                Ok(b) => b,
                Err(Fail::Bad(m)) => {
                    record_all(lib, &pending, &unit.sender, &note_caption, unit.received_at, Outcome::Failed(m))?;
                    self.reply(token, opts, unit.chat_id, unit.reply_to, "Could not download file from Telegram.");
                    return Ok(());
                }
                Err(f) => return Err(f.into()),
            };
            if bytes.is_empty() || bytes.len() as u64 > MAX_FILE_BYTES {
                record_all(
                    lib,
                    &pending,
                    &unit.sender,
                    &note_caption,
                    unit.received_at,
                    Outcome::Failed("empty or larger than 20 MB".into()),
                )?;
                return Ok(());
            }

            let media = import::sniff(&bytes[..bytes.len().min(1024)], Path::new(&att.filename));
            let filename = ensure_ext(&att.filename, media, att.is_photo, idx + 1);
            let disk_path = _temp_guard.dir.join(format!("{idx:02}_{filename}"));
            fs::write(&disk_path, &bytes).map_err(FolioError::from)?;
            downloaded.push(DownloadedFile { path: disk_path, filename, media });
        }

        // Validate supported media types.
        let single_ok = downloaded.len() == 1
            && matches!(
                downloaded[0].media,
                "application/pdf" | "image/jpeg" | "image/png" | "image/tiff" | "text/plain" | "text/markdown"
            );
        let all_images = downloaded.iter().all(|f| matches!(f.media, "image/jpeg" | "image/png" | "image/tiff"));
        if !(single_ok || (downloaded.len() > 1 && all_images)) {
            let msg = if downloaded.len() > 1 {
                "Albums must contain only JPEG, PNG, or TIFF photos"
            } else {
                "Unsupported file type (send a PDF, photo, or text file)"
            };
            record_all(lib, &pending, &unit.sender, &note_caption, unit.received_at, Outcome::Failed(msg.into()))?;
            self.reply(token, opts, unit.chat_id, unit.reply_to, &format!("Skipped: {msg}."));
            return Ok(());
        }

        let paths: Vec<String> = downloaded.iter().map(|f| f.path.to_string_lossy().into_owned()).collect();
        let idem_key = format!("tg:{}:{}", unit.min_update_id, pending[0].file_unique_id);
        let source_label = format!("telegram:{}/{}", unit.min_update_id, downloaded[0].filename);

        let can_receipt = all_images || (downloaded.len() == 1 && downloaded[0].media == "application/pdf");
        let try_receipt = !force_doc
            && can_receipt
            && (force_receipt || (all_images && opts.receipt_mode != TelegramReceiptMode::Command));
        let force_parse = force_receipt || (all_images && opts.receipt_mode == TelegramReceiptMode::Always);

        if try_receipt {
            let translate = (!opts.translate_receipts_to.is_empty()).then_some(opts.translate_receipts_to.as_str());
            match scan::parse_receipt_auto(lib, &paths, force_parse, translate) {
                Ok(Some(parsed)) => {
                    let receipt = scan::import_receipt_to_inbox(lib, &paths, &parsed, &idem_key, &source_label)?;
                    if let Some(doc_id) = receipt.document_ids.first() {
                        attach_note(lib, doc_id, &note_caption, &idem_key);
                        record_all(
                            lib,
                            &pending,
                            &unit.sender,
                            &note_caption,
                            unit.received_at,
                            Outcome::Receipt(doc_id.clone()),
                        )?;
                        let n = parsed.items.len();
                        let noun = if n == 1 { "item" } else { "items" };
                        let mut msg = format!(
                            "Saved receipt to Folio Inbox\n{}\n{n} {noun} · {}{}",
                            parsed.title, parsed.currency, parsed.total
                        );
                        if !note_caption.is_empty() {
                            msg.push_str("\nNote saved");
                        }
                        self.reply(token, opts, unit.chat_id, unit.reply_to, &msg);
                    } else if !receipt.duplicates.is_empty() {
                        record_all(lib, &pending, &unit.sender, &note_caption, unit.received_at, Outcome::Duplicate)?;
                        self.reply(token, opts, unit.chat_id, unit.reply_to, "Already in Folio library (skipped duplicate).");
                    } else {
                        record_all(
                            lib,
                            &pending,
                            &unit.sender,
                            &note_caption,
                            unit.received_at,
                            Outcome::Failed("could not import receipt".into()),
                        )?;
                    }
                    return Ok(());
                }
                Ok(None) => {
                    // Not a receipt: fall through to normal document/scan import.
                }
                Err(e @ FolioError::OutOfSpace(_)) => return Err(Stop::Library(e)),
                Err(_) if force_parse => {
                    record_all(
                        lib,
                        &pending,
                        &unit.sender,
                        &note_caption,
                        unit.received_at,
                        Outcome::Failed("could not parse receipt".into()),
                    )?;
                    self.reply(token, opts, unit.chat_id, unit.reply_to, "Could not parse this file as a receipt.");
                    return Ok(());
                }
                Err(_) => {
                    // Auto OCR failed transiently or OCR models missing: fall through so the document
                    // still lands in Inbox and queues normal background extraction.
                }
            }
        }

        // Normal document (single file) or multi-photo scan album.
        let receipt = if downloaded.len() == 1 {
            import::import_batch(
                lib,
                ImportBatchRequest {
                    paths,
                    keep_subfolders: false,
                    target_folder_id: None,
                    on_duplicate: DuplicatePolicy::Skip,
                    idempotency_key: idem_key.clone(),
                },
            )?
        } else {
            scan::import_scan(
                lib,
                ImportScanRequest {
                    paths,
                    target_folder_id: None,
                    idempotency_key: idem_key.clone(),
                },
            )?
        };

        let _ = lib.write(|tx| {
            tx.execute("UPDATE import_source SET original_path = ?2 WHERE batch_id = ?1", (&receipt.batch_id, &source_label))?;
            Ok(())
        });

        if let Some(doc_id) = receipt.document_ids.first() {
            attach_note(lib, doc_id, &note_caption, &idem_key);
            record_all(
                lib,
                &pending,
                &unit.sender,
                &note_caption,
                unit.received_at,
                Outcome::Imported(doc_id.clone()),
            )?;
            let label = if downloaded.len() == 1 {
                downloaded[0].filename.clone()
            } else {
                format!("{}-page scan", downloaded.len())
            };
            let mut msg = format!("Saved to Folio Inbox\n{label}");
            if !note_caption.is_empty() {
                msg.push_str("\nNote saved");
            }
            self.reply(token, opts, unit.chat_id, unit.reply_to, &msg);
        } else if !receipt.duplicates.is_empty() {
            record_all(lib, &pending, &unit.sender, &note_caption, unit.received_at, Outcome::Duplicate)?;
            self.reply(token, opts, unit.chat_id, unit.reply_to, "Already in Folio library (skipped duplicate).");
        } else {
            record_all(
                lib,
                &pending,
                &unit.sender,
                &note_caption,
                unit.received_at,
                Outcome::Failed("could not be read".into()),
            )?;
            self.reply(token, opts, unit.chat_id, unit.reply_to, "Could not import this file into Folio.");
        }
        Ok(())
    }

    fn handle_text_command(
        &self,
        lib: &Library,
        acct: &Account,
        token: &str,
        opts: &TelegramOptions,
        chat_id: i64,
        reply_to: i64,
        text: &str,
    ) {
        let cmd = text.split_whitespace().next().unwrap_or("");
        let base = cmd.split('@').next().unwrap_or(cmd).to_ascii_lowercase();
        let reply_text = match base.as_str() {
            "/status" => match status(lib) {
                Ok(s) => format!(
                    "Connected to Folio (@{}).\n{} imported ({} receipts) · {} duplicates · {} failed",
                    acct.bot_username, s.imported, s.receipts, s.duplicates, s.failed
                ),
                Err(_) => format!("Connected to Folio (@{}).", acct.bot_username),
            },
            "/help" | "/start" => {
                "Send any PDF, photo, or receipt and I'll add it to your Folio Inbox.\n\nTips:\n• Caption with /receipt to force line-item receipt parsing\n• Caption with /doc to import as a normal document\n• Send multiple receipt photos together as an album".into()
            }
            _ if base.starts_with('/') => {
                "Unknown command. Send a PDF or photo directly, or send /help or /status.".into()
            }
            _ => return,
        };
        self.reply(token, opts, chat_id, reply_to, &reply_text);
    }

    fn reply(&self, token: &str, opts: &TelegramOptions, chat_id: i64, reply_to: i64, text: &str) {
        if opts.reply_confirmations {
            let _ = self.api.send_message(token, chat_id, text, Some(reply_to));
        }
    }
}

// ---------------------------------------------------------------------------------------
// Status, options, provenance
// ---------------------------------------------------------------------------------------

/// `getTelegramStatus`.
pub fn status(lib: &Library) -> R<TelegramStatus> {
    lib.read(|c| {
        let row = c
            .query_row(
                "SELECT state, bot_username, pair_code, allowed_username, last_check_at, last_error
                 FROM telegram_account WHERE library_id = ?1",
                [lib.id()],
                |r| Ok((r.get::<_, String>(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?)),
            )
            .optional()?;
        let (imported, receipts, duplicates, failed): (u32, u32, u32, u32) = c.query_row(
            "SELECT count(*) FILTER (WHERE outcome IN ('imported', 'receipt')),
                    count(*) FILTER (WHERE outcome = 'receipt'),
                    count(*) FILTER (WHERE outcome = 'duplicate'),
                    count(*) FILTER (WHERE outcome = 'failed')
             FROM telegram_item WHERE library_id = ?1",
            [lib.id()],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )?;
        let options = options(c, lib.id())?;
        Ok(match row {
            None => TelegramStatus {
                state: TelegramState::Off,
                bot_username: None,
                pair_code: None,
                paired_user: None,
                last_check_at: None,
                last_error: None,
                imported,
                receipts,
                duplicates,
                failed,
                options,
            },
            Some((state, bot_username, pair_code, paired_user, last_check_at, last_error)) => TelegramStatus {
                state: match state.as_str() {
                    "pairing" => TelegramState::Pairing,
                    "connected" => TelegramState::Connected,
                    _ => TelegramState::NeedsReconnect,
                },
                bot_username: Some(bot_username),
                pair_code,
                paired_user,
                last_check_at,
                last_error,
                imported,
                receipts,
                duplicates,
                failed,
                options,
            },
        })
    })
}

/// `setTelegramOptions`: validates and stores processing options; cannot enable polling.
pub fn set_options(lib: &Library, opts: TelegramOptions) -> R<TelegramStatus> {
    let lang = opts.translate_receipts_to.trim().to_ascii_lowercase();
    if !lang.is_empty()
        && (lang.len() < 2 || lang.len() > 8 || !lang.bytes().all(|b| b.is_ascii_lowercase()))
    {
        return Err(FolioError::Invalid(format!("{lang:?} is not a language code")));
    }
    let mode = enum_to_sql(&opts.receipt_mode)?;
    lib.write(|tx| {
        tx.execute(
            "INSERT OR REPLACE INTO telegram_options (library_id, receipt_mode, reply_confirmations, translate_receipts_to)
             VALUES (?1, ?2, ?3, ?4)",
            (lib.id(), mode, opts.reply_confirmations, &lang),
        )?;
        Ok(())
    })?;
    status(lib)
}

/// `getTelegramSource`: provenance for a document imported via Telegram, if any.
pub fn source(lib: &Library, document_id: &str) -> R<Option<TelegramSource>> {
    lib.read(|c| {
        Ok(c.query_row(
            "SELECT coalesce(sender, ''), coalesce(caption, ''), received_at, outcome
             FROM telegram_item
             WHERE library_id = ?1 AND document_id = ?2 AND outcome IN ('imported', 'receipt')
             ORDER BY handled_at LIMIT 1",
            (lib.id(), document_id),
            |r| {
                let outcome: String = r.get(3)?;
                Ok(TelegramSource {
                    sender: r.get(0)?,
                    caption: r.get(1)?,
                    received_at: r.get(2)?,
                    is_receipt: outcome == "receipt",
                })
            },
        )
        .optional()?)
    })
}

fn account(c: &Connection, lib_id: &str) -> R<Option<Account>> {
    Ok(c.query_row(
        "SELECT state, bot_username, credential_key, pair_code, allowed_chat_id, allowed_user_id,
                next_update_id, last_check_at, failures, retry_at
         FROM telegram_account WHERE library_id = ?1",
        [lib_id],
        |r| {
            Ok(Account {
                state: r.get(0)?,
                bot_username: r.get(1)?,
                key: r.get(2)?,
                pair_code: r.get(3)?,
                allowed_chat_id: r.get(4)?,
                allowed_user_id: r.get(5)?,
                next_update_id: r.get(6)?,
                last_check_at: r.get(7)?,
                failures: r.get(8)?,
                retry_at: r.get(9)?,
            })
        },
    )
    .optional()?)
}

fn options(c: &Connection, lib_id: &str) -> R<TelegramOptions> {
    let row: Option<(String, bool, String)> = c
        .query_row(
            "SELECT receipt_mode, reply_confirmations, translate_receipts_to FROM telegram_options WHERE library_id = ?1",
            [lib_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()?;
    Ok(match row {
        None => TelegramOptions::default(),
        Some((mode, reply_confirmations, translate_receipts_to)) => TelegramOptions {
            receipt_mode: enum_from_sql(&mode)?,
            reply_confirmations,
            translate_receipts_to,
        },
    })
}

fn advance_cursor(lib: &Library, key: &str, next_id: i64) -> R<()> {
    lib.write(|tx| {
        tx.execute(
            "UPDATE telegram_account SET next_update_id = max(next_update_id, ?3)
             WHERE library_id = ?1 AND credential_key = ?2",
            (lib.id(), key, next_id),
        )?;
        Ok(())
    })
}

fn record_failure(lib: &Library, acct: &Account, why: &str) -> R<()> {
    let now = now_ms();
    let backoff = (15_000_i64 << acct.failures.clamp(0, 8)).min(MAX_BACKOFF_MS);
    lib.write(|tx| {
        tx.execute(
            "UPDATE telegram_account SET failures = failures + 1, retry_at = ?3, last_error = ?4
             WHERE library_id = ?1 AND credential_key = ?2",
            (lib.id(), &acct.key, now + backoff, why),
        )?;
        Ok(())
    })
}

// ---------------------------------------------------------------------------------------
// Grouping, captions, attachments, ledger
// ---------------------------------------------------------------------------------------

struct PendingAttachment {
    update_id: i64,
    file_id: String,
    file_unique_id: String,
    filename: String,
    declared_size: Option<u64>,
    is_photo: bool,
}

struct DownloadedFile {
    path: PathBuf,
    filename: String,
    media: &'static str,
}

struct BatchUnit {
    min_update_id: i64,
    max_update_id: i64,
    chat_id: i64,
    reply_to: i64,
    sender: String,
    received_at: Option<i64>,
    caption: String,
    command_text: Option<String>,
    attachments: Vec<PendingAttachment>,
}

fn is_paired(msg: &Message, acct: &Account) -> bool {
    msg.chat.chat_type == "private"
        && Some(msg.chat.id) == acct.allowed_chat_id
        && msg.from.as_ref().is_some_and(|u| !u.is_bot && Some(u.id) == acct.allowed_user_id)
}

fn group_updates(mut updates: Vec<Update>, acct: &Account) -> Vec<BatchUnit> {
    updates.sort_by_key(|u| u.update_id);
    let mut groups: BTreeMap<String, Vec<(i64, Message)>> = BTreeMap::new();
    let mut standalone: Vec<(i64, Message)> = Vec::new();

    for u in updates {
        let Some(msg) = u.message else { continue };
        if !is_paired(&msg, acct) {
            continue;
        }
        if let Some(gid) = msg.media_group_id.as_deref().map(str::trim).filter(|g| !g.is_empty()) {
            groups.entry(gid.to_owned()).or_default().push((u.update_id, msg));
        } else {
            standalone.push((u.update_id, msg));
        }
    }

    let mut units = Vec::new();
    for (_, mut items) in groups {
        items.sort_by_key(|(uid, m)| (m.message_id, *uid));
        if let Some(unit) = build_unit(items) {
            units.push(unit);
        }
    }
    for item in standalone {
        if let Some(unit) = build_unit(vec![item]) {
            units.push(unit);
        }
    }
    units.sort_by_key(|u| u.min_update_id);
    units
}

fn build_unit(items: Vec<(i64, Message)>) -> Option<BatchUnit> {
    let min_update_id = items.iter().map(|(u, _)| *u).min()?;
    let max_update_id = items.iter().map(|(u, _)| *u).max()?;
    let first_msg = &items[0].1;
    let chat_id = first_msg.chat.id;
    let reply_to = first_msg.message_id;
    let sender = first_msg.from.as_ref().map_or_else(String::new, sender_label);
    let received_at = (first_msg.date > 0).then_some(first_msg.date * 1000);
    let caption = items
        .iter()
        .find_map(|(_, m)| m.caption.as_deref().map(str::trim).filter(|c| !c.is_empty()))
        .unwrap_or("")
        .to_owned();
    let command_text = (items.len() == 1)
        .then(|| first_msg.text.as_deref().map(str::trim).filter(|t| !t.is_empty()).map(str::to_owned))
        .flatten();

    let mut attachments = Vec::new();
    for (uid, msg) in &items {
        if let Some(doc) = &msg.document {
            attachments.push(PendingAttachment {
                update_id: *uid,
                file_id: doc.file_id.clone(),
                file_unique_id: clean(&doc.file_unique_id, 128),
                filename: safe_filename(doc.file_name.as_deref().unwrap_or("document")),
                declared_size: doc.file_size,
                is_photo: false,
            });
        } else if let Some(photos) = &msg.photo {
            if let Some(best) = pick_photo(photos) {
                attachments.push(PendingAttachment {
                    update_id: *uid,
                    file_id: best.file_id.clone(),
                    file_unique_id: clean(&best.file_unique_id, 128),
                    filename: format!("photo_{}.jpg", msg.message_id),
                    declared_size: best.file_size,
                    is_photo: true,
                });
            }
        }
    }

    Some(BatchUnit {
        min_update_id,
        max_update_id,
        chat_id,
        reply_to,
        sender,
        received_at,
        caption,
        command_text,
        attachments,
    })
}

fn pick_photo(photos: &[PhotoSize]) -> Option<&PhotoSize> {
    let fitting = photos
        .iter()
        .filter(|p| p.file_size.is_none_or(|s| s <= MAX_FILE_BYTES))
        .max_by_key(|p| (u64::from(p.width) * u64::from(p.height), p.file_size.unwrap_or(0)));
    fitting.or_else(|| photos.iter().max_by_key(|p| u64::from(p.width) * u64::from(p.height)))
}

fn parse_caption_flags(raw: &str) -> (bool, bool, String) {
    let trimmed = raw.trim();
    let mut force_receipt = false;
    let mut force_doc = false;
    let mut rest = trimmed;

    if let Some(after) = strip_tag_prefix(rest, &["/receipt", "#receipt"]) {
        force_receipt = true;
        rest = after;
    } else if let Some(after) = strip_tag_prefix(rest, &["/doc", "#doc"]) {
        force_doc = true;
        rest = after;
    }

    (force_receipt, force_doc, clean(rest, 2000))
}

fn strip_tag_prefix<'a>(s: &'a str, prefixes: &[&str]) -> Option<&'a str> {
    let lower = s.to_ascii_lowercase();
    for p in prefixes {
        if let Some(tail) = lower.strip_prefix(p) {
            if tail.is_empty() || tail.starts_with(char::is_whitespace) {
                return Some(s[p.len()..].trim_start());
            }
        }
    }
    None
}

fn ensure_ext(filename: &str, media: &str, is_photo: bool, ordinal: usize) -> String {
    let ext = match media {
        "image/jpeg" => "jpg",
        "image/png" => "png",
        "image/tiff" => "tif",
        "application/pdf" => "pdf",
        "text/markdown" => "md",
        "text/plain" => "txt",
        _ => return filename.to_owned(),
    };
    if is_photo {
        let stem = filename.rsplit_once('.').map_or(filename, |(s, _)| s);
        let stem = if stem.is_empty() { format!("photo_{ordinal}") } else { stem.to_owned() };
        return format!("{stem}.{ext}");
    }
    if filename.contains('.') { filename.to_owned() } else { format!("{filename}.{ext}") }
}

fn attach_note(lib: &Library, doc_id: &str, note: &str, idem_key: &str) {
    if note.trim().is_empty() {
        return;
    }
    let _ = catalog::add_note(
        lib,
        AddNoteRequest {
            document_id: doc_id.to_owned(),
            body: note.to_owned(),
            mutation_id: format!("tg-note:{idem_key}"),
        },
    );
}

enum Outcome {
    Imported(String),
    Receipt(String),
    Duplicate,
    Failed(String),
}

fn handled(lib: &Library, update_id: i64, file_unique_id: &str) -> R<bool> {
    lib.read(|c| {
        Ok(c.query_row(
            "SELECT EXISTS (SELECT 1 FROM telegram_item WHERE library_id = ?1 AND update_id = ?2 AND file_unique_id = ?3)",
            (lib.id(), update_id, file_unique_id),
            |r| r.get(0),
        )?)
    })
}

fn record_all(
    lib: &Library,
    items: &[&PendingAttachment],
    sender: &str,
    caption: &str,
    received_at: Option<i64>,
    outcome: Outcome,
) -> R<()> {
    let (kind, doc_id, reason): (&str, Option<&str>, Option<&str>) = match &outcome {
        Outcome::Imported(id) => ("imported", Some(id.as_str()), None),
        Outcome::Receipt(id) => ("receipt", Some(id.as_str()), None),
        Outcome::Duplicate => ("duplicate", None, None),
        Outcome::Failed(why) => ("failed", None, Some(why.as_str())),
    };
    let now = now_ms();
    let cap = (!caption.is_empty()).then_some(caption);
    lib.write(|tx| {
        for att in items {
            tx.execute(
                "INSERT OR IGNORE INTO telegram_item
                   (library_id, update_id, file_unique_id, outcome, document_id, filename, sender, caption, received_at, reason, handled_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
                (
                    lib.id(),
                    att.update_id,
                    &att.file_unique_id,
                    kind,
                    doc_id,
                    &att.filename,
                    sender,
                    cap,
                    received_at,
                    reason,
                    now,
                ),
            )?;
        }
        Ok(())
    })
}

struct TempDirGuard {
    dir: PathBuf,
}

impl TempDirGuard {
    fn create(lib_id: &str, unit_key: &str) -> R<Self> {
        let dir = std::env::temp_dir().join("folio-telegram").join(lib_id).join(unit_key);
        fs::create_dir_all(&dir)?;
        Ok(Self { dir })
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.dir);
        self.dir.ancestors().skip(1).take(2).for_each(|d| drop(fs::remove_dir(d)));
    }
}

// ---------------------------------------------------------------------------------------
// Validation & text helpers
// ---------------------------------------------------------------------------------------

fn bot_token_ok(t: &str) -> bool {
    let Some((id, secret)) = t.split_once(':') else { return false };
    (6..=15).contains(&id.len())
        && id.bytes().all(|b| b.is_ascii_digit())
        && (20..=128).contains(&secret.len())
        && secret.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn generate_pair_code() -> String {
    let id = uuid::Uuid::new_v4();
    let bytes = id.as_bytes();
    let mut code = String::with_capacity(9);
    for (i, &b) in bytes.iter().take(8).enumerate() {
        if i == 4 {
            code.push('-');
        }
        code.push(PAIR_ALPHABET[(b as usize) % PAIR_ALPHABET.len()] as char);
    }
    code
}

fn matches_start_code(text: &str, expected: &str) -> bool {
    let mut parts = text.split_whitespace();
    let Some(cmd) = parts.next() else { return false };
    let base = cmd.split('@').next().unwrap_or(cmd);
    if !base.eq_ignore_ascii_case("/start") {
        return false;
    }
    let Some(arg) = parts.next() else { return false };
    parts.next().is_none() && arg.eq_ignore_ascii_case(expected)
}

fn sender_label(u: &User) -> String {
    if let Some(handle) = u.username.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        return format!("@{}", clean(handle.trim_start_matches('@'), 64));
    }
    let full = match &u.last_name {
        Some(last) if !last.trim().is_empty() => format!("{} {}", u.first_name, last),
        _ => u.first_name.clone(),
    };
    let cleaned = clean(&full, 80);
    if cleaned.is_empty() { format!("user {}", u.id) } else { cleaned }
}

fn connect_error(f: Fail) -> FolioError {
    match f {
        Fail::Unauthorized => FolioError::Invalid("Telegram rejected this bot token; check it in @BotFather".into()),
        Fail::Conflict(m) | Fail::Bad(m) => FolioError::Invalid(m),
        Fail::Later(m) => FolioError::Io(m),
    }
}

/// Untrusted text for storage and display: no control chars and no bidi overrides.
fn clean(s: &str, max: usize) -> String {
    let shown = |c: &char| {
        !c.is_control() && !matches!(c, '\u{200e}' | '\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
    };
    s.chars().filter(shown).take(max).collect::<String>().trim().to_owned()
}

fn safe_filename(name: &str) -> String {
    let base = name.rsplit(['/', '\\']).next().unwrap_or_default();
    let cleaned: String = base
        .chars()
        .map(|c| if c.is_control() || r#"<>:"/\|?*"#.contains(c) { '_' } else { c })
        .collect();
    let cleaned = cleaned.trim().trim_end_matches(['.', ' ']).to_owned();
    let (stem, ext) = match cleaned.rsplit_once('.') {
        Some((s, e)) if !s.is_empty() && !e.is_empty() && e.len() <= 8 => (s, e),
        _ => (cleaned.as_str(), ""),
    };
    let stem: String = stem.chars().take(120).collect();
    let stem = if stem.trim().is_empty() { "document".to_owned() } else { stem };
    let device = stem.split('.').next().unwrap_or_default().trim().to_uppercase();
    let reserved = matches!(device.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || (device.len() == 4 && (device.starts_with("COM") || device.starts_with("LPT")) && device.as_bytes()[3].is_ascii_digit());
    let stem = if reserved { format!("_{stem}") } else { stem };
    if ext.is_empty() { stem } else { format!("{stem}.{ext}") }
}

// ---------------------------------------------------------------------------------------
// Credential store
// ---------------------------------------------------------------------------------------

fn vault_error(_: keyring::Error) -> FolioError {
    FolioError::Io("the system credential store refused the request".into())
}

static VAULT: Mutex<()> = Mutex::new(());

fn vault_put(service: &str, key: &str, token: &str) -> R<()> {
    let _one = lock(&VAULT);
    let entry = keyring::Entry::new(service, key).map_err(vault_error)?;
    entry.set_password(token).map_err(vault_error)
}

fn vault_get(service: &str, key: &str) -> R<Option<String>> {
    let _one = lock(&VAULT);
    let entry = keyring::Entry::new(service, key).map_err(vault_error)?;
    match entry.get_password() {
        Ok(token) => Ok(Some(token)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(e) => Err(vault_error(e)),
    }
}

fn vault_delete(service: &str, key: &str) -> R<()> {
    let _one = lock(&VAULT);
    let entry = keyring::Entry::new(service, key).map_err(vault_error)?;
    match entry.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(e) => Err(vault_error(e)),
    }
}

#[cfg(test)]
mod tests;
