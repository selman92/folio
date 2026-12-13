//! Mail intake: after the user connects a mailbox (`Mail::connect`, behind the host's own
//! confirmation), each check finds the mail added since the last one and imports PDF
//! attachments, and images if chosen, into the Inbox through `import::import_batch`, exactly
//! like a file dropped into the watch folder. Two ways in: the address and an app password over
//! IMAP (`imap`, the default), or Gmail's API with the user's own OAuth client and Google's
//! consent page (`google`, read-only by Google's scope). The ledger (`mail_item`) makes every
//! attachment import once across restarts, history replays and UIDVALIDITY changes, and keeps
//! where each document came from (`source`).
//!
//! Trust (plan §04): the app password, refresh token and client secret live in the OS
//! credential store only and the access token in memory only; none reaches SQLite, settings,
//! backups, events, logs, error text or the webview. Turning the intake on is `connect` only; `set_options` (filters) cannot
//! enable it, change the account or the endpoints, which are constants (`google`). Google's
//! answers are untrusted: IDs must match narrow alphabets before they go into a URL path,
//! sizes are bounded before and while downloading, text is cleaned and bounded, and the bytes
//! must sniff as a PDF or image before they go through import and the isolated extraction
//! worker like any other file.
// ponytail: polling every few minutes, one mailbox per library, PDFs and images only; Gmail
// push (Pub/Sub) if latency matters, office formats once import extracts them.

mod google;
mod imap;

use std::collections::HashSet;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, MutexGuard, TryLockError};
use std::time::{Duration, Instant};

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_PAD_INDIFFERENT;
use mail_parser::{DecodeProblems, MessageParser};
use rusqlite::{Connection, OptionalExtension};
use serde::{Deserialize, Serialize};

pub use google::{Google, SCOPE};
use google::{Client, Fail, Loopback, MAX_JSON, parse, pkce};
use imap::Fetched;

use crate::contract::{
    ConnectMailRequest, DuplicatePolicy, FolioEvent, ImportBatchRequest, MailMethod, MailOptions, MailProgress, MailSource,
    MailState, MailStatus, PastMailRequest, PastMailResult, PastMailStop,
};
use crate::db::{Library, new_id, now_ms};
use crate::error::FolioError;
use crate::import;

/// The OS credential store's service name for Folio's mail sign-ins (app passwords and Gmail
/// refresh tokens).
pub const CREDENTIAL_SERVICE: &str = "app.folio.desktop/gmail";
/// How often the host checks for new mail.
pub const CHECK_INTERVAL: Duration = Duration::from_secs(5 * 60);
/// How long the consent page may take before connecting gives up.
const CONSENT_TIMEOUT: Duration = Duration::from_secs(5 * 60);
/// Gmail delivers messages up to 50 MB; nothing larger is ever an attachment there.
pub const MAX_ATTACHMENT_BYTES: u64 = 50 << 20;
/// Images smaller than this are signatures, logos and tracking pixels.
pub const MIN_IMAGE_BYTES: u64 = 20 << 10;
const MAX_BACKFILL_DAYS: u32 = 90;
/// Messages listed by one backfill or expired-history recovery.
const MAX_LISTED: usize = 500;
const MAX_HISTORY_PAGES: usize = 50;
const MAX_PARTS: usize = 100;
const MAX_BACKOFF_MS: i64 = 60 * 60 * 1000;
/// The ledger's part key for a message's single-part body, and for a message Folio could not read.
const ROOT_PART: &str = "-";
const UNREADABLE: &str = "!";
/// IMAP: the header fields fetched for every new message (a single-part message's own
/// Content-* fields describe its one part), and the most of them, and of a part's MIME header,
/// that is read.
const HEADER_FIELDS: &str = "MESSAGE-ID DATE FROM SUBJECT CONTENT-TYPE CONTENT-DISPOSITION CONTENT-TRANSFER-ENCODING CONTENT-ID";
const MAX_HEADER: usize = 64 << 10;
const MAX_MIME: usize = 16 << 10;
/// IMAP: a message's structure and header fields.
const MAX_META: usize = 1 << 20;
/// `importPastMail`: the most documents one run may import, and the longest period in days.
const MAX_PAST_CAP: u32 = 5000;
const MAX_PAST_DAYS: u32 = 3650;
/// How often a run's progress is sent at most (it is stored for `progress` after every message).
const PROGRESS_EVERY: Duration = Duration::from_millis(250);

type R<T> = Result<T, FolioError>;

/// The intake for the open library. The host owns one; tests point one at a fake Google.
pub struct Mail {
    google: Google,
    service: String,
    access: Mutex<Option<Access>>,
    /// One check at a time (the timer, "Check now" and a past-mail run).
    busy: Mutex<()>,
    /// The running mail import, or the last one since Folio started (`getMailProgress`).
    // ponytail: one Mail per host, so per open library only by luck; key it by library if
    // switching libraries mid-run ever matters.
    progress: Mutex<Option<MailProgress>>,
    /// The Stop button: set only while a past-mail run goes, cleared when it ends (both under
    /// `progress`'s lock).
    stop: AtomicBool,
    /// Tests: every IMAP connection goes to a local plain-TCP fake on this port instead.
    #[cfg(any(test, debug_assertions))]
    imap_fake: Option<u16>,
}

/// An access token for one stored connection, memory only.
struct Access {
    key: String,
    token: String,
    until: Instant,
}

/// What the credential store holds for one connection: Google's tokens, or the app password.
#[derive(Default, Serialize, Deserialize)]
#[serde(default)]
struct Secret {
    refresh_token: String,
    client_secret: String,
    password: String,
}

struct Account {
    state: String,
    /// `google` or `password` (`MailMethod`).
    method: String,
    client_id: String,
    address: String,
    /// IMAP: the mail server, port 993.
    server: Option<String>,
    key: String,
    history_id: String,
    /// IMAP: the folder the UID cursor belongs to, its UIDVALIDITY, and the first UID not seen.
    folder: Option<String>,
    uid_validity: Option<i64>,
    uid_next: Option<i64>,
    backfill_after: Option<i64>,
    connected_at: i64,
    last_check_at: Option<i64>,
    failures: i64,
    retry_at: Option<i64>,
}

/// Why a check stopped.
enum Stop {
    /// Google or the mail server.
    Remote(Fail),
    Library(FolioError),
}

impl From<Fail> for Stop {
    fn from(f: Fail) -> Self {
        Self::Remote(f)
    }
}

/// Where the next check starts.
enum Cursor {
    /// Gmail's history ID.
    History(String),
    /// IMAP: the folder, its UIDVALIDITY, and the first UID not yet seen.
    Uids(String, i64, i64),
}

impl From<FolioError> for Stop {
    fn from(e: FolioError) -> Self {
        Self::Library(e)
    }
}

/// What one pass did with attachments, the most documents it may import (`None`: no limit,
/// as for new mail), and the Stop button (past mail only).
#[derive(Default)]
struct Tally<'a> {
    imported: u32,
    duplicates: u32,
    failed: u32,
    cap: Option<u32>,
    stop: Option<&'a AtomicBool>,
}

impl Tally<'_> {
    fn stopping(&self) -> bool {
        self.stop.is_some_and(|s| s.load(Ordering::SeqCst))
    }

    /// No more downloads: the cap is reached, or Stop was pressed.
    fn full(&self) -> bool {
        self.stopping() || self.cap.is_some_and(|cap| self.imported >= cap)
    }

    fn count(&mut self, outcome: &Outcome) {
        match outcome {
            Outcome::Imported(_) => self.imported += 1,
            Outcome::Duplicate => self.duplicates += 1,
            Outcome::Failed(_) => self.failed += 1,
            Outcome::Message => {}
        }
    }
}

/// One run (a past-mail import, or a new-mail check) as it goes: its attachments, the
/// messages it looked at, passed over and will look at, and why it stopped (`None` while going).
struct Run<'a> {
    tally: Tally<'a>,
    past: bool,
    started_at: i64,
    messages: u32,
    earlier: u32,
    total: Option<u32>,
    bound: u32,
    stopped: Option<PastMailStop>,
    /// When progress was last sent; `None` while it has not been shown.
    sent: Option<Instant>,
}

impl<'a> Run<'a> {
    fn new(tally: Tally<'a>, past: bool, bound: u32) -> Self {
        Self { tally, past, started_at: now_ms(), messages: 0, earlier: 0, total: None, bound, stopped: None, sent: None }
    }

    /// Before the next message: whether to go on, else why not.
    fn go_on(&mut self) -> bool {
        if self.tally.stopping() {
            self.stopped = Some(PastMailStop::Stopped);
        } else if self.tally.full() {
            self.stopped = Some(PastMailStop::Cap);
        } else if self.messages >= self.bound {
            self.stopped = Some(PastMailStop::Bound);
        }
        self.stopped.is_none()
    }

    /// A message left unfinished (no more downloads): why the run ends there.
    fn cut(&mut self) {
        self.stopped = Some(if self.tally.stopping() { PastMailStop::Stopped } else { PastMailStop::Cap });
    }

    /// The emails this run will look at: those not handled before, at most `bound`.
    fn set_total(&mut self, fresh: usize) {
        self.total = Some(u32::try_from(fresh).unwrap_or(u32::MAX).min(self.bound));
    }

