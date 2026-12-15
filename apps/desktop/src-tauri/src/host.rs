//! Host state behind the Tauri commands, testable without a window: the open library, the
//! paths the user granted this session, unlocked passwords, page-image URLs, job workers and
//! the watch-folder timer. The webview is untrusted (plan §04): every path it sends must
//! have come from a native picker or a drop handled here, and every image ID is validated.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, RwLock};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use folio_core::contract::{
    BackupReceipt, BackupRequest, DocumentFlag, DocumentRecord, ExportReceipt, ExportRequest, FolioEvent,
    GetPageRequest, ImportBatchReceipt, ImportBatchRequest, ImportPreview, ImportPreviewRequest, ImportReceiptRequest,
    ImportScanRequest, LibraryStatus, PageView, ParseReceiptRequest, ParsedReceipt, PhoneCaptureSession, RestoreReceipt,
    RestoreRequest, ScaleBucket, SetWatchFolderRequest, UnlockRequest, UpdateOutcome, WatchFolderStatus,
};
use folio_core::db::{Library, enum_to_sql, new_id};
use folio_core::error::FolioError;
use folio_core::{backup, capture, catalog, export, extract, import, jobs, scan, store, watch};
use rusqlite::OptionalExtension;

pub type Emit = Arc<dyn Fn(&FolioEvent) + Send + Sync>;
type R<T> = Result<T, FolioError>;

/// Background job workers.
// ponytail: fixed count; adapt to battery, memory pressure and observed latency (plan §08).
pub const JOB_WORKERS: usize = 2;
const IDLE_MIN: Duration = Duration::from_millis(200);
const IDLE_MAX: Duration = Duration::from_secs(1);
const WATCH_INTERVAL: Duration = Duration::from_secs(4);
const MAX_PAGE: u32 = 100_000;

/// Page images are served at `<IMAGE_BASE>/page/<revision>/<page>/<scale>` and
/// `<IMAGE_BASE>/thumb/<revision>`; WebView2 maps custom schemes to `http://<scheme>.localhost`.
pub const SCHEME: &str = "folio";
#[cfg(windows)]
pub const IMAGE_BASE: &str = "http://folio.localhost";
#[cfg(not(windows))]
pub const IMAGE_BASE: &str = "folio://localhost";

pub struct Host {
    lib: RwLock<Arc<Library>>,
    /// Canonical paths chosen in a native picker or dropped this session.
    grants: Mutex<HashSet<PathBuf>>,
    /// Revision -> password of documents unlocked this session. Memory only, never logged.
    passwords: Mutex<HashMap<String, String>>,
    emit: Emit,
    /// Where the current library directory is remembered across launches, if anywhere.
    remember: Option<PathBuf>,
    stop: AtomicBool,
    threads: Mutex<Vec<JoinHandle<()>>>,
    /// The Gmail intake; its token lives in the OS credential store.
    mail: folio_core::mail::Mail,
    /// The Telegram bot intake; its token lives in the OS credential store.
    telegram: folio_core::telegram::Telegram,
    /// The phone capture listener, only while its dialog is open.
    capture: Mutex<Option<capture::Session>>,
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

/// Opens a library for the host: reconciles after a crash before any worker touches it and
/// routes its events to the webview.
fn open_library(dir: &Path, emit: &Emit) -> R<Library> {
    let lib = Library::open(dir)?;
    store::reconcile(&lib)?;
    let emit = Arc::clone(emit);
    lib.set_event_sink(move |e| emit(e));
    Ok(lib)
}

fn refused() -> FolioError {
    FolioError::Invalid("that location was not chosen in this session; pick it again".into())
}

impl Host {
    pub fn open(dir: &Path, emit: Emit, remember: Option<PathBuf>) -> R<Self> {
        let lib = open_library(dir, &emit)?;
        Ok(Self {
            lib: RwLock::new(Arc::new(lib)),
            grants: Mutex::default(),
            passwords: Mutex::default(),
            emit,
            remember,
            stop: AtomicBool::new(false),
            threads: Mutex::default(),
            mail: folio_core::mail::Mail::new(Default::default(), folio_core::mail::CREDENTIAL_SERVICE),
            telegram: folio_core::telegram::Telegram::new(Default::default(), folio_core::telegram::CREDENTIAL_SERVICE),
            capture: Mutex::default(),
        })
    }

    /// The open library. Hold the `Arc` for one operation only: a switch replaces it.
    pub fn lib(&self) -> Arc<Library> {
        Arc::clone(&self.lib.read().unwrap_or_else(|e| e.into_inner()))
    }

    // -----------------------------------------------------------------------------------
    // Path grants
    // -----------------------------------------------------------------------------------

    /// Records paths the user chose in a native picker or dropped on the window. Returns
    /// them as strings for the webview.
    pub fn grant(&self, paths: impl IntoIterator<Item = PathBuf>) -> Vec<String> {
        let mut grants = lock(&self.grants);
        paths
            .into_iter()
            .filter_map(|p| {
                grants.insert(std::fs::canonicalize(&p).ok()?);
                Some(p.to_string_lossy().into_owned())
            })
            .collect()
    }

    /// Accepts a path only if it is a granted path or inside a granted folder. Compared after
    /// canonicalization, so `..`, short names and links cannot reach elsewhere.
    fn check(&self, path: &str) -> R<()> {
        let canon = std::fs::canonicalize(path).map_err(|_| refused())?;
        let ok = lock(&self.grants).iter().any(|g| canon == *g || (canon.starts_with(g) && g.is_dir()));
        if ok { Ok(()) } else { Err(refused()) }
    }

    fn check_all<'a>(&self, paths: impl IntoIterator<Item = &'a String>) -> R<()> {
        paths.into_iter().try_for_each(|p| self.check(p))
    }

    pub fn import_preview(&self, req: ImportPreviewRequest) -> R<ImportPreview> {
        self.check_all(&req.paths)?;
        import::preview(&self.lib(), req)
    }

