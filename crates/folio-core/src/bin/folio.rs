//! Headless CLI over folio-core. Prints contract JSON on stdout, errors as `{class, message}`
//! JSON on stderr.
//!
//!   folio status   <library-dir>
//!   folio list     <library-dir>
//!   folio search   <library-dir> <text...>
//!   folio import   <library-dir> <path...>
//!   folio work     <library-dir>                       run queued jobs until idle
//!   folio get-page <library-dir> <revision-id> <page> [highlight text...]
//!   folio notes    <library-dir> <document-id>
//!   folio add-note <library-dir> <document-id> <text...>
//!   folio backup   <library-dir> <destination-dir>     passphrase from FOLIO_PASSPHRASE
//!   folio restore  <archive> <empty-target-dir>        passphrase from FOLIO_PASSPHRASE

use std::process::ExitCode;

use folio_core::contract::{
    AddNoteRequest, BackupRequest, DuplicatePolicy, Filters, GetPageRequest, ImportBatchRequest, ListDocumentsRequest,
    RestoreRequest, ScaleBucket, Scope, SearchRequest, SortOrder,
};
use folio_core::db::{Library, new_id};
use folio_core::error::FolioError;
use folio_core::{backup, catalog, extract, import, jobs, search, store};
use serde::Serialize;

const USAGE: &str = "usage: folio <status|list|search|import|work|get-page|notes|add-note|backup|restore> <library-dir|archive> [args...]";

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let [command, dir, rest @ ..] = args.as_slice() else {
        eprintln!("{USAGE}");
        return ExitCode::from(2);
    };
    match run(command, dir, rest) {
        Ok(json) => {
            println!("{json}");
            ExitCode::SUCCESS
        }
        Err(e) => {
            eprintln!("{}", serde_json::to_string(&e).unwrap_or_else(|_| e.to_string()));
            ExitCode::FAILURE
        }
    }
}

fn json(value: &impl Serialize) -> Result<String, FolioError> {
    Ok(serde_json::to_string_pretty(value)?)
}

/// The passphrase never goes on the command line, where other processes could read it.
fn passphrase() -> Result<String, FolioError> {
    std::env::var("FOLIO_PASSPHRASE")
        .ok()
        .filter(|p| !p.is_empty())
        .ok_or_else(|| FolioError::Invalid("set FOLIO_PASSPHRASE to the backup passphrase".into()))
}

fn run(command: &str, dir: &str, rest: &[String]) -> Result<String, FolioError> {
    if command == "restore" {
        let [target] = rest else { return Err(FolioError::Invalid(USAGE.into())) };
        let req = RestoreRequest { archive_path: dir.into(), target_dir: target.clone(), passphrase: passphrase()? };
        return json(&backup::restore_backup(req)?);
    }
    let lib = Library::open(dir)?;
    match command {
        "status" => json(&store::library_status(&lib)?),
        "list" => json(&search::list_documents(
            &lib,
            ListDocumentsRequest {
                scope: Scope::Library,
                filters: Filters::default(),
                sort: SortOrder::Newest,
                cursor: None,
                limit: 100,
            },
        )?),
        "search" => json(&search::search(
            &lib,
            SearchRequest {
                request_id: "cli".into(),
                text: rest.join(" "),
                scope: Scope::Library,
                filters: Filters::default(),
                sort: SortOrder::Relevance,
                cursor: None,
                limit: 30,
            },
        )?),
        "import" => json(&import::import_batch(
            &lib,
            ImportBatchRequest {
                paths: rest.to_vec(),
                keep_subfolders: true,
                target_folder_id: None,
                on_duplicate: DuplicatePolicy::Skip,
                idempotency_key: new_id("cli"),
            },
        )?),
        "work" => {
            // Not `store::reconcile`: the desktop app may be working on this library too.
            jobs::reclaim_expired(&lib)?;
            let mut ran = 0;
            while jobs::run_next(&lib)? {
                ran += 1;
            }
            Ok(format!("{{\"jobsRun\": {ran}, \"status\": {}}}", json(&store::library_status(&lib)?)?))
        }
        "get-page" => {
            let [revision_id, page, highlight @ ..] = rest else { return Err(FolioError::Invalid(USAGE.into())) };
            let page = page.parse().map_err(|_| FolioError::Invalid(format!("{page} is not a page number")))?;
            let highlight = (!highlight.is_empty()).then(|| highlight.join(" "));
            json(&extract::get_page(&lib, GetPageRequest { revision_id: revision_id.clone(), page, scale: ScaleBucket::X1, highlight })?)
        }
        "notes" => {
            let [document_id] = rest else { return Err(FolioError::Invalid(USAGE.into())) };
            json(&catalog::list_notes(&lib, document_id)?)
        }
        "add-note" => {
            let [document_id, text @ ..] = rest else { return Err(FolioError::Invalid(USAGE.into())) };
            let req = AddNoteRequest { document_id: document_id.clone(), body: text.join(" "), mutation_id: new_id("cli") };
            json(&catalog::add_note(&lib, req)?)
        }
        "backup" => {
            let [destination_dir] = rest else { return Err(FolioError::Invalid(USAGE.into())) };
            json(&backup::backup_now(&lib, BackupRequest { destination_dir: destination_dir.clone(), passphrase: passphrase()? })?)
        }
        _ => Err(FolioError::Invalid(USAGE.into())),
    }
}
