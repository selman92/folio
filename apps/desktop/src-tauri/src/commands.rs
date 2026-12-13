//! One Tauri command per `DocumentClient` operation (names as `tauriClient.ts` calls them).
//! Each runs on the blocking pool, never the UI thread, and fails with `FolioError`
//! (`{ class, message }`); a panic in the core becomes an `internal` error.

use std::path::PathBuf;
use std::sync::mpsc::{Sender, channel};
use std::sync::{Arc, Mutex, OnceLock};

use folio_core::contract::*;
use folio_core::error::FolioError;
use folio_core::{catalog, import, jobs, search, settings, store, suggest, watch};
use serde::Deserialize;
use tauri::{AppHandle, Manager, State, WebviewWindow};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use tauri_plugin_opener::OpenerExt;

use crate::host::Host;

type H<'a> = State<'a, Arc<Host>>;
type R<T> = Result<T, FolioError>;

async fn run<T: Send + 'static>(h: &H<'_>, f: impl FnOnce(&Host) -> R<T> + Send + 'static) -> R<T> {
    let host = Arc::clone(h.inner());
    tauri::async_runtime::spawn_blocking(move || f(&host))
        .await
        .unwrap_or_else(|e| Err(FolioError::Internal(format!("command failed: {e}"))))
}

pub fn handler() -> impl Fn(tauri::ipc::Invoke) -> bool + Send + Sync + 'static {
    tauri::generate_handler![
        list_documents, search, get_document, get_page, sidebar, library_status, get_home_summary, get_suggestion,
        import_preview, update_document, bulk_update, trash_documents, restore_documents,
        purge_documents, undo, review_suggestion, unlock_document, import_batch, import_scan,
        parse_receipt, import_receipt, list_pending_receipt_renders, finalize_receipt_render, start_phone_capture,
        stop_phone_capture, phone_capture_status,
        cancel_import, set_processing_paused, retry_failed, list_failures, prioritize,
        get_watch_folder, set_watch_folder, export_documents, backup_now, backup_status,
        restore_backup, get_settings, update_settings, enable_cli_provider, request_suggestion,
        preview_suggestion_payload, detect_cli_agents, pick_import_paths, pick_directory,
        pick_file, open_original, open_source_scan, reveal_library_folder, open_library, save_folder,
        save_category, save_tag, save_person, save_saved_view, delete_entity,
        list_notes, add_note, update_note, delete_note,
        // Mail intake
        get_mail_status, connect_mail, disconnect_mail, set_mail_options, check_mail_now, get_mail_source,
        import_past_mail, get_mail_progress, stop_mail_import,
        // Telegram intake
        get_telegram_status, connect_telegram, disconnect_telegram, set_telegram_options, check_telegram_now, get_telegram_source,
    ]
}

// Queries ------------------------------------------------------------------------------

#[tauri::command]
async fn list_documents(h: H<'_>, req: ListDocumentsRequest) -> R<DocumentPage> {
    run(&h, move |h| {
        let lib = h.lib();
        let mut page = search::list_documents(&lib, req)?;
        h.fill_all(&lib, &mut page.items)?;
        Ok(page)
    })
    .await
}

#[tauri::command]
async fn search(h: H<'_>, req: SearchRequest) -> R<SearchResponse> {
    run(&h, move |h| {
        let lib = h.lib();
        let mut res = search::search(&lib, req)?;
        h.fill_all(&lib, res.hits.iter_mut().map(|hit| &mut hit.document))?;
        Ok(res)
    })
    .await
}

#[tauri::command]
async fn get_document(h: H<'_>, document_id: String) -> R<DocumentRecord> {
    run(&h, move |h| {
        let lib = h.lib();
        let mut doc = catalog::get_document(&lib, &document_id)?;
        h.fill(&lib, &mut doc)?;
        Ok(doc)
    })
    .await
}

#[tauri::command]
async fn get_page(h: H<'_>, req: GetPageRequest) -> R<PageView> {
    run(&h, move |h| h.get_page(req)).await
}