    pub fn import_batch(&self, req: ImportBatchRequest) -> R<ImportBatchReceipt> {
        self.check_all(&req.paths)?;
        import::import_batch(&self.lib(), req)
    }

    pub fn import_scan(&self, req: ImportScanRequest) -> R<ImportBatchReceipt> {
        self.check_all(&req.paths)?;
        scan::import_scan(&self.lib(), req)
    }

    pub fn parse_receipt(&self, req: ParseReceiptRequest) -> R<ParsedReceipt> {
        self.check_all(&req.paths)?;
        scan::parse_receipt(&self.lib(), req)
    }

    pub fn import_receipt(&self, req: ImportReceiptRequest) -> R<ImportBatchReceipt> {
        self.check_all(&req.source_paths)?;
        scan::import_receipt(&self.lib(), req)
    }

    /// Starts listening for a phone on the LAN, replacing a session already running (a new
    /// port and token: the old link stops working). Certificate and staged pages live in
    /// `<app data>/phone-capture`, next to (not inside) the default library.
    pub fn start_phone_capture(&self, app_data: &Path) -> R<PhoneCaptureSession> {
        let mut slot = lock(&self.capture);
        slot.take(); // stopped before the new one takes the staging folder
        let session = capture::Session::start(self.lib(), &app_data.join("phone-capture"), capture::lan_ipv4()?)?;
        let out = PhoneCaptureSession { url: session.url().to_owned(), qr_svg: capture::qr_svg(session.url())? };
        *slot = Some(session);
        Ok(out)
    }

    pub fn stop_phone_capture(&self) {
        lock(&self.capture).take();
    }

    /// Documents the running session added, 0 when none runs.
    pub fn phone_capture_received(&self) -> u32 {
        lock(&self.capture).as_ref().map_or(0, |s| s.received())
    }

    pub fn set_watch_folder(&self, req: SetWatchFolderRequest) -> R<Option<WatchFolderStatus>> {
        self.check_all(&req.path)?;
        watch::set_watch_folder(&self.lib(), req)
    }

    pub fn backup_now(&self, req: BackupRequest) -> R<BackupReceipt> {
        let lib = self.lib();
        let saved_dest = backup::backup_status(&lib).ok().and_then(|s| s.destination);
        let is_saved = saved_dest.as_deref().is_some_and(|saved| {
            if let (Ok(a), Ok(b)) = (std::fs::canonicalize(&req.destination_dir), std::fs::canonicalize(saved)) {
                a == b
            } else {
                Path::new(&req.destination_dir) == Path::new(saved)
            }
        });
        if !is_saved {
            self.check(&req.destination_dir)?;
        }
        backup::backup_now(&lib, req)
    }

    /// Restores into a granted empty folder; the restored library may then be opened.
    pub fn restore_backup(&self, req: RestoreRequest) -> R<RestoreReceipt> {
        self.check(&req.archive_path)?;
        self.check(&req.target_dir)?;
        let receipt = backup::restore_backup(req)?;
        self.grant([PathBuf::from(&receipt.library_dir)]);
        Ok(receipt)
    }

    pub fn export_documents(&self, req: ExportRequest) -> R<ExportReceipt> {
        self.check(&req.destination_dir)?;
        export::export_documents(&self.lib(), req)
    }

    /// Switches to the library in `dir` (a granted folder holding a Folio library). The
    /// current library is never modified; workers move over after their current job.
    pub fn open_library(&self, dir: &str) -> R<LibraryStatus> {
        self.check(dir)?;
        if !Path::new(dir).join("folio.db").is_file() {
            return Err(FolioError::Invalid("that folder does not hold a Folio library".into()));
        }
        let lib = Arc::new(open_library(Path::new(dir), &self.emit)?);
        *self.lib.write().unwrap_or_else(|e| e.into_inner()) = Arc::clone(&lib);
        lock(&self.passwords).clear();
        if let Some(file) = &self.remember {
            if let Err(e) = std::fs::write(file, dir) {
                eprintln!("folio: could not remember the library location: {}", e.kind());
            }
        }
        let status = store::library_status(&lib)?;
        (self.emit)(&FolioEvent::LibraryStatus(status.clone()));
        Ok(status)
    }

    // -----------------------------------------------------------------------------------
    // Documents and pages
    // -----------------------------------------------------------------------------------