    fn progress(&self, running: bool, error: Option<String>) -> MailProgress {
        MailProgress {
            started_at: self.started_at,
            past: self.past,
            running,
            imported: self.tally.imported,
            duplicates: self.tally.duplicates,
            failed: self.tally.failed,
            cap: self.tally.cap,
            messages: self.messages,
            total: self.total,
            earlier: self.earlier,
            stopped: if running { None } else { self.stopped },
            error,
        }
    }
}

/// Why a check or run stopped early, for the status and the progress (never server text for
/// a refused login: `imap` words those itself).
fn why(stop: &Stop) -> String {
    match stop {
        Stop::Remote(Fail::Later(m) | Fail::Bad(m) | Fail::Revoked(m)) => m.clone(),
        Stop::Remote(_) => "Gmail did not answer as expected".into(),
        Stop::Library(e) => format!("could not import into the library ({})", e.class()),
    }
}

/// The most messages one past-mail run looks at (passing over handled ones does not count).
// ponytail: twenty messages per wanted document, 1,000 to 20,000; a cap that is never reached
// cannot walk a huge mailbox in one go, and running again continues from the ledger.
fn past_bound(cap: u32) -> u32 {
    cap.saturating_mul(20).clamp(1_000, 20_000)
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

impl Mail {
    /// `service` names the credential-store entries; the host passes `CREDENTIAL_SERVICE`.
    pub fn new(google: Google, service: &str) -> Self {
        Self {
            google,
            service: service.into(),
            access: Mutex::default(),
            busy: Mutex::default(),
            progress: Mutex::default(),
            stop: AtomicBool::new(false),
            #[cfg(any(test, debug_assertions))]
            imap_fake: None,
        }
    }

    /// Sends every IMAP connection to a local fake at `127.0.0.1:port`, without TLS. Tests
    /// only; not in release builds, and the host never calls it.
    #[cfg(any(test, debug_assertions))]
    #[doc(hidden)]
    pub fn with_fake_imap(mut self, port: u16) -> Self {
        self.imap_fake = Some(port);
        self
    }

    // -----------------------------------------------------------------------------------
    // Commands
    // -----------------------------------------------------------------------------------

    /// `connectMail`. With an app password: signs in to the mail server and opens the watched
    /// folder once. With Google: `open` shows the consent URL in the default browser, and this
    /// blocks until the browser answers on the loopback port, or `CONSENT_TIMEOUT`. On success
    /// the mailbox's current position becomes the starting point: older mail is imported only
    /// for `backfill_days`.
    pub fn connect(&self, lib: &Library, req: ConnectMailRequest, open: impl FnOnce(&str) -> R<()>) -> R<MailStatus> {
        if req.backfill_days > MAX_BACKFILL_DAYS {
            return Err(FolioError::Invalid(format!("import at most the last {MAX_BACKFILL_DAYS} days")));
        }
        if req.method == MailMethod::Password {
            return self.connect_password(lib, &req);
        }
        let client_id = req.client_id.trim();
        let client_secret = req.client_secret.trim();
        let id_ok = client_id.len() <= 200
            && client_id.ends_with(".apps.googleusercontent.com")
            && client_id.bytes().all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b));
        if !id_ok {
            return Err(FolioError::Invalid("that is not a Google OAuth client ID (…apps.googleusercontent.com)".into()));
        }
        if client_secret.len() > 200 || !client_secret.bytes().all(|b| b.is_ascii_graphic()) {
            return Err(FolioError::Invalid("that is not a Google OAuth client secret".into()));
        }

        let loopback = Loopback::bind()?;
        let redirect = loopback.redirect.clone();
        let (verifier, challenge) = pkce();
        let state = uuid::Uuid::new_v4().simple().to_string();
        open(&self.google.consent_url(client_id, &redirect, &challenge, &state))?;
        let answer = loopback.wait(CONSENT_TIMEOUT)?;
        let code = consent_code(&answer, &state)?;

        let client = Client { id: client_id, secret: client_secret };
        let tokens = self.google.exchange(&client, &code, &verifier, &redirect).map_err(connect_error)?;
        let Some(refresh) = tokens.refresh else {
            return Err(FolioError::Invalid("Google did not grant lasting access; try connecting again".into()));
        };
        if !tokens.scope.split(' ').any(|s| s == SCOPE) {
            return Err(FolioError::Invalid("Gmail read access was not granted; tick the Gmail permission on Google's page".into()));
        }
        let profile = self.profile(&tokens.access).map_err(connect_error)?;

        let secret = Secret { refresh_token: refresh, client_secret: client_secret.into(), ..Secret::default() };
        let key = self.store(lib, &secret, req.backfill_days, |tx, key, backfill_after, now| {
            tx.execute(
                "INSERT OR REPLACE INTO mail_account
                   (library_id, state, client_id, address, credential_key, history_id, backfill_after, connected_at)
                 VALUES (?1, 'connected', ?2, ?3, ?4, ?5, ?6, ?7)",
                (lib.id(), client_id, &profile.0, key, &profile.1, backfill_after, now),
            )
        })?;
        *lock(&self.access) = Some(Access { key, token: tokens.access, until: expiry(tokens.expires_in) });
        status(lib)
    }

    /// The app-password route: signs in and opens the watched folder read-only, so a wrong
    /// password, server or folder fails here rather than in the background; the folder's
    /// position becomes the starting point.
    fn connect_password(&self, lib: &Library, req: &ConnectMailRequest) -> R<MailStatus> {
        let Some((address, server)) = password_target(req)? else { unreachable!("an app-password request") };
        let Some(password) = imap::app_password(&req.password) else {
            return Err(FolioError::Invalid("enter the app password (letters, digits and symbols, spaces are ignored)".into()));
        };
        let folder = folder_of(&lib.read(|c| options(c, lib.id()))?);
        let opened = self.dial(&server).and_then(|mut s| {
            s.login(&address, &password)?;
            let position = s.examine(&folder)?;
            s.logout();
            Ok(position)
        });
        let (validity, next) = opened.map_err(|f| match f {
            Fail::Later(m) => FolioError::Io(m),
            Fail::Revoked(m) | Fail::Bad(m) => FolioError::Invalid(m),
            Fail::Unauthorized | Fail::NotFound => FolioError::Invalid(imap::LOGIN_REFUSED.into()),
        })?;
        let secret = Secret { password, ..Secret::default() };
        self.store(lib, &secret, req.backfill_days, |tx, key, backfill_after, now| {
            tx.execute(
                "INSERT OR REPLACE INTO mail_account
                   (library_id, state, method, client_id, address, server, credential_key, history_id, folder, uid_validity,
                    uid_next, backfill_after, connected_at)
                 VALUES (?1, 'connected', 'password', '', ?2, ?3, ?4, '', ?5, ?6, ?7, ?8, ?9)",
                (lib.id(), &address, &server, key, &folder, validity, next, backfill_after, now),
            )
        })?;
        status(lib)
    }

    /// Puts `secret` in the credential store under a fresh key and the account row (`insert`)
    /// in the catalog, replacing an earlier connection and deleting its secret. Returns the key.
    fn store(
        &self,
        lib: &Library,
        secret: &Secret,
        backfill_days: u32,
        insert: impl FnOnce(&rusqlite::Transaction, &str, Option<i64>, i64) -> rusqlite::Result<usize>,
    ) -> R<String> {
        let key = new_id("mk");
        vault_put(&self.service, &key, secret)?;
        let now = now_ms();
        let backfill_after = (backfill_days > 0).then(|| now / 1000 - i64::from(backfill_days) * 86_400);
        let stored = lib.write(|tx| {
            let old: Option<String> = tx
                .query_row("SELECT credential_key FROM mail_account WHERE library_id = ?1", [lib.id()], |r| r.get(0))
                .optional()?;
            insert(tx, &key, backfill_after, now)?;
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
        Ok(key)
    }

    /// `disconnectMail`: revokes a Google token at Google (best effort), deletes the sign-in
    /// from the credential store and stops checking. Imported documents and the ledger stay.
    pub fn disconnect(&self, lib: &Library) -> R<MailStatus> {
        if let Some(acct) = lib.read(|c| account(c, lib.id()))? {
            // An app password is revoked in the account's settings; Folio only forgets it.
            if let Ok(Some(secret)) = vault_get(&self.service, &acct.key)
                && !secret.refresh_token.is_empty()
            {
                let _ = self.google.revoke(&secret.refresh_token);
            }
            vault_delete(&self.service, &acct.key)?;
            lib.write(|tx| Ok(tx.execute("DELETE FROM mail_account WHERE library_id = ?1", [lib.id()])?))?;
            *lock(&self.access) = None;
        }
        status(lib)
    }

    /// `checkMailNow`: one check whatever the timer says (a mailbox needing reconnection is
    /// not checked). Google's refusals are reported in the status, not as an error.
    pub fn check_now(&self, lib: &Library) -> R<MailStatus> {
        self.check(lib, true)?;
        status(lib)
    }

    /// The host's timer: one check when connected and the interval (or a back-off) has passed.
    pub fn check_if_due(&self, lib: &Library) -> R<()> {
        self.check(lib, false)
    }

    /// `importPastMail`: imports attachments from mail already in the mailbox, newest first,
    /// until `cap` documents, the end of the period, or `past_bound` messages. Same rules as
    /// new mail (options, sizes, read-only); handled mail is passed over, so running again or
    /// after an interruption continues where the ledger stands. The cursor for new mail stays.
    pub fn import_past(&self, lib: &Library, req: PastMailRequest) -> R<PastMailResult> {
        if !(1..=MAX_PAST_CAP).contains(&req.cap) {
            return Err(FolioError::Invalid(format!("import between 1 and {MAX_PAST_CAP} documents at a time")));
        }
        if req.days.is_some_and(|d| !(1..=MAX_PAST_DAYS).contains(&d)) {
            return Err(FolioError::Invalid("choose a period of 1 day to 10 years, or all mail".into()));
        }
        let _busy = lock(&self.busy);
        let acct = match lib.read(|c| account(c, lib.id()))? {
            None => return Err(FolioError::Conflict("connect a mailbox first".into())),
            Some(a) if a.state != "connected" => return Err(FolioError::Conflict("reconnect the mailbox first".into())),
            Some(a) => a,
        };
        let after = req.days.map(|d| now_ms() / 1000 - i64::from(d) * 86_400);
        let mut run = Run::new(Tally { cap: Some(req.cap), stop: Some(&self.stop), ..Tally::default() }, true, past_bound(req.cap));
        self.tick(lib, &mut run, true);
        let outcome = match acct.method.as_str() {
            "password" => self.past_imap(lib, &acct, after, &mut run),
            _ => self.past_gmail(lib, &acct, after, &mut run),
        };
        let stopped = match &outcome {
            Ok(()) => run.stopped.unwrap_or(PastMailStop::End),
            Err(_) => PastMailStop::Interrupted,
        };
        run.stopped = Some(stopped);
        let settled = self.settle(lib, &acct, outcome.as_ref().map(|()| None));
        self.finish(lib, &run, outcome.as_ref().err().map(why));
        settled?;
        if let Err(Stop::Library(e)) = outcome {
            return Err(e);
        }
        Ok(PastMailResult {
            imported: run.tally.imported,
            duplicates: run.tally.duplicates,
            failed: run.tally.failed,
            messages: run.messages,
            earlier: run.earlier,
            stopped,
            status: status(lib)?,
        })
    }

    /// `getMailProgress`: the running mail import, or the last one since Folio started.
    pub fn progress(&self) -> Option<MailProgress> {
        lock(&self.progress).clone()
    }

    /// `stopMailImport`: a running past-mail import stops before its next message or download
    /// (the ledger stays consistent; running again continues). Otherwise nothing happens.
    pub fn stop_import(&self) {
        let progress = lock(&self.progress);
        if progress.as_ref().is_some_and(|p| p.running && p.past) {
            self.stop.store(true, Ordering::SeqCst);
        }
    }

    /// Stores a run's progress (for `progress`) and sends it, at most every `PROGRESS_EVERY`
    /// unless `now`.
    fn tick(&self, lib: &Library, run: &mut Run, now: bool) {
        let p = run.progress(true, None);
        *lock(&self.progress) = Some(p.clone());
        if now || run.sent.is_none_or(|t| t.elapsed() >= PROGRESS_EVERY) {
            run.sent = Some(Instant::now());
            lib.emit(FolioEvent::MailProgress(p));
        }
    }

    /// After a message of a new-mail check: shown once it has downloaded anything.
    fn tick_new(&self, lib: &Library, run: &mut Run) {
        if run.tally.imported + run.tally.duplicates + run.tally.failed > 0 {
            let first = run.sent.is_none();
            self.tick(lib, run, first);
        }
    }

    /// A run's end, stored and sent; the Stop flag is cleared under the same lock that
    /// `stop_import` checks, so a late Stop cannot carry over to the next run.
    fn finish(&self, lib: &Library, run: &Run, error: Option<String>) {
        let p = run.progress(false, error);
        {
            let mut progress = lock(&self.progress);
            *progress = Some(p.clone());
            self.stop.store(false, Ordering::SeqCst);
        }
        lib.emit(FolioEvent::MailProgress(p));
    }

    /// The watched folder's mail since `after` (or all of it), newest UID first.
    fn past_imap(&self, lib: &Library, acct: &Account, after: Option<i64>, run: &mut Run) -> Result<(), Stop> {
        let opts = lib.read(|c| options(c, lib.id()))?;
        let folder = folder_of(&opts);
        let (mut s, validity, _) = self.open(acct, &folder)?;
        let mut uids = s.search(&after.map_or_else(|| "ALL".into(), imap::since))?;
        uids.sort_unstable_by(|a, b| b.cmp(a));
        uids.dedup();
        let origin = imap_origin(acct, &folder);
        // Handled mail is passed over without asking the server: what is left is the total.
        let mut fresh = Vec::new();
        for uid in uids {
            if handled(lib, &seen(validity, uid, &origin), "")? {
                run.earlier += 1;
            } else {
                fresh.push(uid);
            }
        }
        run.set_total(fresh.len());
        self.tick(lib, run, true);
        for uid in fresh {
            if !run.go_on() {
                break;
            }
            run.messages += 1;
            let done = self.imap_message(lib, &mut s, &opts, validity, uid, &origin, &mut run.tally)?;
            self.tick(lib, run, false);
            if !done {
                run.cut(); // more attachments in this very message
                break;
            }
        }
        s.logout();
        Ok(())
    }

    /// Gmail's messages with attachments since `after` (or all), newest first, as listed. The
    /// listing comes first, so the total is known before the first message.
    fn past_gmail(&self, lib: &Library, acct: &Account, after: Option<i64>, run: &mut Run) -> Result<(), Stop> {
        #[derive(Deserialize, Default)]
        #[serde(default, rename_all = "camelCase")]
        struct Page {
            messages: Vec<Ref>,
            next_page_token: Option<String>,
        }
        let opts = lib.read(|c| options(c, lib.id()))?;
        let label = match opts.label.as_str() {
            "" => None,
            name => Some(self.label_id(acct, name)?),
        };
        let q = after.map_or_else(|| "has:attachment".to_owned(), |t| format!("has:attachment after:{t}"));
        let mut token: Option<String> = None;
        let mut fresh = Vec::new();
        let mut more = true;
        for _ in 0..MAX_HISTORY_PAGES {
            let mut query = vec![("q", q.as_str()), ("maxResults", "500")];
            if let Some(t) = &token {
                query.push(("pageToken", t));
            }
            let page: Page = parse(&self.api(acct, "messages", &query, MAX_JSON)?)?;
            for id in page.messages.into_iter().map(|m| m.id).filter(|id| message_id(id)) {
                if handled(lib, &id, "")? {
                    run.earlier += 1;
                } else {
                    fresh.push(id);
                }
            }
            token = page.next_page_token.filter(|t| page_token(t));
            if token.is_none() {
                more = false;
                break;
            }
        }
        run.set_total(fresh.len());
        self.tick(lib, run, true);
        for id in fresh {
            if !run.go_on() {
                return Ok(());
            }
            run.messages += 1;
            let done = self.message(lib, acct, &id, &opts, label.as_deref(), &mut run.tally)?;
            self.tick(lib, run, false);
            if !done {
                run.cut();
                return Ok(());
            }
        }
        if more {
            // 25,000 listed, most of them handled before: as far as one run goes.
            run.stopped = Some(PastMailStop::Bound);
        }
        Ok(())
    }

    // -----------------------------------------------------------------------------------
    // Checking
    // -----------------------------------------------------------------------------------

    fn check(&self, lib: &Library, forced: bool) -> R<()> {
        // The timer does not wait behind a check or a past-mail run: it looks again next tick.
        let _busy = match self.busy.try_lock() {
            Ok(guard) => guard,
            Err(TryLockError::Poisoned(p)) => p.into_inner(),
            Err(TryLockError::WouldBlock) if !forced => return Ok(()),
            Err(TryLockError::WouldBlock) => lock(&self.busy),
        };
        let Some(acct) = lib.read(|c| account(c, lib.id()))? else { return Ok(()) };
        if acct.state != "connected" {
            return Ok(());
        }
        let now = now_ms();
        let interval = CHECK_INTERVAL.as_millis() as i64;
        if !forced && (acct.retry_at.is_some_and(|t| now < t) || acct.last_check_at.is_some_and(|t| now - t < interval)) {
            return Ok(());
        }

        let mut run = Run::new(Tally::default(), false, u32::MAX);
        let outcome = self.sync(lib, &acct, &mut run);
        let settled = self.settle(lib, &acct, outcome.as_ref().map(Some));
        if run.sent.is_some() {
            self.finish(lib, &run, outcome.as_ref().err().map(why));
        }
        settled?;
        match outcome {
            Err(Stop::Library(e)) => Err(e),
            _ => Ok(()),
        }
    }

    /// Writes how a check (with its new cursor) or a past-mail run (`None`: the cursor stays)
    /// ended: lasting refusals need reconnecting, other failures back off. Only while the same
    /// connection is stored: a disconnect or reconnect meanwhile wins.
    fn settle(&self, lib: &Library, acct: &Account, outcome: Result<Option<&Cursor>, &Stop>) -> R<()> {
        let now = now_ms();
        let backoff = (60_000_i64 << acct.failures.clamp(0, 10)).min(MAX_BACKOFF_MS);
        let (lib_id, key) = (lib.id(), &acct.key);
        lib.write(|tx| {
            match &outcome {
                Ok(None) => 0,
                Ok(Some(cursor)) => {
                    let (history, folder, validity, next) = match cursor {
                        Cursor::History(h) => (h.as_str(), None, None, None),
                        Cursor::Uids(f, v, n) => (acct.history_id.as_str(), Some(f.as_str()), Some(*v), Some(*n)),
                    };
                    tx.execute(
                        "UPDATE mail_account SET history_id = ?3, folder = ?5, uid_validity = ?6, uid_next = ?7, backfill_after = NULL,
                           last_check_at = ?4, last_error = NULL, failures = 0, retry_at = NULL
                         WHERE library_id = ?1 AND credential_key = ?2",
                        (lib_id, key, history, now, folder, validity, next),
                    )?
                }
                Err(Stop::Remote(Fail::Revoked(m))) => tx.execute(
                    "UPDATE mail_account SET state = 'needsReconnect', last_error = ?3 WHERE library_id = ?1 AND credential_key = ?2",
                    (lib_id, key, m),
                )?,
                Err(stop) => tx.execute(
                    "UPDATE mail_account SET failures = failures + 1, retry_at = ?3, last_error = ?4
                     WHERE library_id = ?1 AND credential_key = ?2",
                    (lib_id, key, now + backoff, why(stop)),
                )?,
            };
            Ok(())
        })?;
        if matches!(outcome, Err(Stop::Remote(Fail::Revoked(_)))) {
            *lock(&self.access) = None;
        }
        Ok(())
    }

    /// One pass: mail added since the cursor (plus a requested backfill), each message once.
    /// Returns the new cursor. Stops at the first error that a later check may not have; the
    /// cursor then stays, and the ledger skips what was already handled.
    fn sync(&self, lib: &Library, acct: &Account, run: &mut Run) -> Result<Cursor, Stop> {
        if acct.method == "password" {
            return self.sync_imap(lib, acct, run);
        }
        let opts = lib.read(|c| options(c, lib.id()))?;
        let label = match opts.label.as_str() {
            "" => None,
            name => Some(self.label_id(acct, name)?),
        };
        let mut ids = Vec::new();
        if let Some(after) = acct.backfill_after {
            ids = self.list(acct, after)?;
        }
        let cursor = match self.history(acct) {
            Ok((added, cursor)) => {
                ids.extend(added);
                cursor
            }
            Err(Fail::NotFound) => {
                // The cursor is older than the history Gmail keeps: list recent mail instead,
                // from a day before the last good check, at most 30 days back.
                let (_, cursor) = self.profile(&self.access(acct)?)?;
                let last = acct.last_check_at.unwrap_or(acct.connected_at) / 1000;
                ids.extend(self.list(acct, (last - 86_400).max(now_ms() / 1000 - 30 * 86_400))?);
                cursor
            }
            Err(f) => return Err(f.into()),
        };
        let mut seen = HashSet::new();
        ids.retain(|id| seen.insert(id.clone()));
        run.set_total(ids.len());
        for id in ids {
            run.messages += 1;
            self.message(lib, acct, &id, &opts, label.as_deref(), &mut run.tally)?;
            self.tick_new(lib, run);
        }
        Ok(Cursor::History(cursor))
    }

    /// Message IDs added since the stored cursor, oldest first, and the mailbox's new cursor.
    fn history(&self, acct: &Account) -> Result<(Vec<String>, String), Fail> {
        #[derive(Deserialize, Default)]
        #[serde(default, rename_all = "camelCase")]
        struct Page {
            history: Vec<Record>,
            next_page_token: Option<String>,
            history_id: String,
        }
        #[derive(Deserialize, Default)]
        #[serde(default, rename_all = "camelCase")]
        struct Record {
            messages_added: Vec<Added>,
        }
        #[derive(Deserialize, Default)]
        #[serde(default)]
        struct Added {
            message: Ref,
        }
        let mut ids = Vec::new();
        let mut token: Option<String> = None;
        for _ in 0..MAX_HISTORY_PAGES {
            let mut query = vec![("startHistoryId", acct.history_id.as_str()), ("historyTypes", "messageAdded"), ("maxResults", "500")];
            if let Some(t) = &token {
                query.push(("pageToken", t));
            }
            let page: Page = parse(&self.api(acct, "history", &query, MAX_JSON)?)?;
            if !history_id(&page.history_id) {
                return Err(Fail::Bad("Gmail's history answer was malformed".into()));
            }
            ids.extend(page.history.into_iter().flat_map(|r| r.messages_added).map(|a| a.message.id).filter(|id| message_id(id)));
            token = page.next_page_token.filter(|t| page_token(t));
            if token.is_none() {
                return Ok((ids, page.history_id));
            }
        }
        // ponytail: a mailbox that gained more than 25,000 messages since the last check is
        // read up to that; the rest are passed over. Raise the bound if it ever happens.
        let cursor = self.profile(&self.access(acct)?)?.1;
        Ok((ids, cursor))
    }

    /// IDs of messages with attachments received after `after` (seconds), oldest first.
    fn list(&self, acct: &Account, after: i64) -> Result<Vec<String>, Fail> {
        #[derive(Deserialize, Default)]
        #[serde(default, rename_all = "camelCase")]
        struct Page {
            messages: Vec<Ref>,
            next_page_token: Option<String>,
        }
        let q = format!("has:attachment after:{after}");
        let mut ids = Vec::new();
        let mut token: Option<String> = None;
        while ids.len() < MAX_LISTED {
            let mut query = vec![("q", q.as_str()), ("maxResults", "100")];
            if let Some(t) = &token {
                query.push(("pageToken", t));
            }
            let page: Page = parse(&self.api(acct, "messages", &query, MAX_JSON)?)?;
            ids.extend(page.messages.into_iter().map(|m| m.id).filter(|id| message_id(id)));
            token = page.next_page_token.filter(|t| page_token(t));
            if token.is_none() {
                break;
            }
        }
        ids.truncate(MAX_LISTED);
        ids.reverse();
        Ok(ids)
    }

    /// The ID of the Gmail label named `name` (any case).
    fn label_id(&self, acct: &Account, name: &str) -> Result<String, Fail> {
        #[derive(Deserialize, Default)]
        #[serde(default)]
        struct Labels {
            labels: Vec<Label>,
        }
        #[derive(Deserialize, Default)]
        #[serde(default)]
        struct Label {
            id: String,
            name: String,
        }
        let labels: Labels = parse(&self.api(acct, "labels", &[], MAX_JSON)?)?;
        labels
            .labels
            .into_iter()
            .find(|l| l.name.eq_ignore_ascii_case(name) && label_id(&l.id))
            .map(|l| l.id)
            .ok_or_else(|| Fail::Bad(format!("there is no Gmail label named {:?}", clean(name, 100))))
    }

    /// The mailbox address and current history ID.
    fn profile(&self, access: &str) -> Result<(String, String), Fail> {
        #[derive(Deserialize, Default)]
        #[serde(default, rename_all = "camelCase")]
        struct Profile {
            email_address: String,
            history_id: String,
        }
        let p: Profile = parse(&self.google.get(access, "profile", &[], 1 << 20)?)?;
        let address = clean(&p.email_address, 320);
        if address.is_empty() || !history_id(&p.history_id) {
            return Err(Fail::Bad("Gmail's profile answer was malformed".into()));
        }
        Ok((address, p.history_id))
    }

    /// Handles one message once: its wanted attachments go to the ledger and the Inbox.
    /// Returns false when `tally` filled up before every wanted attachment was handled: the
    /// message is then not marked handled, and a later run takes the rest.
    fn message(&self, lib: &Library, acct: &Account, id: &str, opts: &MailOptions, label: Option<&str>, tally: &mut Tally) -> Result<bool, Stop> {
        if handled(lib, id, "")? {
            return Ok(true);
        }
        let raw = match self.api(acct, &format!("messages/{id}"), &[("format", "full")], MAX_JSON) {
            Ok(raw) => Some(raw),
            Err(Fail::NotFound) => None, // deleted before Folio got to it
            Err(Fail::Bad(_)) => {
                record(lib, id, UNREADABLE, &Info::default(), &Outcome::Failed("Folio could not read this message".into()))?;
                None
            }
            Err(f) => return Err(f.into()),
        };
        let msg = match raw.map(|r| parse::<Message>(&r)) {
            Some(Ok(msg)) => Some(msg),
            Some(Err(_)) => {
                record(lib, id, UNREADABLE, &Info::default(), &Outcome::Failed("Folio could not read this message".into()))?;
                None
            }
            None => None,
        };
        if let Some(msg) = msg {
            let header = |name: &str| {
                msg.payload.headers.iter().find(|h| h.name.eq_ignore_ascii_case(name)).map_or("", |h| h.value.as_str())
            };
            let info = Info {
                sender: clean(header("From"), 320),
                subject: clean(header("Subject"), 500),
                received_at: msg.internal_date.parse().ok().filter(|t| *t > 0),
                filename: None,
            };
            if wanted(&msg.label_ids, label) && sender_ok(&address(&info.sender), &opts.senders) {
                let mut parts = Vec::new();
                collect(&msg.payload, opts.include_images, 0, &mut parts);
                for part in parts {
                    if handled(lib, id, &part.key)? {
                        continue;
                    }
                    if tally.full() {
                        return Ok(false);
                    }
                    let outcome = self.attachment(lib, acct, id, &part)?;
                    tally.count(&outcome);
                    record(lib, id, &part.key, &Info { filename: Some(part.filename.clone()), ..info.clone() }, &outcome)?;
                }
            }
        }
        record(lib, id, "", &Info::default(), &Outcome::Message)?;
        Ok(true)
    }

    /// Downloads one attachment and imports it. Google's lasting refusals and bad bytes are
    /// this attachment's failure; only "try later" and the library's own errors stop the check.
    fn attachment(&self, lib: &Library, acct: &Account, msg: &str, part: &Part) -> Result<Outcome, Stop> {
        let failed = |why: &str| Ok(Outcome::Failed(why.into()));
        if part.size > MAX_ATTACHMENT_BYTES {
            return failed("larger than 50 MB");
        }
        let data = match (&part.attachment_id, &part.data) {
            (Some(att), _) => {
                // Base64 text of at most MAX_ATTACHMENT_BYTES, plus the JSON around it.
                let limit = MAX_ATTACHMENT_BYTES / 3 * 4 + (64 << 10);
                match self.api(acct, &format!("messages/{msg}/attachments/{att}"), &[], limit) {
                    Ok(raw) => match parse::<Body>(&raw) {
                        Ok(body) => body.data.unwrap_or_default(),
                        Err(_) => return failed("Gmail's answer was malformed"),
                    },
                    Err(Fail::NotFound) => return failed("no longer in the mailbox"),
                    Err(Fail::Bad(m)) => return failed(&m),
                    Err(f) => return Err(f.into()),
                }
            }
            (None, Some(data)) => data.clone(),
            (None, None) => return failed("empty"),
        };
        let Ok(bytes) = URL_SAFE_PAD_INDIFFERENT.decode(data.trim()) else { return failed("could not be decoded") };
        let file = Attachment {
            slot: format!("{msg}-{}", part.key.replace('.', "_")),
            idempotency_key: format!("mail:{msg}:{}", part.key),
            origin: format!("gmail:{msg}/{}", part.filename),
            filename: &part.filename,
            image: part.image,
        };
        import_bytes(lib, &file, &bytes)
    }

    // -----------------------------------------------------------------------------------
    // IMAP (app password)
    // -----------------------------------------------------------------------------------

    /// One pass over the watched folder: UIDs from the cursor on (plus a requested backfill).
    /// After a UIDVALIDITY or folder change the old UIDs mean nothing: mail since a day before
    /// the last good check, at most 30 days back, is looked at again, and the ledger (keyed by
    /// Message-ID) skips what was already handled.
    // ponytail: one folder (INBOX, or the `label` option): mail a server-side filter moves past
    // the Inbox is not seen. Watching several folders needs a cursor per folder.
    fn sync_imap(&self, lib: &Library, acct: &Account, run: &mut Run) -> Result<Cursor, Stop> {
        let opts = lib.read(|c| options(c, lib.id()))?;
        let folder = folder_of(&opts);
        let (mut s, validity, next) = self.open(acct, &folder)?;

        let mut uids = Vec::new();
        if let Some(after) = acct.backfill_after {
            uids = s.search(&imap::since(after))?;
        }
        let from = acct.uid_next.unwrap_or(next);
        if acct.folder.as_deref() == Some(folder.as_str()) && acct.uid_validity == Some(validity) {
            // UIDNEXT moves whenever mail arrives: no search while it stands still.
            if next > from {
                uids.extend(s.search(&format!("UID {from}:*"))?.into_iter().filter(|u| i64::from(*u) >= from));
            }
        } else {
            let last = acct.last_check_at.unwrap_or(acct.connected_at) / 1000;
            uids.extend(s.search(&imap::since((last - 86_400).max(now_ms() / 1000 - 30 * 86_400)))?);
        }
        uids.sort_unstable();
        uids.dedup();
        // The newest, when a backfill or recovery finds more.
        let skip = uids.len().saturating_sub(MAX_LISTED);
        let origin = imap_origin(acct, &folder);
        let mut cursor = next;
        run.set_total(uids.len() - skip);
        for uid in uids.into_iter().skip(skip) {
            run.messages += 1;
            self.imap_message(lib, &mut s, &opts, validity, uid, &origin, &mut run.tally)?;
            self.tick_new(lib, run);
            cursor = cursor.max(i64::from(uid) + 1);
        }
        s.logout();
        Ok(Cursor::Uids(folder, validity, cursor))
    }

    /// Signs in with the stored app password and opens `folder` read-only: the session, the
    /// folder's UIDVALIDITY and its UIDNEXT.
    fn open(&self, acct: &Account, folder: &str) -> Result<(imap::Session, i64, i64), Stop> {
        let password = match vault_get(&self.service, &acct.key) {
            Ok(Some(s)) if !s.password.is_empty() => s.password,
            Ok(_) => return Err(Fail::Revoked("this computer's credential store no longer holds the app password".into()).into()),
            Err(_) => return Err(Fail::Later("the credential store is not available".into()).into()),
        };
        let mut s = self.dial(acct.server.as_deref().unwrap_or_default())?;
        s.login(&acct.address, &password)?;
        let (validity, next) = s.examine(folder)?;
        Ok((s, i64::from(validity), i64::from(next)))
    }

    /// Handles one message once: its wanted attachments go to the ledger and the Inbox. Only
    /// its structure, a few header fields, its attachments' MIME headers and the wanted
    /// attachments are downloaded; never the message text.
    ///
    /// Also marks the UID itself handled (`seen`), so a past-mail run passes over it without
    /// asking the server. Returns false when `tally` filled up first, like `message`.
    #[allow(clippy::too_many_arguments)]
    fn imap_message(
        &self,
        lib: &Library,
        s: &mut imap::Session,
        opts: &MailOptions,
        validity: i64,
        uid: u32,
        origin: &str,
        tally: &mut Tally,
    ) -> Result<bool, Stop> {
        let done = self.imap_parts(lib, s, opts, validity, uid, origin, tally)?;
        if done {
            record(lib, &seen(validity, uid, origin), "", &Info::default(), &Outcome::Message)?;
        }
        Ok(done)
    }

    #[allow(clippy::too_many_arguments)]
    fn imap_parts(
        &self,
        lib: &Library,
        s: &mut imap::Session,
        opts: &MailOptions,
        validity: i64,
        uid: u32,
        origin: &str,
        tally: &mut Tally,
    ) -> Result<bool, Stop> {
        let fallback = format!("uid:{validity}:{uid}");
        let items = format!("INTERNALDATE BODYSTRUCTURE BODY.PEEK[HEADER.FIELDS ({HEADER_FIELDS})]<0.{MAX_HEADER}>");
        let f = match s.fetch(uid, &items, MAX_META)? {
            Fetched::Gone => return Ok(true), // expunged before Folio got to it
            Fetched::TooLarge => {
                if !handled(lib, &fallback, "")? {
                    record(lib, &fallback, UNREADABLE, &Info::default(), &Outcome::Failed("Folio could not read this message".into()))?;
                    record(lib, &fallback, "", &Info::default(), &Outcome::Message)?;
                }
                return Ok(true);
            }
            Fetched::Items(f) => f,
        };
        let header = f.section("BODY[HEADER.FIELDS").unwrap_or_default();
        let parsed = MessageParser::new().parse_headers(header);
        let parsed = parsed.as_ref();
        // The same message keeps its Message-ID and Date when the server renumbers its UIDs.
        let key = parsed
            .and_then(|m| m.message_id())
            .map(|id| clean(&format!("<{id}>{}", parsed.and_then(|m| m.date()).map_or(String::new(), |d| format!(" {}", d.to_timestamp()))), 300))
            .filter(|k| k.len() > 2)
            .unwrap_or(fallback);
        if handled(lib, &key, "")? {
            return Ok(true);
        }
        let from = parsed.and_then(|m| m.from()).and_then(|l| l.first());
        let addr = from.and_then(|m| m.address()).unwrap_or_default();
        let sender = match from.and_then(|m| m.name()).map(str::trim) {
            Some(name) if !name.is_empty() => format!("{name} <{addr}>"),
            _ => addr.to_owned(),
        };
        let info = Info {
            sender: clean(&sender, 320),
            subject: clean(parsed.and_then(|m| m.subject()).unwrap_or_default(), 500),
            received_at: match f.get("INTERNALDATE") {
                Some(imap::Tok::Str(d)) => imap::internal_date(&String::from_utf8_lossy(d)),
                _ => None,
            },
            filename: None,
        };
        if sender_ok(&addr.to_lowercase(), &opts.senders) {
            let leaves = f.get("BODYSTRUCTURE").map(|b| imap::leaves(b, MAX_PARTS)).unwrap_or_default();
            let wanted: Vec<String> = leaves.iter().filter(|l| !l.root).map(|l| format!("BODY.PEEK[{}.MIME]<0.{MAX_MIME}>", l.section)).collect();
            let mimes = match wanted.is_empty() {
                true => None,
                false => match s.fetch(uid, &wanted.join(" "), wanted.len() * (MAX_MIME + 256) + (64 << 10))? {
                    Fetched::Items(m) => Some(m),
                    Fetched::Gone | Fetched::TooLarge => None,
                },
            };
            for leaf in &leaves {
                let mime = match leaf.root {
                    true => header,
                    false => match mimes.as_ref().and_then(|m| m.section(&format!("BODY[{}.MIME]", leaf.section))) {
                        Some(m) => m,
                        None => continue,
                    },
                };
                let Some((filename, image)) = pick(mime, leaf, opts.include_images) else { continue };
                if handled(lib, &key, &leaf.section)? {
                    continue;
                }
                if tally.full() {
                    return Ok(false);
                }
                let file = Attachment {
                    slot: format!("imap-{validity}-{uid}-{}", leaf.section.replace('.', "_")),
                    idempotency_key: format!("mail:{key}:{}", leaf.section),
                    origin: format!("{origin}{uid}/{filename}"),
                    filename: &filename,
                    image,
                };
                let outcome = Self::imap_attachment(lib, s, uid, leaf, mime, &file)?;
                tally.count(&outcome);
                record(lib, &key, &leaf.section, &Info { filename: Some(filename.clone()), ..info.clone() }, &outcome)?;
            }
        }
        record(lib, &key, "", &Info::default(), &Outcome::Message)?;
        Ok(true)
    }

    /// Downloads one attachment part (its declared size checked first, the read bounded) and
    /// imports it. Bad bytes are this attachment's failure; the connection's are the check's.
    fn imap_attachment(lib: &Library, s: &mut imap::Session, uid: u32, leaf: &imap::Leaf, mime: &[u8], file: &Attachment) -> Result<Outcome, Stop> {
        let failed = |why: &str| Ok(Outcome::Failed(why.into()));
        if decoded_size(leaf) > MAX_ATTACHMENT_BYTES {
            return failed("larger than 50 MB");
        }
        // Base64 of at most MAX_ATTACHMENT_BYTES with its line breaks, and one byte more to
        // tell a part that is larger than its structure said.
        let limit = (MAX_ATTACHMENT_BYTES / 3 * 4 / 76 * 78) as usize + (64 << 10);
        let body = match s.fetch(uid, &format!("BODY.PEEK[{}]<0.{}>", leaf.section, limit + 1), limit + (64 << 10))? {
            Fetched::Gone => return failed("no longer in the mailbox"),
            Fetched::TooLarge => return failed("larger than 50 MB"),
            Fetched::Items(f) => match f.section(&format!("BODY[{}]", leaf.section)) {
                Some(b) if b.len() <= limit => b.to_vec(),
                Some(_) => return failed("larger than 50 MB"),
                None => return failed("the mail server's answer was malformed"),
            },
        };
        // The part as a message of its own, its MIME header then its body, for the decoder.
        let mut raw = mime.to_vec();
        while !raw.ends_with(b"\r\n\r\n") && !raw.ends_with(b"\n\n") {
            raw.extend_from_slice(b"\r\n");
        }
        raw.extend_from_slice(&body);
        let Some(msg) = MessageParser::new().parse(&raw) else { return failed("could not be decoded") };
        let (bytes, problems) = msg.root_part().decoded_checked();
        if problems.contains(DecodeProblems::MALFORMED_TRANSFER_ENCODING) {
            return failed("could not be decoded");
        }
        import_bytes(lib, file, &bytes)
    }

    fn dial(&self, server: &str) -> Result<imap::Session, Fail> {
        #[cfg(any(test, debug_assertions))]
        if let Some(port) = self.imap_fake {
            return imap::Session::plain(port);
        }
        imap::Session::tls(server)
    }

    // -----------------------------------------------------------------------------------
    // Tokens
    // -----------------------------------------------------------------------------------

    /// A Gmail API call with this connection's access token, refreshed once if refused.
    fn api(&self, acct: &Account, path: &str, query: &[(&str, &str)], limit: u64) -> Result<Vec<u8>, Fail> {
        match self.google.get(&self.access(acct)?, path, query, limit) {
            Err(Fail::Unauthorized) => {
                *lock(&self.access) = None;
                match self.google.get(&self.access(acct)?, path, query, limit) {
                    Err(Fail::Unauthorized) => Err(Fail::Revoked("Google no longer accepts this Gmail connection".into())),
                    other => other,
                }
            }
            other => other,
        }
    }

    /// The cached access token, or a new one from the stored refresh token.
    fn access(&self, acct: &Account) -> Result<String, Fail> {
        let mut cache = lock(&self.access);
        if let Some(a) = cache.as_ref().filter(|a| a.key == acct.key && Instant::now() < a.until) {
            return Ok(a.token.clone());
        }
        let secret = match vault_get(&self.service, &acct.key) {
            Ok(Some(s)) => s,
            Ok(None) => return Err(Fail::Revoked("this computer's credential store no longer holds the Gmail sign-in".into())),
            Err(_) => return Err(Fail::Later("the credential store is not available".into())),
        };
        let tokens = self.google.refresh(&Client { id: &acct.client_id, secret: &secret.client_secret }, &secret.refresh_token)?;
        *cache = Some(Access { key: acct.key.clone(), token: tokens.access.clone(), until: expiry(tokens.expires_in) });
        Ok(tokens.access)
    }
}

/// One attachment on its way into the library.
struct Attachment<'a> {
    /// The temporary folder's name: by message and part, so a retry after a crash finds it.
    slot: String,
    idempotency_key: String,
    /// Where the bytes came from, kept as the import's original path.
    origin: String,
    /// Sanitised: the import's original filename.
    filename: &'a str,
    image: bool,
}