#[tauri::command]
async fn sidebar(h: H<'_>) -> R<SidebarSummary> {
    run(&h, |h| catalog::sidebar(&h.lib())).await
}

#[tauri::command]
async fn library_status(h: H<'_>) -> R<LibraryStatus> {
    run(&h, |h| store::library_status(&h.lib())).await
}

#[tauri::command]
async fn get_home_summary(h: H<'_>) -> R<HomeSummary> {
    run(&h, |h| {
        let lib = h.lib();
        let mut summary = catalog::home_summary(&lib)?;
        h.fill_all(&lib, &mut summary.needs_review_items)?;
        Ok(summary)
    })
    .await
}

#[tauri::command]
async fn get_suggestion(h: H<'_>, document_id: String) -> R<Option<Suggestion>> {
    run(&h, move |h| catalog::get_suggestion(&h.lib(), &document_id)).await
}

#[tauri::command]
async fn import_preview(h: H<'_>, req: ImportPreviewRequest) -> R<ImportPreview> {
    run(&h, move |h| h.import_preview(req)).await
}

#[tauri::command]
async fn list_notes(h: H<'_>, document_id: String) -> R<Vec<DocumentNote>> {
    run(&h, move |h| catalog::list_notes(&h.lib(), &document_id)).await
}

// Document mutations ---------------------------------------------------------------------

#[tauri::command]
async fn update_document(h: H<'_>, req: UpdateDocumentRequest) -> R<UpdateOutcome> {
    run(&h, move |h| {
        let lib = h.lib();
        let mut out = catalog::update_document(&lib, req)?;
        h.fill_outcome(&lib, &mut out)?;
        Ok(out)
    })
    .await
}

#[tauri::command]
async fn bulk_update(h: H<'_>, req: BulkUpdateRequest) -> R<ChangeReceipt> {
    run(&h, move |h| catalog::bulk_update(&h.lib(), req)).await
}

#[tauri::command]
async fn trash_documents(h: H<'_>, req: DocumentIdsRequest) -> R<ChangeReceipt> {
    run(&h, move |h| catalog::trash_documents(&h.lib(), req)).await
}

#[tauri::command]
async fn restore_documents(h: H<'_>, req: DocumentIdsRequest) -> R<ChangeReceipt> {
    run(&h, move |h| catalog::restore_documents(&h.lib(), req)).await
}

#[tauri::command]
async fn purge_documents(h: H<'_>, req: DocumentIdsRequest) -> R<ChangeReceipt> {
    run(&h, move |h| store::purge_documents(&h.lib(), req)).await
}

#[tauri::command]
async fn undo(h: H<'_>, undo_id: String) -> R<UndoReport> {
    run(&h, move |h| catalog::undo(&h.lib(), &undo_id)).await
}

#[tauri::command]
async fn review_suggestion(h: H<'_>, req: ReviewSuggestionRequest) -> R<UpdateOutcome> {
    run(&h, move |h| {
        let lib = h.lib();
        let mut out = catalog::review_suggestion(&lib, req)?;
        h.fill_outcome(&lib, &mut out)?;
        Ok(out)
    })
    .await
}

#[tauri::command]
async fn unlock_document(h: H<'_>, req: UnlockRequest) -> R<DocumentRecord> {
    run(&h, move |h| h.unlock(req)).await
}

#[tauri::command]
async fn add_note(h: H<'_>, req: AddNoteRequest) -> R<NoteOutcome> {
    run(&h, move |h| catalog::add_note(&h.lib(), req)).await
}

#[tauri::command]
async fn update_note(h: H<'_>, req: UpdateNoteRequest) -> R<NoteOutcome> {
    run(&h, move |h| catalog::update_note(&h.lib(), req)).await
}

#[tauri::command]
async fn delete_note(h: H<'_>, req: DeleteNoteRequest) -> R<ChangeReceipt> {
    run(&h, move |h| catalog::delete_note(&h.lib(), req)).await
}