    /// Fills the host-owned parts of a record: the cover URL once page 1 has been rendered
    /// (or can be, with this session's password), and `NeedsPassword` for a password-protected
    /// file exactly while this session holds no password for it.
    pub fn fill(&self, lib: &Library, doc: &mut DocumentRecord) -> R<()> {
        let (rendered, locked): (bool, bool) = lib.read(|c| {
            Ok(c.query_row(
                "SELECT EXISTS (SELECT 1 FROM artifact WHERE revision_id = ?1 AND ordinal = 1 AND kind = 'page'
                                  AND scale = 'thumb' AND engine_version = ?2),
                        EXISTS (SELECT 1 FROM job WHERE revision_id = ?1 AND engine_version = ?3 AND error_class = ?4)",
                (&doc.revision_id, extract::ENGINE_VERSION, extract::FLAG_ENGINE, extract::ENCRYPTED),
                |r| Ok((r.get(0)?, r.get(1)?)),
            )?)
        })?;
        let unlocked = self.password(&doc.revision_id).is_some();
        if unlocked {
            doc.flags.retain(|f| *f != DocumentFlag::NeedsPassword);
        } else if locked && !doc.flags.contains(&DocumentFlag::NeedsPassword) {
            doc.flags.push(DocumentFlag::NeedsPassword);
        }
        doc.thumbnail_url = (rendered || unlocked).then(|| format!("{IMAGE_BASE}/thumb/{}", doc.revision_id));
        Ok(())
    }

    /// This session's password for a revision unlocked earlier.
    fn password(&self, revision_id: &str) -> Option<String> {
        lock(&self.passwords).get(revision_id).cloned()
    }

    pub fn fill_all<'a>(&self, lib: &Library, docs: impl IntoIterator<Item = &'a mut DocumentRecord>) -> R<()> {
        docs.into_iter().try_for_each(|d| self.fill(lib, d))
    }

    pub fn fill_outcome(&self, lib: &Library, outcome: &mut UpdateOutcome) -> R<()> {
        match outcome {
            UpdateOutcome::Updated { document, .. } => self.fill(lib, document),
            UpdateOutcome::Conflict { current } => self.fill(lib, current),
        }
    }

    /// `getPage`: moves queued work for this page ahead, returns text boxes and highlights,
    /// and an image URL whenever the page can be rendered. A page not extracted yet still
    /// gets its image, with no text.
    pub fn get_page(&self, req: GetPageRequest) -> R<PageView> {
        let lib = self.lib();
        if req.page == 0 {
            return Err(FolioError::Invalid("pages are one-based".into()));
        }
        jobs::prioritize(&lib, &req.revision_id, req.page)?;
        let (image, page_count, locked) = page_image_state(&lib, &req.revision_id)?;
        let renderable = image && (!locked || self.password(&req.revision_id).is_some());
        let scale = req.scale.clone();
        let mut view = match extract::get_page(&lib, req.clone()) {
            Ok(view) => view,
            Err(FolioError::NotFound(_)) if renderable && page_count.is_none_or(|n| req.page <= n) => PageView {
                revision_id: req.revision_id.clone(),
                page: req.page,
                image_url: None,
                width: 0.0,
                height: 0.0,
                text_boxes: Vec::new(),
                highlights: Vec::new(),
                text: None,
                extracted_text: None,
            },
            Err(e) => return Err(e),
        };
        if renderable {
            view.image_url = Some(format!("{IMAGE_BASE}/page/{}/{}/{}", req.revision_id, req.page, enum_to_sql(&scale)?));
        }
        Ok(view)
    }

    /// PNG bytes for an image URL path, and whether the webview may cache them. Anything but
    /// a well-formed page or thumbnail path of a revision ID is `Invalid` before it reaches
    /// the core. Pages of a file unlocked this session render with its password, uncached.
    pub fn serve_image(&self, path: &str) -> R<(Vec<u8>, bool)> {
        let (revision, page, scale) = parse_image_path(path).ok_or_else(|| FolioError::Invalid("malformed image path".into()))?;
        let lib = self.lib();
        match self.password(&revision) {
            Some(password) => extract::render_page_with_password(&lib, &revision, page, scale, &password).map(|png| (png, false)),
            None => extract::render_page(&lib, &revision, page, scale).map(|png| (png, true)),
        }
    }

    /// `unlockDocument`. A wrong password is a `NeedsPassword` error and nothing is kept; a
    /// right one is kept in memory for this session so further pages can render.
    pub fn unlock(&self, req: UnlockRequest) -> R<DocumentRecord> {
        let lib = self.lib();
        let password = req.password.clone();
        let mut doc = extract::unlock_document(&lib, req)?;
        if doc.flags.contains(&DocumentFlag::NeedsPassword) {
            return Err(FolioError::NeedsPassword("that password did not unlock the document".into()));
        }
        lock(&self.passwords).insert(doc.revision_id.clone(), password);
        self.fill(&lib, &mut doc)?;
        Ok(doc)
    }

    /// A read-only temporary copy of the original under its original filename, for
    /// `openOriginal`: the managed blob itself is never handed to another program.
    pub fn original_copy(&self, document_id: &str) -> R<PathBuf> {
        let lib = self.lib();
        let doc = catalog::get_document(&lib, document_id)?;
        let blob = store::blob_path(&lib, &doc.revision_id)?;
        let dir = open_copies_dir().join(new_id("o"));
        std::fs::create_dir_all(&dir)?;
        let dest = dir.join(open_name(&doc.original_filename, &doc.media_type));
        std::fs::copy(&blob, &dest)?;
        let mut perms = std::fs::metadata(&dest)?.permissions();
        perms.set_readonly(true);
        std::fs::set_permissions(&dest, perms)?;
        Ok(dest)
    }

    /// A read-only temporary copy of a document's hidden source scan (its predecessor
    /// revision, e.g. the original supermarket receipt photo), for `openSourceScan`.
    pub fn source_scan_copy(&self, document_id: &str) -> R<PathBuf> {
        let lib = self.lib();
        let (rev_id, filename, media_type): (String, String, String) = lib.read(|c| {
            c.query_row(
                "SELECT prev.id, prev.original_filename, b.media_type
                 FROM document d
                 JOIN revision cur ON cur.id = d.current_revision_id
                 JOIN revision prev ON prev.id = cur.predecessor_id
                 JOIN blob b ON b.id = prev.blob_id
                 WHERE d.id = ?1 AND d.library_id = ?2",
                (document_id, lib.id()),
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()?
            .ok_or_else(|| FolioError::NotFound("this document has no stored source scan".into()))
        })?;
        let blob = store::blob_path(&lib, &rev_id)?;
        let dir = open_copies_dir().join(new_id("o"));
        std::fs::create_dir_all(&dir)?;
        let dest = dir.join(open_name(&filename, &media_type));
        std::fs::copy(&blob, &dest)?;
        let mut perms = std::fs::metadata(&dest)?.permissions();
        perms.set_readonly(true);
        std::fs::set_permissions(&dest, perms)?;
        Ok(dest)
    }

    pub fn set_paused(&self, paused: bool) -> R<()> {
        jobs::set_paused(paused);
        (self.emit)(&FolioEvent::LibraryStatus(store::library_status(&self.lib())?));
        Ok(())
    }

    // -----------------------------------------------------------------------------------
    // Workers and lifecycle
    // -----------------------------------------------------------------------------------

    /// Starts the job workers and the watch-folder timer.
    pub fn start(self: &Arc<Self>) {
        let mut threads = lock(&self.threads);
        for i in 0..JOB_WORKERS {
            let host = Arc::clone(self);
            threads.push(spawn(&format!("folio-jobs-{i}"), move || host.work_loop()));
        }
        let host = Arc::clone(self);
        threads.push(spawn("folio-watch", move || host.watch_loop()));
        let host = Arc::clone(self);
        threads.push(spawn("folio-mail", move || host.mail_loop()));
        let host = Arc::clone(self);
        threads.push(spawn("folio-telegram", move || host.telegram_loop()));
        // Off the startup path: an unplugged network destination can take a while to fail.
        let host = Arc::clone(self);
        threads.push(spawn("folio-partials", move || {
            let _ = folio_core::backup::remove_partials(&host.lib());
        }));
    }

    /// Runs jobs until stopped, backing off while idle or paused (`claim` hands out nothing
    /// then). Interactive work never waits for this: pages render on the protocol threads,
    /// queries read on their own connection, and the visible page is prioritized.
    fn work_loop(&self) {
        let mut idle = IDLE_MIN;
        while !self.stop.load(Ordering::SeqCst) {
            match jobs::run_next(&self.lib()) {
                Ok(true) => idle = IDLE_MIN,
                Ok(false) => {
                    std::thread::sleep(idle);
                    idle = (idle * 2).min(IDLE_MAX);
                }
                Err(e) => {
                    eprintln!("folio: job worker: {}", e.class()); // class only: messages may name files
                    std::thread::sleep(IDLE_MAX);
                }
            }
        }
    }

    /// Polls the watch folder (a no-op when none is set) and reclaims jobs whose lease ran
    /// out, once at startup and then every few seconds.
    fn watch_loop(&self) {
        let mut next = Instant::now();
        while !self.stop.load(Ordering::SeqCst) {
            if Instant::now() >= next {
                let lib = self.lib();
                let ran = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    watch::tick(&lib).and_then(|_| jobs::reclaim_expired(&lib))
                }));
                match ran {
                    Ok(Ok(_)) => {}
                    Ok(Err(e)) => eprintln!("folio: watch folder: {}", e.class()),
                    Err(_) => eprintln!("folio: watch folder: panicked"),
                }
                next = Instant::now() + WATCH_INTERVAL;
            }
            std::thread::sleep(Duration::from_millis(250));
        }
    }

    /// Stops the workers, waiting briefly for them. A job still running is left to its
    /// lease: the next start reconciles and requeues it. Worker processes still running die
    /// with this process (`extract::spawn_child` puts them in a kill-on-close job object).
    pub fn shutdown(&self) {
        self.stop.store(true, Ordering::SeqCst);
        let deadline = Instant::now() + Duration::from_secs(3);
        let threads = std::mem::take(&mut *lock(&self.threads));
        for t in threads {
            while !t.is_finished() && Instant::now() < deadline {
                std::thread::sleep(Duration::from_millis(50));
            }
            if t.is_finished() {
                let _ = t.join();
            }
        }
        lock(&self.passwords).clear();
        lock(&self.capture).take();
    }
}