/// Imports one attachment's bytes into the Inbox: they must sniff as a PDF (or a supported
/// image when the part is one), then go through `import_batch` like a dropped file.
fn import_bytes(lib: &Library, file: &Attachment, bytes: &[u8]) -> Result<Outcome, Stop> {
    let failed = |why: &str| Ok(Outcome::Failed(why.into()));
    if bytes.is_empty() {
        return failed("empty");
    }
    if bytes.len() as u64 > MAX_ATTACHMENT_BYTES {
        return failed("larger than 50 MB");
    }
    let media = import::sniff(&bytes[..bytes.len().min(1024)], Path::new(file.filename));
    let fits = media == "application/pdf" || (file.image && matches!(media, "image/jpeg" | "image/png" | "image/tiff"));
    if !fits {
        return failed(if file.image { "not a PDF or a supported image" } else { "not a PDF" });
    }

    // Import reads files: the bytes go to a temporary folder outside the library (import
    // never reads from inside it), named by library, message and part so a retry after a
    // crash finds the same path, and are removed afterwards.
    let dir = std::env::temp_dir().join("folio-mail").join(lib.id()).join(&file.slot);
    std::fs::create_dir_all(&dir).map_err(FolioError::from)?;
    let path = dir.join(file.filename);
    let written = std::fs::write(&path, bytes).map_err(FolioError::from);
    let receipt = written.and_then(|()| {
        import::import_batch(
            lib,
            ImportBatchRequest {
                paths: vec![path.to_string_lossy().into_owned()],
                keep_subfolders: false,
                target_folder_id: None,
                on_duplicate: DuplicatePolicy::Skip,
                idempotency_key: file.idempotency_key.clone(),
            },
        )
    });
    let _ = std::fs::remove_dir_all(&dir);
    // And the library's and Folio's folders once empty (`remove_dir` refuses otherwise).
    dir.ancestors().skip(1).take(2).for_each(|d| drop(std::fs::remove_dir(d)));
    let receipt = receipt?;
    // The temporary path means nothing later; say where the bytes came from instead.
    lib.write(|tx| {
        tx.execute("UPDATE import_source SET original_path = ?2 WHERE batch_id = ?1", (&receipt.batch_id, &file.origin))?;
        Ok(())
    })?;
    Ok(match (receipt.document_ids.first(), receipt.duplicates.is_empty()) {
        (Some(doc), _) => Outcome::Imported(doc.clone()),
        (None, false) => Outcome::Duplicate,
        (None, true) => Outcome::Failed("could not be read".into()),
    })
}

