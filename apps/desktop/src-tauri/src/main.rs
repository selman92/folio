// No console window in release builds on Windows.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod commands;
mod host;

use std::path::PathBuf;
use std::sync::Arc;

use folio_core::contract::EVENT_NAME;
use host::Host;
use tauri::http::{Response, header};
use tauri::{DragDropEvent, Emitter, Manager, RunEvent, WindowEvent};

/// Drops reach the webview through this event, after the host granted the dropped paths.
const DROP_EVENT: &str = "folio:file-drop";

fn main() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .setup(|app| {
            let data = app.path().app_data_dir()?;
            std::fs::create_dir_all(&data)?;
            let remember = data.join("current-library");
            let handle = app.handle().clone();
            let emit: host::Emit = Arc::new(move |e| {
                let _ = handle.emit(EVENT_NAME, e);
            });
            let dir = library_dir(&data, &remember);
            // A library given by FOLIO_LIBRARY_DIR (scratch, tests) is not remembered: opening
            // another library there must not change which one a normal launch opens.
            let remember = std::env::var_os("FOLIO_LIBRARY_DIR").is_none().then_some(remember);
            let host = Arc::new(Host::open(&dir, emit, remember)?);
            host::clear_open_copies();
            host.start();
            app.manage(host);
            Ok(())
        })
        .register_asynchronous_uri_scheme_protocol(host::SCHEME, |ctx, request, responder| {
            let host = Arc::clone(ctx.app_handle().state::<Arc<Host>>().inner());
            let path = request.uri().path().to_owned();
            commands::render_pool().submit(move || {
                let response = match host.serve_image(&path) {
                    Ok((png, cacheable)) => Response::builder()
                        .header(header::CONTENT_TYPE, "image/png")
                        .header(header::CACHE_CONTROL, if cacheable { "private, max-age=3600" } else { "no-store" })
                        .body(png),
                    Err(e) => Response::builder().status(host::image_status(&e)).body(Vec::new()),
                };
                responder.respond(response.expect("static headers are valid"));
            });
        })
        .on_window_event(|window, event| {
            let WindowEvent::DragDrop(drop) = event else { return };
            let payload = match drop {
                DragDropEvent::Enter { paths, .. } => serde_json::json!({ "type": "enter", "paths": paths }),
                DragDropEvent::Drop { paths, .. } => {
                    let granted = window.state::<Arc<Host>>().grant(paths.iter().cloned());
                    serde_json::json!({ "type": "drop", "paths": granted })
                }
                DragDropEvent::Leave => serde_json::json!({ "type": "leave" }),
                _ => return,
            };
            let _ = window.emit(DROP_EVENT, payload);
        })
        .invoke_handler(commands::handler())
        .build(tauri::generate_context!())
        .expect("error while building Folio");
    app.run(|app, event| {
        if let RunEvent::Exit = event {
            if let Some(host) = app.try_state::<Arc<Host>>() {
                host.shutdown();
            }
        }
    });
}

/// `FOLIO_LIBRARY_DIR` (scratch libraries, tests), else the library opened last, else
/// `<app data>/library`.
fn library_dir(data: &std::path::Path, remember: &std::path::Path) -> PathBuf {
    if let Some(dir) = std::env::var_os("FOLIO_LIBRARY_DIR") {
        return dir.into();
    }
    std::fs::read_to_string(remember)
        .ok()
        .map(|s| PathBuf::from(s.trim()))
        .filter(|d| d.join("folio.db").is_file())
        .unwrap_or_else(|| data.join("library"))
}