fn spawn(name: &str, f: impl FnOnce() + Send + 'static) -> JoinHandle<()> {
    std::thread::Builder::new().name(name.into()).spawn(f).expect("spawning a host thread")
}

/// Whether the revision has a page image to show (a PDF or image whose bytes are present and
/// readable), its page count once known, and whether it takes a password.
fn page_image_state(lib: &Library, revision_id: &str) -> R<(bool, Option<u32>, bool)> {
    lib.read(|c| {
        let row = c
            .query_row(
                "SELECT b.media_type, b.missing_at IS NULL, r.page_count,
                        EXISTS (SELECT 1 FROM job WHERE revision_id = r.id AND engine_version = ?2
                                  AND error_class = 'previewUnavailable'),
                        EXISTS (SELECT 1 FROM job WHERE revision_id = r.id AND engine_version = ?2
                                  AND error_class IN ('needsPassword', ?3))
                 FROM revision r JOIN blob b ON b.id = r.blob_id WHERE r.id = ?1",
                (revision_id, extract::FLAG_ENGINE, extract::ENCRYPTED),
                |r| Ok((r.get::<_, String>(0)?, r.get(1)?, r.get(2)?, r.get::<_, bool>(3)?, r.get(4)?)),
            )
            .optional()?;
        let (media, present, pages, broken, locked): (String, bool, Option<u32>, bool, bool) =
            row.ok_or_else(|| FolioError::NotFound(format!("revision {revision_id}")))?;
        let image = matches!(media.as_str(), "application/pdf" | "image/jpeg" | "image/png" | "image/tiff");
        Ok((image && present && !broken, pages, locked))
    })
}

/// `page/<revision>/<page>/<scale>` or `thumb/<revision>`, with one leading slash.
pub fn parse_image_path(path: &str) -> Option<(String, u32, ScaleBucket)> {
    let parts: Vec<&str> = path.strip_prefix('/')?.split('/').collect();
    match parts.as_slice() {
        ["thumb", rev] => Some((revision_id(rev)?, 1, ScaleBucket::Thumb)),
        ["page", rev, page, scale] => {
            let page: u32 = page.parse().ok().filter(|p| (1..=MAX_PAGE).contains(p) && !page.starts_with('0'))?;
            let scale = match *scale {
                "thumb" => ScaleBucket::Thumb,
                "x1" => ScaleBucket::X1,
                "x2" => ScaleBucket::X2,
                _ => return None,
            };
            Some((revision_id(rev)?, page, scale))
        }
        _ => None,
    }
}

/// `r_` followed by up to 64 ASCII letters or digits, as `db::new_id` makes them.
fn revision_id(s: &str) -> Option<String> {
    let rest = s.strip_prefix("r_")?;
    (!rest.is_empty() && rest.len() <= 64 && rest.bytes().all(|b| b.is_ascii_alphanumeric())).then(|| s.to_owned())
}

/// HTTP status for an image request that failed.
pub fn image_status(e: &FolioError) -> u16 {
    match e {
        FolioError::Invalid(_) => 400,
        FolioError::NotFound(_) => 404,
        FolioError::NeedsPassword(_) | FolioError::Unsupported(_) => 415,
        _ => 500,
    }
}