// Import and processing ------------------------------------------------------------------

#[tauri::command]
async fn import_batch(h: H<'_>, req: ImportBatchRequest) -> R<ImportBatchReceipt> {
    run(&h, move |h| h.import_batch(req)).await
}

#[tauri::command]
async fn import_scan(h: H<'_>, req: ImportScanRequest) -> R<ImportBatchReceipt> {
    run(&h, move |h| h.import_scan(req)).await
}

#[tauri::command]
async fn parse_receipt(h: H<'_>, req: ParseReceiptRequest) -> R<ParsedReceipt> {
    run(&h, move |h| h.parse_receipt(req)).await
}

#[tauri::command]
async fn import_receipt(h: H<'_>, req: ImportReceiptRequest) -> R<ImportBatchReceipt> {
    run(&h, move |h| h.import_receipt(req)).await
}

#[tauri::command]
async fn list_pending_receipt_renders(h: H<'_>) -> R<Vec<PendingReceiptRender>> {
    run(&h, |h| folio_core::scan::list_pending_receipt_renders(&h.lib())).await
}

#[tauri::command]
async fn finalize_receipt_render(h: H<'_>, req: FinalizeReceiptRenderRequest) -> R<()> {
    run(&h, move |h| folio_core::scan::finalize_receipt_render(&h.lib(), req)).await
}

/// Listens for a phone on the LAN until `stop_phone_capture` (or exit); see `folio_core::capture`.
#[tauri::command]
async fn start_phone_capture(h: H<'_>, app: AppHandle) -> R<PhoneCaptureSession> {
    let data = app.path().app_data_dir().map_err(|e| FolioError::Io(format!("no app data folder: {e}")))?;
    run(&h, move |h| h.start_phone_capture(&data)).await
}

#[tauri::command]
async fn stop_phone_capture(h: H<'_>) -> R<()> {
    run(&h, |h| {
        h.stop_phone_capture();
        Ok(())
    })
    .await
}

/// Documents received since `start_phone_capture`.
#[tauri::command]
async fn phone_capture_status(h: H<'_>) -> R<u32> {
    run(&h, |h| Ok(h.phone_capture_received())).await
}

#[tauri::command]
async fn cancel_import(h: H<'_>, batch_id: String) -> R<()> {
    run(&h, move |h| import::cancel_batch(&h.lib(), &batch_id)).await
}

#[tauri::command]
async fn set_processing_paused(h: H<'_>, paused: bool) -> R<()> {
    run(&h, move |h| h.set_paused(paused)).await
}

#[tauri::command]
async fn retry_failed(h: H<'_>, req: RetryFailedRequest) -> R<u32> {
    run(&h, move |h| jobs::retry_failed(&h.lib(), req)).await
}

#[tauri::command]
async fn list_failures(h: H<'_>) -> R<Vec<JobFailure>> {
    run(&h, |h| jobs::list_failures(&h.lib())).await
}

#[tauri::command]
async fn prioritize(h: H<'_>, req: PrioritizeRequest) -> R<u32> {
    run(&h, move |h| jobs::prioritize(&h.lib(), &req.revision_id, req.page)).await
}

#[tauri::command]
async fn get_watch_folder(h: H<'_>) -> R<Option<WatchFolderStatus>> {
    run(&h, |h| watch::get_watch_folder(&h.lib())).await
}

#[tauri::command]
async fn set_watch_folder(h: H<'_>, req: SetWatchFolderRequest) -> R<Option<WatchFolderStatus>> {
    run(&h, move |h| h.set_watch_folder(req)).await
}

// Export, backup, settings, suggestions ---------------------------------------------------

#[tauri::command]
async fn export_documents(h: H<'_>, req: ExportRequest) -> R<ExportReceipt> {
    run(&h, move |h| h.export_documents(req)).await
}

