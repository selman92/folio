// No console window in release builds on Windows.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use folio_core::contract::LibraryStatus;
use folio_core::db::Library;
use folio_core::error::FolioError;
use tauri::{Manager, State};

#[tauri::command]
async fn library_status(lib: State<'_, Library>) -> Result<LibraryStatus, FolioError> {
    folio_core::store::library_status(&lib)
}

fn main() {
    tauri::Builder::default()
        .setup(|app| {
            let library = Library::open(app.path().app_data_dir()?.join("library"))?;
            app.manage(library);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![library_status])
        .run(tauri::generate_context!())
        .expect("error while running Folio");
}