/// Temporary copies made for `openOriginal`.
pub fn open_copies_dir() -> PathBuf {
    std::env::temp_dir().join("folio-open")
}

/// Removes earlier copies made for `openOriginal` (best effort: an app may hold one open).
pub fn clear_open_copies() {
    fn walk(p: &Path) {
        if let Ok(entries) = std::fs::read_dir(p) {
            for e in entries.flatten() {
                let path = e.path();
                if e.file_type().is_ok_and(|t| t.is_dir()) {
                    walk(&path);
                    let _ = std::fs::remove_dir(&path);
                } else if let Ok(meta) = e.metadata() {
                    let mut perms = meta.permissions();
                    #[allow(clippy::permissions_set_readonly_false)] // Windows: lets us delete our own copy
                    perms.set_readonly(false);
                    let _ = std::fs::set_permissions(&path, perms);
                    let _ = std::fs::remove_file(&path);
                }
            }
        }
    }
    walk(&open_copies_dir());
}

/// The copy's name for the shell to open: the original name, but with an extension that
/// matches the sniffed bytes. The stored name is untrusted (a restored catalog can say
/// `invoice.pdf.bat`), and the extension decides which program the shell starts.
fn open_name(name: &str, media_type: &str) -> String {
    let allowed: &[&str] = match media_type {
        "application/pdf" => &["pdf"],
        "image/jpeg" => &["jpg", "jpeg"],
        "image/png" => &["png"],
        "image/tiff" => &["tif", "tiff"],
        "image/heic" => &["heic", "heif"],
        "text/markdown" => &["md", "markdown"],
        "text/plain" => &["txt", "csv", "log"],
        m if m.ends_with(".document") => &["docx"],
        m if m.ends_with(".sheet") => &["xlsx"],
        m if m.ends_with(".presentation") => &["pptx"],
        "application/zip" => &["zip"],
        _ => &["bin"],
    };
    let name = safe_filename(name);
    let (stem, ext) = name.rsplit_once('.').unwrap_or((&name, ""));
    if allowed.contains(&ext.to_lowercase().as_str()) {
        return name;
    }
    let stem = if ext.is_empty() { &name } else { stem };
    // Device names (`CON`, `NUL.txt`, …) are not files on Windows.
    let device = stem.split('.').next().unwrap_or_default().to_uppercase();
    let reserved = matches!(device.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || (device.len() == 4 && (device.starts_with("COM") || device.starts_with("LPT")));
    format!("{}{stem}.{}", if reserved { "_" } else { "" }, allowed[0])
}

/// The last path component of `name`, with characters Windows forbids replaced.
fn safe_filename(name: &str) -> String {
    let base = name.rsplit(['/', '\\']).next().unwrap_or_default();
    let cleaned: String =
        base.chars().map(|c| if c.is_control() || r#"<>:"/\|?*"#.contains(c) { '_' } else { c }).collect();
    let cleaned = cleaned.trim_end_matches(['.', ' ']).trim();
    if cleaned.is_empty() { "document".into() } else { cleaned.into() }
}

// ---------------------------------------------------------------------------------------
// Mail intake
// ---------------------------------------------------------------------------------------

use folio_core::contract::{ConnectMailRequest, MailOptions, MailProgress, MailStatus, PastMailRequest, PastMailResult};
use folio_core::mail;

/// How often the mail timer wakes to see whether a check is due (`mail::CHECK_INTERVAL`).
const MAIL_TICK: Duration = Duration::from_secs(15);

impl Host {
    pub fn mail_status(&self) -> R<MailStatus> {
        mail::status(&self.lib())
    }

    /// Only after the command's native confirmation. With an app password this signs in to
    /// the mail server; with Google, `open` shows the consent page in the default browser and
    /// this blocks until the browser answers or the sign-in times out.
    pub fn connect_mail(&self, req: ConnectMailRequest, open: impl FnOnce(&str) -> R<()>) -> R<MailStatus> {
        self.mail.connect(&self.lib(), req, open)
    }

    pub fn disconnect_mail(&self) -> R<MailStatus> {
        self.mail.disconnect(&self.lib())
    }

    pub fn set_mail_options(&self, options: MailOptions) -> R<MailStatus> {
        mail::set_options(&self.lib(), options)
    }

    pub fn check_mail_now(&self) -> R<MailStatus> {
        self.mail.check_now(&self.lib())
    }

    /// Reads only: the mailbox is already connected, so no confirmation (the request carries a
    /// period and a cap, nothing about the account).
    pub fn import_past_mail(&self, req: PastMailRequest) -> R<PastMailResult> {
        self.mail.import_past(&self.lib(), req)
    }

    pub fn mail_progress(&self) -> Option<MailProgress> {
        self.mail.progress()
    }

    pub fn stop_mail_import(&self) {
        self.mail.stop_import();
    }

    /// Checks the open library's mailbox when one is connected and a check is due; a no-op
    /// otherwise. Starts a little after launch so opening the app stays quick.
    fn mail_loop(&self) {
        let mut next = Instant::now() + Duration::from_secs(10);
        while !self.stop.load(Ordering::SeqCst) {
            if Instant::now() >= next {
                let lib = self.lib();
                let ran = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| self.mail.check_if_due(&lib)));
                match ran {
                    Ok(Ok(())) => {}
                    Ok(Err(e)) => eprintln!("folio: mail: {}", e.class()), // class only, like the other loops
                    Err(_) => eprintln!("folio: mail: panicked"),
                }
                next = Instant::now() + MAIL_TICK;
            }
            std::thread::sleep(Duration::from_millis(250));
        }
    }
}

// ---------------------------------------------------------------------------------------
// Telegram intake
// ---------------------------------------------------------------------------------------

use folio_core::contract::{ConnectTelegramRequest, TelegramOptions, TelegramStatus};
use folio_core::telegram;

const TELEGRAM_TICK: Duration = Duration::from_secs(5);