#[tauri::command]
async fn backup_now(h: H<'_>, req: BackupRequest) -> R<BackupReceipt> {
    run(&h, move |h| h.backup_now(req)).await
}

#[tauri::command]
async fn backup_status(h: H<'_>) -> R<BackupStatus> {
    run(&h, |h| folio_core::backup::backup_status(&h.lib())).await
}

#[tauri::command]
async fn restore_backup(h: H<'_>, req: RestoreRequest) -> R<RestoreReceipt> {
    run(&h, move |h| h.restore_backup(req)).await
}

#[tauri::command]
async fn get_settings(h: H<'_>) -> R<Settings> {
    run(&h, |h| settings::get(&h.lib())).await
}

#[tauri::command]
async fn update_settings(h: H<'_>, settings: Settings) -> R<Settings> {
    run(&h, move |h| settings::update(&h.lib(), settings)).await
}

/// Host only: the confirmation is a native dialog drawn by this process, which the webview
/// can neither draw nor click. It names the resolved program and its exact arguments.
#[tauri::command]
async fn enable_cli_provider(h: H<'_>, window: WebviewWindow, req: EnableCliProviderRequest) -> R<Settings> {
    run(&h, move |h| {
        suggest::enable_cli_provider(&h.lib(), req, |prompt| {
            window
                .dialog()
                .message(cli_confirmation(prompt))
                .title("Run a program for suggestions?")
                .kind(MessageDialogKind::Warning)
                .buttons(MessageDialogButtons::OkCancelCustom("Run this program".into(), "Cancel".into()))
                .parent(&window)
                .blocking_show()
        })
    })
    .await
}

/// Program and arguments verbatim (core has refused control and invisible characters and
/// bounded the length); arguments as a quoted list so none can pose as another.
fn cli_confirmation(p: &suggest::CliPrompt) -> String {
    format!(
        "Folio will start this program and send it the text of every document you ask for suggestions on. \
         Programs like this usually pass that text to a cloud AI service.\n\nProgram:\n{}\n\nArguments:\n{:?}\n\n\
         Continue only if you recognise this program and trust it with your documents.",
        p.program, p.args
    )
}

#[tauri::command]
async fn request_suggestion(h: H<'_>, document_id: String) -> R<()> {
    run(&h, move |h| suggest::request_suggestion(&h.lib(), &document_id)).await
}

#[tauri::command]
async fn preview_suggestion_payload(h: H<'_>, document_id: String) -> R<SuggestionPayloadPreview> {
    run(&h, move |h| suggest::preview_payload(&h.lib(), &document_id)).await
}

#[tauri::command]
async fn detect_cli_agents(h: H<'_>) -> R<Vec<CliAgentInfo>> {
    run(&h, |_| suggest::detect_cli_agents()).await
}

// Catalog ---------------------------------------------------------------------------------

#[tauri::command]
async fn save_folder(h: H<'_>, req: FolderInput) -> R<Folder> {
    run(&h, move |h| catalog::save_folder(&h.lib(), req)).await
}

#[tauri::command]
async fn save_category(h: H<'_>, req: CategoryInput) -> R<Category> {
    run(&h, move |h| catalog::save_category(&h.lib(), req)).await
}

#[tauri::command]
async fn save_tag(h: H<'_>, req: TagInput) -> R<Tag> {
    run(&h, move |h| catalog::save_tag(&h.lib(), req)).await
}

#[tauri::command]
async fn save_person(h: H<'_>, req: PersonInput) -> R<Person> {
    run(&h, move |h| catalog::save_person(&h.lib(), req)).await
}

#[tauri::command]
async fn save_saved_view(h: H<'_>, req: SavedViewInput) -> R<SavedView> {
    run(&h, move |h| catalog::save_saved_view(&h.lib(), req)).await
}

#[tauri::command]
async fn delete_entity(h: H<'_>, req: DeleteEntityRequest) -> R<ChangeReceipt> {
    run(&h, move |h| catalog::delete_entity(&h.lib(), req)).await
}