/// Where an IMAP attachment came from, up to the UID: `imap:{server}/{folder}/`.
fn imap_origin(acct: &Account, folder: &str) -> String {
    format!("imap:{}/{folder}/", acct.server.as_deref().unwrap_or_default())
}

/// The ledger's marker for one UID of one folder (`origin`) handled under `validity`.
fn seen(validity: i64, uid: u32, origin: &str) -> String {
    format!("seen:{validity}:{uid}:{origin}")
}

/// The folder an app-password connection watches: the `label` option, else the Inbox.
fn folder_of(opts: &MailOptions) -> String {
    if opts.label.is_empty() { "INBOX".into() } else { opts.label.clone() }
}

/// A part's size once transfer-decoded, from its declared (encoded) size.
fn decoded_size(leaf: &imap::Leaf) -> u64 {
    if leaf.base64 { leaf.size / 4 * 3 } else { leaf.size }
}

/// Whether an IMAP part is a wanted attachment, from its MIME header: the same rules as
/// `collect` (a named PDF; a named, attached image of 20 KB or more when `images`). Returns
/// the sanitised filename and whether it is an image.
fn pick(mime: &[u8], leaf: &imap::Leaf, images: bool) -> Option<(String, bool)> {
    let parsed = MessageParser::new().parse_headers(mime)?;
    let part = parsed.root_part();
    let name = part.attachment_name().unwrap_or_default().trim();
    let media = part.content_type().map(|c| format!("{}/{}", c.ctype(), c.subtype().unwrap_or_default())).unwrap_or_default();
    let image = document_kind(name, &media)?;
    let inline = part.content_disposition().is_some_and(|d| d.is_inline()) || part.content_id().is_some();
    (!image || (images && !inline && decoded_size(leaf) >= MIN_IMAGE_BYTES)).then(|| (safe_filename(name), image))
}