impl Host {
    pub fn telegram_status(&self) -> R<TelegramStatus> {
        telegram::status(&self.lib())
    }

    pub fn connect_telegram(&self, req: ConnectTelegramRequest) -> R<TelegramStatus> {
        self.telegram.connect(&self.lib(), req)
    }

    pub fn disconnect_telegram(&self) -> R<TelegramStatus> {
        self.telegram.disconnect(&self.lib())
    }

    pub fn set_telegram_options(&self, options: TelegramOptions) -> R<TelegramStatus> {
        telegram::set_options(&self.lib(), options)
    }

    pub fn check_telegram_now(&self) -> R<TelegramStatus> {
        self.telegram.check_now(&self.lib())
    }

    fn telegram_loop(&self) {
        let mut next = Instant::now() + Duration::from_secs(5);
        while !self.stop.load(Ordering::SeqCst) {
            if Instant::now() >= next {
                let lib = self.lib();
                let ran = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| self.telegram.check_if_due(&lib)));
                match ran {
                    Ok(Ok(())) => {}
                    Ok(Err(e)) => eprintln!("folio: telegram: {}", e.class()),
                    Err(_) => eprintln!("folio: telegram: panicked"),
                }
                next = Instant::now() + TELEGRAM_TICK;
            }
            std::thread::sleep(Duration::from_millis(250));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use folio_core::contract::{DuplicatePolicy, ExportConflict};

    struct Temp(PathBuf);
    impl Drop for Temp {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn host() -> (Arc<Host>, Temp) {
        let dir = std::env::temp_dir().join(new_id("folio-host-test"));
        let host = Host::open(&dir.join("library"), Arc::new(|_| {}), None).unwrap();
        (Arc::new(host), Temp(dir))
    }

    fn fixture(name: &str) -> PathBuf {
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../fixtures").join(name)
    }

    fn s(p: &Path) -> String {
        p.to_string_lossy().into_owned()
    }

    fn assert_refused<T: std::fmt::Debug>(what: &str, r: R<T>) {
        match r {
            Err(FolioError::Invalid(m)) if m.contains("not chosen") => {}
            other => panic!("{what}: expected a refusal, got {other:?}"),
        }
    }

    #[test]
    fn every_path_taking_command_refuses_paths_not_granted() {
        let (h, tmp) = host();
        let file = s(&fixture("notes.txt"));
        let dir = s(&fixture(""));
        let other = tmp.0.join("elsewhere");
        std::fs::create_dir_all(&other).unwrap();
        let other = s(&other);

        assert_refused("preview", h.import_preview(ImportPreviewRequest { paths: vec![file.clone()] }));
        let batch = |paths: Vec<String>| ImportBatchRequest {
            paths,
            keep_subfolders: false,
            target_folder_id: None,
            on_duplicate: DuplicatePolicy::Skip,
            idempotency_key: new_id("k"),
        };
        assert_refused("import", h.import_batch(batch(vec![file.clone()])));
        assert_refused(
            "scan",
            h.import_scan(ImportScanRequest { paths: vec![s(&fixture("IMG_4821.jpg"))], target_folder_id: None, idempotency_key: "k".into() }),
        );
        assert_refused("watch", h.set_watch_folder(SetWatchFolderRequest { path: Some(dir.clone()) }));
        assert_refused("backup", h.backup_now(BackupRequest { destination_dir: other.clone(), passphrase: "p".into() }));
        assert_refused(
            "restore",
            h.restore_backup(RestoreRequest { archive_path: file.clone(), target_dir: other.clone(), passphrase: "p".into() }),
        );
        assert_refused(
            "export",
            h.export_documents(ExportRequest {
                document_ids: None,
                destination_dir: other.clone(),
                use_titles: false,
                include_manifest: false,
                on_conflict: ExportConflict::Skip,
            }),
        );
        assert_refused("open library", h.open_library(&s(&tmp.0.join("library"))));
        // `..` out of a granted folder is still refused, and a mixed list fails as a whole.
        h.grant([PathBuf::from(&other)]);
        assert_refused("dot-dot", h.import_preview(ImportPreviewRequest { paths: vec![format!("{other}\\..\\..")] }));
        assert_refused("mixed", h.import_batch(batch(vec![other.clone(), file.clone()])));
        let docs = h.lib().read(|c| Ok(c.query_row("SELECT count(*) FROM document", [], |r| r.get::<_, i64>(0))?)).unwrap();
        assert_eq!(docs, 0, "a refused import imports nothing");

        // Granted: the same requests go through.
        h.grant([PathBuf::from(&file)]);
        assert_eq!(h.import_preview(ImportPreviewRequest { paths: vec![file.clone()] }).unwrap().candidates.len(), 1);
        assert_eq!(h.import_batch(batch(vec![file])).unwrap().document_ids.len(), 1);
        h.grant([tmp.0.join("library")]);
        h.open_library(&s(&tmp.0.join("library"))).unwrap();
    }

    #[test]
    fn backup_remembers_previously_chosen_destination_across_sessions() {
        let (h1, tmp) = host();
        let backup_dir = tmp.0.join("backups");
        let other_dir = tmp.0.join("elsewhere");
        std::fs::create_dir_all(&backup_dir).unwrap();
        std::fs::create_dir_all(&other_dir).unwrap();

        // Session 1: user picks backup_dir and runs a backup.
        h1.grant([backup_dir.clone()]);
        let r1 = h1.backup_now(BackupRequest { destination_dir: s(&backup_dir), passphrase: "secret".into() }).unwrap();
        assert!(r1.verified);
        drop(h1);

        // Session 2 (fresh Host, empty session grants): remembered backup_dir works without re-picking,
        // while an unchosen directory is still refused.
        let h2 = Host::open(&tmp.0.join("library"), Arc::new(|_| {}), None).unwrap();
        assert_refused("unchosen backup", h2.backup_now(BackupRequest { destination_dir: s(&other_dir), passphrase: "secret".into() }));
        let r2 = h2.backup_now(BackupRequest { destination_dir: s(&backup_dir), passphrase: "secret".into() }).unwrap();
        assert!(r2.verified);
    }