// Host only: native pickers and the OS shell ----------------------------------------------

/// A native file-dialog filter from the webview.
#[derive(Deserialize)]
struct FileFilter {
    name: String,
    extensions: Vec<String>,
}

fn paths(picked: Option<Vec<tauri_plugin_dialog::FilePath>>) -> Vec<PathBuf> {
    picked.unwrap_or_default().into_iter().filter_map(|p| p.into_path().ok()).collect()
}

/// Every picker grants what the user chose, so later requests may name it.
#[tauri::command]
async fn pick_import_paths(h: H<'_>, window: WebviewWindow, kind: String) -> R<Vec<String>> {
    run(&h, move |h| {
        let d = window.dialog().file().set_parent(&window);
        let picked = match kind.as_str() {
            "files" => paths(d.blocking_pick_files()),
            "images" => paths(d.add_filter("Images", &["jpg", "jpeg", "png", "tif", "tiff"]).blocking_pick_files()),
            "receipt" => paths(d.add_filter("Receipts (Images & PDF)", &["jpg", "jpeg", "png", "tif", "tiff", "pdf"]).blocking_pick_files()),
            "folder" => paths(d.blocking_pick_folder().map(|p| vec![p])),
            _ => return Err(FolioError::Invalid(format!("unknown picker kind {kind}"))),
        };
        Ok(h.grant(picked))
    })
    .await
}

#[tauri::command]
async fn pick_directory(h: H<'_>, window: WebviewWindow) -> R<Option<String>> {
    run(&h, move |h| {
        let picked = paths(window.dialog().file().set_parent(&window).blocking_pick_folder().map(|p| vec![p]));
        Ok(h.grant(picked).pop())
    })
    .await
}

#[tauri::command]
async fn pick_file(h: H<'_>, window: WebviewWindow, filters: Vec<FileFilter>) -> R<Option<String>> {
    run(&h, move |h| {
        let mut d = window.dialog().file().set_parent(&window);
        for f in &filters {
            let ext: Vec<&str> = f.extensions.iter().map(String::as_str).collect();
            d = d.add_filter(&f.name, &ext);
        }
        Ok(h.grant(paths(d.blocking_pick_file().map(|p| vec![p]))).pop())
    })
    .await
}

#[tauri::command]
async fn open_original(h: H<'_>, app: AppHandle, document_id: String) -> R<()> {
    run(&h, move |h| {
        let copy = h.original_copy(&document_id)?;
        app.opener()
            .open_path(copy.to_string_lossy(), None::<&str>)
            .map_err(|e| FolioError::Io(format!("could not open the original: {e}")))
    })
    .await
}

#[tauri::command]
async fn open_source_scan(h: H<'_>, app: AppHandle, document_id: String) -> R<()> {
    run(&h, move |h| {
        let copy = h.source_scan_copy(&document_id)?;
        app.opener()
            .open_path(copy.to_string_lossy(), None::<&str>)
            .map_err(|e| FolioError::Io(format!("could not open the source scan: {e}")))
    })
    .await
}

#[tauri::command]
async fn reveal_library_folder(h: H<'_>, app: AppHandle) -> R<()> {
    run(&h, move |h| {
        app.opener()
            .reveal_item_in_dir(h.lib().root())
            .map_err(|e| FolioError::Io(format!("could not show the library folder: {e}")))
    })
    .await
}

#[tauri::command]
async fn open_library(h: H<'_>, library_dir: String) -> R<LibraryStatus> {
    run(&h, move |h| h.open_library(&library_dir)).await
}

// Page images --------------------------------------------------------------------------

type Task = Box<dyn FnOnce() + Send>;

/// A few threads that render page images for the custom protocol, so a grid of covers
/// cannot start dozens of extraction workers at once.
// ponytail: FIFO; give the open page priority over covers if scrolling a grid delays it.
pub struct RenderPool(Mutex<Sender<Task>>);