/// For a named attachment: `Some(false)` for a PDF, `Some(true)` for a JPEG, PNG or TIFF
/// image, by extension or media type; `None` otherwise.
fn document_kind(name: &str, media: &str) -> Option<bool> {
    if name.is_empty() {
        return None;
    }
    let ext = Path::new(name).extension().map(|e| e.to_string_lossy().to_lowercase()).unwrap_or_default();
    let media = media.to_ascii_lowercase();
    if ext == "pdf" || media == "application/pdf" {
        Some(false)
    } else if matches!(ext.as_str(), "jpg" | "jpeg" | "png" | "tif" | "tiff") || matches!(media.as_str(), "image/jpeg" | "image/png" | "image/tiff") {
        Some(true)
    } else {
        None
    }
}

/// For an app-password request: the validated address to sign in with and the mail server it
/// will connect to (port 993), derived from the address for providers Folio knows, else the
/// one given. `None` for the Google route. The host names both in its confirmation.
pub fn password_target(req: &ConnectMailRequest) -> R<Option<(String, String)>> {
    if req.method != MailMethod::Password {
        return Ok(None);
    }
    let Some(address) = imap::login_address(&req.address) else {
        return Err(FolioError::Invalid("that is not an email address".into()));
    };
    let domain = address.rsplit_once('@').map(|(_, d)| d).unwrap_or_default();
    let server = match (req.server.trim(), imap::known_server(domain)) {
        ("", Some(known)) => known.to_owned(),
        ("", None) if imap::microsoft(domain) => {
            return Err(FolioError::Invalid(
                "Outlook.com and Hotmail no longer let apps sign in with a password, so Folio cannot connect to this mailbox".into(),
            ));
        }
        ("", None) => return Err(FolioError::Invalid("enter your provider's mail (IMAP) server, such as imap.example.com".into())),
        (given, _) => imap::hostname(given)
            .ok_or_else(|| FolioError::Invalid("that is not a mail server name (such as imap.example.com, without a port)".into()))?,
    };
    Ok(Some((address, server)))
}