    #[test]
    fn page_protocol_refuses_malformed_ids() {
        let (h, _tmp) = host();
        for bad in [
            "",
            "/",
            "thumb/r_abc",
            "/thumb/",
            "/thumb/d_abc",
            "/thumb/r_",
            "/thumb/r_abc/extra",
            "/thumb/r_..",
            "/thumb/r_a%2F..%2Fx",
            "/thumb/r_abc.png",
            "/page/r_abc/0/x1",
            "/page/r_abc/01/x1",
            "/page/r_abc/-1/x1",
            "/page/r_abc/999999999/x1",
            "/page/r_abc/1/X1",
            "/page/r_abc/1/x3",
            "/page/r_abc/1",
            "/page/../../folio.db/1/x1",
            &format!("/thumb/r_{}", "a".repeat(65)),
        ] {
            assert!(parse_image_path(bad).is_none(), "{bad:?} parsed");
            assert!(matches!(h.serve_image(bad), Err(FolioError::Invalid(_))), "{bad:?} served");
        }
        assert_eq!(parse_image_path("/page/r_abc123/2/x2"), Some(("r_abc123".into(), 2, ScaleBucket::X2)));
        // Well-formed but unknown: NotFound, never a file outside the library.
        assert!(matches!(h.serve_image("/thumb/r_0123456789abcdef"), Err(FolioError::NotFound(_))));
    }

    #[test]
    fn wrong_password_is_an_error_and_nothing_is_cached() {
        let (h, _tmp) = host();
        let file = fixture("statement_locked.pdf");
        h.grant([file.clone()]);
        let receipt = h
            .import_batch(ImportBatchRequest {
                paths: vec![s(&file)],
                keep_subfolders: false,
                target_folder_id: None,
                on_duplicate: DuplicatePolicy::Skip,
                idempotency_key: "k".into(),
            })
            .unwrap();
        let lib = h.lib();
        while jobs::run_next(&lib).unwrap() {}
        let doc = receipt.document_ids[0].clone();
        assert!(catalog::get_document(&lib, &doc).unwrap().flags.contains(&DocumentFlag::NeedsPassword), "needs the folio-worker binary: cargo build -p folio-core --bins");

        let wrong = h.unlock(UnlockRequest { document_id: doc.clone(), password: "not-it".into() });
        assert!(matches!(wrong, Err(FolioError::NeedsPassword(_))), "{wrong:?}");
        assert!(lock(&h.passwords).is_empty(), "a wrong password is never kept");

        let unlocked = h.unlock(UnlockRequest { document_id: doc, password: "folio-test".into() }).unwrap();
        assert!(!unlocked.flags.contains(&DocumentFlag::NeedsPassword));
        assert_eq!(lock(&h.passwords).len(), 1);
        h.shutdown();
        assert!(lock(&h.passwords).is_empty(), "passwords end with the session");
    }

    #[test]
    fn unlocked_pdf_renders_for_this_session_only() {
        let (h, tmp) = host();
        let file = fixture("statement_locked.pdf");
        h.grant([file.clone()]);
        let receipt = h
            .import_batch(ImportBatchRequest {
                paths: vec![s(&file)],
                keep_subfolders: false,
                target_folder_id: None,
                on_duplicate: DuplicatePolicy::Skip,
                idempotency_key: "k".into(),
            })
            .unwrap();
        let lib = h.lib();
        while jobs::run_next(&lib).unwrap() {}
        let doc_id = receipt.document_ids[0].clone();
        let rev = catalog::get_document(&lib, &doc_id).unwrap().revision_id;
        let page1 = || GetPageRequest { revision_id: rev.clone(), page: 1, scale: ScaleBucket::X1, highlight: None };
        let thumb = format!("/thumb/{rev}");
        let page_path = format!("/page/{rev}/1/x1");
        let png = |r: R<(Vec<u8>, bool)>| r.unwrap().0.starts_with(b"\x89PNG");
        let cached_pngs = || {
            std::fs::read_dir(lib.root().join("cache/pages").join(&rev))
                .map(|d| d.flatten().filter(|e| e.path().extension().is_some_and(|x| x == "png")).count())
                .unwrap_or(0)
        };

        // Locked: no image anywhere.
        assert!(h.get_page(page1()).map_or(true, |v| v.image_url.is_none()));
        assert!(matches!(h.serve_image(&thumb), Err(FolioError::NeedsPassword(_))));
        // Wrong password: an error, nothing cached.
        assert!(matches!(h.unlock(UnlockRequest { document_id: doc_id.clone(), password: "nope".into() }), Err(FolioError::NeedsPassword(_))));
        assert!(h.serve_image(&page_path).is_err());
        assert_eq!(cached_pngs(), 0);

        // Right password: page 1 and the cover render, served uncacheable, and nothing lands on disk.
        // The unlock is announced, so a reader showing "waiting for password" reloads.
        let announced = Arc::new(Mutex::new(Vec::new()));
        let sink = announced.clone();
        lib.set_event_sink(move |e| {
            if let FolioEvent::DocumentsChanged { document_ids, .. } = e {
                sink.lock().unwrap().extend(document_ids.iter().cloned());
            }
        });
        let doc = h.unlock(UnlockRequest { document_id: doc_id.clone(), password: "folio-test".into() }).unwrap();
        assert_eq!(*announced.lock().unwrap(), [doc_id.clone()]);
        assert!(!doc.flags.contains(&DocumentFlag::NeedsPassword));
        assert_eq!(doc.thumbnail_url.as_deref(), Some(format!("{IMAGE_BASE}{thumb}").as_str()));
        assert!(h.get_page(page1()).unwrap().image_url.is_some_and(|u| u.ends_with(&page_path)));
        assert!(png(h.serve_image(&page_path)));
        assert!(png(h.serve_image(&thumb)));
        assert!(!h.serve_image(&thumb).unwrap().1, "never cached by the webview");
        assert_eq!(cached_pngs(), 0, "no page image of a locked file outlives the session");
        let thumb_job: String = lib
            .read(|c| Ok(c.query_row("SELECT state FROM job WHERE revision_id = ?1 AND stage = 'thumbnail'", [&rev], |r| r.get(0))?))
            .unwrap();
        assert_eq!(thumb_job, "done");
        h.shutdown();

        // A new session: locked again.
        let h2 = Host::open(&tmp.0.join("library"), Arc::new(|_| {}), None).unwrap();
        let lib2 = h2.lib();
        let mut doc = catalog::get_document(&lib2, &doc_id).unwrap();
        h2.fill(&lib2, &mut doc).unwrap();
        assert!(doc.flags.contains(&DocumentFlag::NeedsPassword), "{:?}", doc.flags);
        assert!(doc.thumbnail_url.is_none());
        assert!(h2.get_page(page1()).unwrap().image_url.is_none(), "text stays, the image does not");
        assert!(matches!(h2.serve_image(&page_path), Err(FolioError::NeedsPassword(_))));
    }