const RENDER_THREADS: usize = 4;

impl RenderPool {
    pub fn submit(&self, task: impl FnOnce() + Send + 'static) {
        let _ = self.0.lock().unwrap_or_else(|e| e.into_inner()).send(Box::new(task));
    }
}

pub fn render_pool() -> &'static RenderPool {
    static POOL: OnceLock<RenderPool> = OnceLock::new();
    POOL.get_or_init(|| {
        let (tx, rx) = channel::<Task>();
        let rx = Arc::new(Mutex::new(rx));
        for i in 0..RENDER_THREADS {
            let rx = Arc::clone(&rx);
            std::thread::Builder::new()
                .name(format!("folio-render-{i}"))
                .spawn(move || loop {
                    let task = rx.lock().unwrap_or_else(|e| e.into_inner()).recv();
                    match task {
                        // A panic in one render must not take the thread (and the pool) down.
                        Ok(task) => drop(std::panic::catch_unwind(std::panic::AssertUnwindSafe(task))),
                        Err(_) => break,
                    }
                })
                .expect("spawning a render thread");
        }
        RenderPool(Mutex::new(tx))
    })
}

// Mail intake --------------------------------------------------------------------------------

#[tauri::command]
async fn get_mail_status(h: H<'_>) -> R<MailStatus> {
    run(&h, |h| h.mail_status()).await
}

/// Host only: the confirmation is a native dialog drawn by this process (the webview can
/// neither draw nor click it) saying what leaves the computer. With an app password it names
/// the address and the mail server (validated by the core first) before anything connects;
/// with Google, only then does the consent page open in the default browser. Resolves once
/// connected, or fails with `conflict` when declined here or on Google's page.
#[tauri::command]
async fn connect_mail(h: H<'_>, app: AppHandle, window: WebviewWindow, req: ConnectMailRequest) -> R<MailStatus> {
    run(&h, move |h| {
        let (title, text, ok, cancelled) = match folio_core::mail::password_target(&req)? {
            Some((address, server)) => {
                ("Connect this mailbox?", password_disclosure(&address, &server), "Connect", "connecting the mailbox was cancelled")
            }
            None => ("Connect Gmail?", MAIL_DISCLOSURE.to_owned(), "Continue in browser", "connecting Gmail was cancelled"),
        };
        let yes = window
            .dialog()
            .message(text)
            .title(title)
            .kind(MessageDialogKind::Info)
            .buttons(MessageDialogButtons::OkCancelCustom(ok.into(), "Cancel".into()))
            .parent(&window)
            .blocking_show();
        if !yes {
            return Err(FolioError::Conflict(cancelled.into()));
        }
        h.connect_mail(req, |url| {
            app.opener().open_url(url, None::<&str>).map_err(|e| FolioError::Io(format!("could not open the browser: {e}")))
        })
    })
    .await
}

const MAIL_DISCLOSURE: &str = "Folio will open Google's sign-in page in your browser. If you allow it there, \
Folio gets read-only access to this Gmail account.\n\n\
While Folio is running, it asks Google's Gmail API every few minutes for new messages, reads their sender, \
subject and date, and downloads PDF attachments (and images, if you turned that on) into your Inbox. \
Nothing is uploaded, sent, changed or deleted in your mailbox, and message text is never imported.\n\n\
The sign-in is kept in this computer's credential store, never in your library or its backups. \
Disconnect any time in Settings, Mail.";

/// The app-password route's confirmation: who, where, and what an app password allows.
fn password_disclosure(address: &str, server: &str) -> String {
    format!(
        "Folio will sign in to {server} as {address} with the app password you entered, over an encrypted connection.\n\n\
         An app password gives full access to this mailbox. Folio only reads: it opens folders read-only and never sends, \
         changes, moves or deletes mail.\n\n\
         While Folio is running, it checks every few minutes for new messages, reads their sender, subject and date, and \
         downloads PDF attachments (and images, if you turned that on) into your Inbox. Message text is never imported.\n\n\
         The app password is kept in this computer's credential store, never in your library or its backups. Disconnect any \
         time in Settings, Mail; you can also revoke the app password in your account's security settings."
    )
}