/// When to refresh: a minute before Google says the token expires, within 1 to 60 minutes.
fn expiry(expires_in: u64) -> Instant {
    Instant::now() + Duration::from_secs(expires_in.saturating_sub(60).clamp(60, 3600))
}

fn connect_error(f: Fail) -> FolioError {
    match f {
        Fail::Later(m) => FolioError::Io(m),
        Fail::Revoked(m) | Fail::Bad(m) => FolioError::Invalid(m),
        Fail::Unauthorized | Fail::NotFound => FolioError::Invalid("Google did not accept the new connection".into()),
    }
}

/// The authorization code from the browser's answer, if it answers this sign-in.
fn consent_code(answer: &[(String, String)], state: &str) -> R<String> {
    let get = |k: &str| answer.iter().find(|(key, _)| key == k).map(|(_, v)| v.as_str());
    if get("state") != Some(state) {
        return Err(FolioError::Invalid("the browser's answer did not belong to this sign-in; try connecting again".into()));
    }
    match (get("error"), get("code")) {
        (Some("access_denied"), _) => Err(FolioError::Conflict("access was declined on Google's page".into())),
        (Some(e), _) => Err(FolioError::Invalid(format!("Google reported an error: {}", clean(e, 64)))),
        (None, Some(code)) if !code.is_empty() && code.len() <= 2048 && code.bytes().all(|b| b.is_ascii_graphic()) => Ok(code.into()),
        _ => Err(FolioError::Invalid("the browser's answer held no authorization code".into())),
    }
}