    #[test]
    fn open_original_hands_out_a_read_only_copy() {
        let (h, _tmp) = host();
        let file = fixture("notes.md");
        h.grant([file.clone()]);
        let receipt = h
            .import_batch(ImportBatchRequest {
                paths: vec![s(&file)],
                keep_subfolders: false,
                target_folder_id: None,
                on_duplicate: DuplicatePolicy::Skip,
                idempotency_key: "k".into(),
            })
            .unwrap();
        let copy = h.original_copy(&receipt.document_ids[0]).unwrap();
        assert_eq!(copy.file_name().unwrap(), "notes.md");
        assert!(copy.starts_with(open_copies_dir()));
        assert!(std::fs::metadata(&copy).unwrap().permissions().readonly());
        assert_eq!(std::fs::read(&copy).unwrap(), std::fs::read(&file).unwrap());
        assert_eq!(safe_filename("..\\a:b?.pdf"), "a_b_.pdf");
        assert_eq!(safe_filename("con. "), "con");
        // The shell picks the program by extension: it must match the sniffed bytes.
        assert_eq!(open_name("invoice.pdf.bat", "text/plain"), "invoice.pdf.txt");
        assert_eq!(open_name("evil.lnk", "application/pdf"), "evil.pdf");
        assert_eq!(open_name("scan.PDF", "application/pdf"), "scan.PDF");
        assert_eq!(open_name("README", "text/plain"), "README.txt");
        assert_eq!(open_name("NUL.exe", "application/octet-stream"), "_NUL.bin");
        // Startup removes copies left by an earlier run.
        clear_open_copies();
        assert!(!copy.exists() && !copy.parent().unwrap().exists());
    }

    #[test]
    fn mail_is_off_until_connected_and_filters_turn_nothing_on() {
        use folio_core::contract::MailState;
        let (h, _tmp) = host();
        assert_eq!(h.mail_status().unwrap().state, MailState::Off);
        // Nothing to check while off: no request leaves, nothing fails.
        assert_eq!(h.check_mail_now().unwrap().state, MailState::Off);
        let s = h.set_mail_options(MailOptions { include_images: true, ..MailOptions::default() }).unwrap();
        assert_eq!((s.state, s.options.include_images), (MailState::Off, true));
        // A client ID that is not Google's is refused before any browser opens.
        let req = ConnectMailRequest { client_id: "evil.example".into(), client_secret: String::new(), backfill_days: 0, ..Default::default() };
        assert_eq!(h.connect_mail(req, |_| panic!("opened a browser")).unwrap_err().class(), "invalid");
        // An app-password request that is not well-formed is refused before any connection (the
        // host's own Mail has no fake server: a valid one would reach the network).
        use folio_core::contract::MailMethod;
        for (address, password, server) in [("me@example.org", "pw", ""), ("me@gmail.com", "", ""), ("me@example.org", "pw", "10.0.0.1"), ("me\r\n@gmail.com", "pw", "")] {
            let req = ConnectMailRequest { method: MailMethod::Password, address: address.into(), password: password.into(), server: server.into(), ..Default::default() };
            assert_eq!(h.connect_mail(req, |_| panic!("opened a browser")).unwrap_err().class(), "invalid", "{address:?}");
        }
        // Past mail: only while connected, and only a period and a cap.
        use folio_core::contract::PastMailRequest;
        assert_eq!(h.import_past_mail(PastMailRequest { days: Some(30), cap: 100 }).unwrap_err().class(), "conflict");
        assert_eq!(h.import_past_mail(PastMailRequest { days: None, cap: 0 }).unwrap_err().class(), "invalid");
        // Nothing ran: no progress, and Stop does nothing.
        h.stop_mail_import();
        assert!(h.mail_progress().is_none());
        assert_eq!(h.disconnect_mail().unwrap().state, MailState::Off);
    }

    #[test]
    fn telegram_is_off_until_connected_and_options_turn_nothing_on() {
        use folio_core::contract::{TelegramReceiptMode, TelegramState};
        let (h, _tmp) = host();
        assert_eq!(h.telegram_status().unwrap().state, TelegramState::Off);
        assert_eq!(h.check_telegram_now().unwrap().state, TelegramState::Off);
        let s = h
            .set_telegram_options(TelegramOptions {
                receipt_mode: TelegramReceiptMode::Always,
                reply_confirmations: false,
                translate_receipts_to: "en".into(),
            })
            .unwrap();
        assert_eq!(s.state, TelegramState::Off);
        assert_eq!(s.options.receipt_mode, TelegramReceiptMode::Always);
        assert!(!s.options.reply_confirmations);
        assert_eq!(s.options.translate_receipts_to, "en");
        assert_eq!(
            h.connect_telegram(ConnectTelegramRequest { bot_token: "bad".into() }).unwrap_err().class(),
            "invalid"
        );
        assert_eq!(h.disconnect_telegram().unwrap().state, TelegramState::Off);
    }
}