#[tauri::command]
async fn disconnect_mail(h: H<'_>) -> R<MailStatus> {
    run(&h, |h| h.disconnect_mail()).await
}

#[tauri::command]
async fn set_mail_options(h: H<'_>, options: MailOptions) -> R<MailStatus> {
    run(&h, move |h| h.set_mail_options(options)).await
}

#[tauri::command]
async fn check_mail_now(h: H<'_>) -> R<MailStatus> {
    run(&h, |h| h.check_mail_now()).await
}

/// On a blocking worker like "Check now"; it runs to its end even if Settings is closed.
#[tauri::command]
async fn import_past_mail(h: H<'_>, req: PastMailRequest) -> R<PastMailResult> {
    run(&h, move |h| h.import_past_mail(req)).await
}

/// The running mail import, or the last one since Folio started (`mailProgress` events after).
#[tauri::command]
fn get_mail_progress(h: H<'_>) -> Option<MailProgress> {
    h.mail_progress()
}

/// Stops a running past-mail import before its next message; nothing otherwise.
#[tauri::command]
fn stop_mail_import(h: H<'_>) {
    h.stop_mail_import();
}

#[tauri::command]
async fn get_mail_source(h: H<'_>, document_id: String) -> R<Option<MailSource>> {
    run(&h, move |h| folio_core::mail::source(&h.lib(), &document_id)).await
}

// Telegram intake -------------------------------------------------------------------------

#[tauri::command]
async fn get_telegram_status(h: H<'_>) -> R<TelegramStatus> {
    run(&h, |h| h.telegram_status()).await
}

/// Host only: native confirmation before Folio starts contacting `api.telegram.org` with the
/// user's bot token.
#[tauri::command]
async fn connect_telegram(h: H<'_>, window: WebviewWindow, req: ConnectTelegramRequest) -> R<TelegramStatus> {
    run(&h, move |h| {
        let yes = window
            .dialog()
            .message(TELEGRAM_DISCLOSURE)
            .title("Connect Telegram bot?")
            .kind(MessageDialogKind::Info)
            .buttons(MessageDialogButtons::OkCancelCustom("Connect bot".into(), "Cancel".into()))
            .parent(&window)
            .blocking_show();
        if !yes {
            return Err(FolioError::Conflict("connecting Telegram was cancelled".into()));
        }
        h.connect_telegram(req)
    })
    .await
}

const TELEGRAM_DISCLOSURE: &str = "Folio will connect to api.telegram.org using this bot token and wait for \
your private /start pairing code.\n\n\
While Folio is running, it checks Telegram every few seconds and downloads documents, photos, and receipts \
from your paired chat into your Inbox. Files sent to a Telegram bot transit Telegram's servers (not end-to-end \
encrypted), and unpolled messages expire on Telegram after about 24 hours when Folio is closed.\n\n\
The bot token is kept in this computer's credential store, never in your library or its backups. \
Disconnect any time in Settings, Telegram.";

#[tauri::command]
async fn disconnect_telegram(h: H<'_>) -> R<TelegramStatus> {
    run(&h, |h| h.disconnect_telegram()).await
}

#[tauri::command]
async fn set_telegram_options(h: H<'_>, options: TelegramOptions) -> R<TelegramStatus> {
    run(&h, move |h| h.set_telegram_options(options)).await
}

#[tauri::command]
async fn check_telegram_now(h: H<'_>) -> R<TelegramStatus> {
    run(&h, |h| h.check_telegram_now()).await
}

#[tauri::command]
async fn get_telegram_source(h: H<'_>, document_id: String) -> R<Option<TelegramSource>> {
    run(&h, move |h| folio_core::telegram::source(&h.lib(), &document_id)).await
}