// ---------------------------------------------------------------------------
// Status, options, provenance
// ---------------------------------------------------------------------------

/// `getMailStatus`.
pub fn status(lib: &Library) -> R<MailStatus> {
    lib.read(|c| {
        let row = c
            .query_row(
                "SELECT state, address, client_id, last_check_at, last_error, method, server FROM mail_account WHERE library_id = ?1",
                [lib.id()],
                |r| Ok((r.get::<_, String>(0)?, r.get(1)?, r.get::<_, String>(2)?, r.get(3)?, r.get(4)?, r.get::<_, String>(5)?, r.get(6)?)),
            )
            .optional()?;
        let (imported, duplicates, failed) = c.query_row(
            "SELECT count(*) FILTER (WHERE outcome = 'imported'), count(*) FILTER (WHERE outcome = 'duplicate'),
                    count(*) FILTER (WHERE outcome = 'failed')
             FROM mail_item WHERE library_id = ?1",
            [lib.id()],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )?;
        let options = options(c, lib.id())?;
        Ok(match row {
            None => MailStatus {
                state: MailState::Off,
                address: None,
                client_id: None,
                last_check_at: None,
                last_error: None,
                imported,
                duplicates,
                failed,
                options,
                method: None,
                server: None,
            },
            Some((state, address, client_id, last_check_at, last_error, method, server)) => MailStatus {
                state: if state == "connected" { MailState::Connected } else { MailState::NeedsReconnect },
                address: Some(address),
                client_id: (!client_id.is_empty()).then_some(client_id),
                last_check_at,
                last_error,
                imported,
                duplicates,
                failed,
                options,
                method: Some(if method == "password" { MailMethod::Password } else { MailMethod::Google }),
                server,
            },
        })
    })
}

/// `setMailOptions`: validates and stores the filters; returns the new status.
pub fn set_options(lib: &Library, opts: MailOptions) -> R<MailStatus> {
    let mut senders: Vec<String> = Vec::new();
    for s in &opts.senders {
        let s = s.trim().trim_start_matches('@').to_lowercase();
        if s.is_empty() {
            continue;
        }
        if s.len() > 254 || !s.contains('.') || s.chars().any(|c| c.is_whitespace() || c.is_control() || "<>\"(),;:[]\\".contains(c)) {
            return Err(FolioError::Invalid(format!("{:?} is not an email address or domain", clean(&s, 80))));
        }
        if !senders.contains(&s) {
            senders.push(s);
        }
    }
    if senders.len() > 50 {
        return Err(FolioError::Invalid("list at most 50 senders".into()));
    }
    let label = opts.label.trim();
    if label.chars().count() > 225 || label.chars().any(char::is_control) {
        return Err(FolioError::Invalid("that is not a folder or Gmail label name".into()));
    }
    lib.write(|tx| {
        tx.execute(
            "INSERT OR REPLACE INTO mail_options (library_id, include_images, senders, label) VALUES (?1, ?2, ?3, ?4)",
            (lib.id(), opts.include_images, serde_json::to_string(&senders)?, label),
        )?;
        Ok(())
    })?;
    status(lib)
}

/// `getMailSource`: the message a document was imported from, if any.
pub fn source(lib: &Library, document_id: &str) -> R<Option<MailSource>> {
    lib.read(|c| {
        Ok(c.query_row(
            "SELECT coalesce(sender, ''), coalesce(subject, ''), received_at, message_id FROM mail_item
             WHERE library_id = ?1 AND document_id = ?2 AND outcome = 'imported' ORDER BY handled_at LIMIT 1",
            (lib.id(), document_id),
            |r| Ok(MailSource { sender: r.get(0)?, subject: r.get(1)?, received_at: r.get(2)?, message_id: r.get(3)? }),
        )
        .optional()?)
    })
}

fn account(c: &Connection, lib_id: &str) -> R<Option<Account>> {
    Ok(c.query_row(
        "SELECT state, client_id, credential_key, history_id, backfill_after, connected_at, last_check_at, failures, retry_at,
                method, address, server, folder, uid_validity, uid_next
         FROM mail_account WHERE library_id = ?1",
        [lib_id],
        |r| {
            Ok(Account {
                state: r.get(0)?,
                client_id: r.get(1)?,
                key: r.get(2)?,
                history_id: r.get(3)?,
                backfill_after: r.get(4)?,
                connected_at: r.get(5)?,
                last_check_at: r.get(6)?,
                failures: r.get(7)?,
                retry_at: r.get(8)?,
                method: r.get(9)?,
                address: r.get(10)?,
                server: r.get(11)?,
                folder: r.get(12)?,
                uid_validity: r.get(13)?,
                uid_next: r.get(14)?,
            })
        },
    )
    .optional()?)
}

fn options(c: &Connection, lib_id: &str) -> R<MailOptions> {
    let row: Option<(bool, String, String)> = c
        .query_row("SELECT include_images, senders, label FROM mail_options WHERE library_id = ?1", [lib_id], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?))
        })
        .optional()?;
    Ok(match row {
        None => MailOptions::default(),
        Some((include_images, senders, label)) => MailOptions { include_images, senders: serde_json::from_str(&senders)?, label },
    })
}

// ---------------------------------------------------------------------------
// Ledger
// ---------------------------------------------------------------------------

#[derive(Clone, Default)]
struct Info {
    sender: String,
    subject: String,
    received_at: Option<i64>,
    filename: Option<String>,
}

enum Outcome {
    /// The message's marker: every part was looked at.
    Message,
    Imported(String),
    Duplicate,
    Failed(String),
}

fn handled(lib: &Library, msg: &str, part: &str) -> R<bool> {
    lib.read(|c| {
        Ok(c.query_row(
            "SELECT EXISTS (SELECT 1 FROM mail_item WHERE library_id = ?1 AND message_id = ?2 AND part_id = ?3)",
            (lib.id(), msg, part),
            |r| r.get(0),
        )?)
    })
}

fn record(lib: &Library, msg: &str, part: &str, info: &Info, outcome: &Outcome) -> R<()> {
    let (kind, doc, reason) = match outcome {
        Outcome::Message => ("message", None, None),
        Outcome::Imported(d) => ("imported", Some(d.as_str()), None),
        Outcome::Duplicate => ("duplicate", None, None),
        Outcome::Failed(why) => ("failed", None, Some(why.as_str())),
    };
    let text = |s: &str| (!s.is_empty()).then(|| s.to_owned());
    lib.write(|tx| {
        tx.execute(
            "INSERT OR IGNORE INTO mail_item
               (library_id, message_id, part_id, outcome, document_id, filename, sender, subject, received_at, reason, handled_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
            (lib.id(), msg, part, kind, doc, &info.filename, text(&info.sender), text(&info.subject), info.received_at, reason, now_ms()),
        )?;
        Ok(())
    })
}

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------

#[derive(Deserialize, Default)]
#[serde(default)]
struct Ref {
    id: String,
}

#[derive(Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
struct Message {
    label_ids: Vec<String>,
    internal_date: String,
    payload: MessagePart,
}

#[derive(Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
struct MessagePart {
    part_id: String,
    mime_type: String,
    filename: String,
    headers: Vec<Header>,
    body: Body,
    parts: Vec<MessagePart>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct Header {
    name: String,
    value: String,
}

#[derive(Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
struct Body {
    attachment_id: Option<String>,
    size: u64,
    data: Option<String>,
}

/// An attachment worth downloading.
#[derive(Debug)]
struct Part {
    /// Ledger key: Gmail's part ID (`1`, `1.2`), or `ROOT_PART` for a single-part message.
    key: String,
    /// Sanitised: the import's original filename.
    filename: String,
    image: bool,
    attachment_id: Option<String>,
    data: Option<String>,
    size: u64,
}

/// Named PDF attachments, and named images when `images` (never inline ones, nor small ones),
/// in MIME order, bounded in depth and count. Message bodies are never taken.
fn collect(p: &MessagePart, images: bool, depth: usize, out: &mut Vec<Part>) {
    if depth > 16 || out.len() >= MAX_PARTS {
        return;
    }
    let name = p.filename.trim();
    if let Some(image) = document_kind(name, &p.mime_type) {
        let pdf = !image;
        let header = |n: &str| p.headers.iter().find(|h| h.name.eq_ignore_ascii_case(n)).map(|h| h.value.trim().to_ascii_lowercase());
        let inline = header("Content-Disposition").is_some_and(|d| d.starts_with("inline")) || header("Content-ID").is_some();
        let key = if p.part_id.is_empty() { Some(ROOT_PART.to_owned()) } else { part_id(&p.part_id).then(|| p.part_id.clone()) };
        let attachment_id = p.body.attachment_id.clone().filter(|a| attachment_id(a));
        let fetchable = attachment_id.is_some() || p.body.data.is_some();
        if let (true, Some(key), true) = (pdf || (image && images && !inline && p.body.size >= MIN_IMAGE_BYTES), key, fetchable) {
            out.push(Part { key, filename: safe_filename(name), image, attachment_id, data: p.body.data.clone(), size: p.body.size });
        }
    }
    for child in &p.parts {
        collect(child, images, depth + 1, out);
    }
}

/// Mail in Drafts, Spam or Trash, and mail the user sent (unless also to themselves), is not
/// "coming in". With a label filter, only mail carrying that label.
fn wanted(labels: &[String], label: Option<&str>) -> bool {
    let has = |l: &str| labels.iter().any(|x| x == l);
    let incoming = !(has("DRAFT") || has("SPAM") || has("TRASH") || (has("SENT") && !has("INBOX")));
    incoming && label.is_none_or(has)
}

/// The address in a From header (`Name <a@b.com>` or `a@b.com`), lower-cased.
fn address(from: &str) -> String {
    let inner = match (from.rfind('<'), from.rfind('>')) {
        (Some(a), Some(b)) if a < b => &from[a + 1..b],
        _ => from,
    };
    inner.trim().to_lowercase()
}

/// `senders` holds addresses (`a@b.com`, exact) and domains (`b.com`, with its subdomains).
fn sender_ok(addr: &str, senders: &[String]) -> bool {
    senders.is_empty()
        || senders.iter().any(|s| {
            if s.contains('@') {
                addr == s
            } else {
                addr.rsplit_once('@').is_some_and(|(_, domain)| domain == s || domain.ends_with(&format!(".{s}")))
            }
        })
}

/// Untrusted text for storage and display: no control characters and no bidirectional
/// overrides (which can make `fdp.exe` read as `exe.pdf`), at most `max` characters.
fn clean(s: &str, max: usize) -> String {
    let shown = |c: &char| !c.is_control() && !matches!(c, '\u{200e}' | '\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}');
    s.chars().filter(shown).take(max).collect::<String>().trim().to_owned()
}

/// An attachment name as a file name: the last path component, characters Windows forbids
/// replaced, no trailing dots or spaces, not a device name, at most about 130 characters.
fn safe_filename(name: &str) -> String {
    let base = name.rsplit(['/', '\\']).next().unwrap_or_default();
    let cleaned: String = base.chars().map(|c| if c.is_control() || r#"<>:"/\|?*"#.contains(c) { '_' } else { c }).collect();
    let cleaned = cleaned.trim().trim_end_matches(['.', ' ']).to_owned();
    let (stem, ext) = match cleaned.rsplit_once('.') {
        Some((s, e)) if !s.is_empty() && !e.is_empty() && e.len() <= 8 => (s, e),
        _ => (cleaned.as_str(), ""),
    };
    let stem: String = stem.chars().take(120).collect();
    let stem = if stem.trim().is_empty() { "attachment".to_owned() } else { stem };
    let device = stem.split('.').next().unwrap_or_default().trim().to_uppercase();
    let reserved = matches!(device.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || (device.len() == 4 && (device.starts_with("COM") || device.starts_with("LPT")) && device.as_bytes()[3].is_ascii_digit());
    let stem = if reserved { format!("_{stem}") } else { stem };
    if ext.is_empty() { stem } else { format!("{stem}.{ext}") }
}

// IDs from Google go into URL paths and the ledger: narrow alphabets, bounded lengths.

fn message_id(s: &str) -> bool {
    !s.is_empty() && s.len() <= 64 && s.bytes().all(|b| b.is_ascii_alphanumeric())
}

fn attachment_id(s: &str) -> bool {
    !s.is_empty() && s.len() <= 4096 && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn part_id(s: &str) -> bool {
    !s.is_empty() && s.len() <= 32 && s.bytes().all(|b| b.is_ascii_digit() || b == b'.')
}

fn history_id(s: &str) -> bool {
    !s.is_empty() && s.len() <= 20 && s.bytes().all(|b| b.is_ascii_digit())
}

fn label_id(s: &str) -> bool {
    !s.is_empty() && s.len() <= 256 && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn page_token(s: &str) -> bool {
    !s.is_empty() && s.len() <= 1024 && s.bytes().all(|b| b.is_ascii_graphic())
}

// ---------------------------------------------------------------------------
// Credential store
// ---------------------------------------------------------------------------

fn vault_error(_: keyring::Error) -> FolioError {
    // Not the error's text: some variants carry the stored bytes.
    FolioError::Io("the system credential store refused the request".into())
}

/// One credential-store call at a time in this process: concurrent writes and deletes of
/// different entries were seen to make a read of a just-written one fail with "not found".
static VAULT: Mutex<()> = Mutex::new(());

fn vault_put(service: &str, key: &str, secret: &Secret) -> R<()> {
    let _one = lock(&VAULT);
    let entry = keyring::Entry::new(service, key).map_err(vault_error)?;
    entry.set_password(&serde_json::to_string(secret)?).map_err(vault_error)
}

fn vault_get(service: &str, key: &str) -> R<Option<Secret>> {
    let _one = lock(&VAULT);
    let entry = keyring::Entry::new(service, key).map_err(vault_error)?;
    match entry.get_password() {
        Ok(json) => Ok(serde_json::from_str(&json).ok()),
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
