//! Headless CLI over folio-core. Prints contract JSON on stdout.
//!
//!   folio status <library-dir>
//!   folio list   <library-dir>
//!   folio search <library-dir> <text...>
//!   folio import <library-dir> <path...>
//!   folio work   <library-dir>              run queued jobs until idle

use std::process::ExitCode;

use folio_core::contract::{
    DuplicatePolicy, Filters, ImportBatchRequest, ListDocumentsRequest, Scope, SearchRequest, SortOrder,
};
use folio_core::db::{Library, new_id};
use folio_core::error::FolioError;
use folio_core::{import, jobs, search, store};

const USAGE: &str = "usage: folio <status|list|search|import|work> <library-dir> [args...]";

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

fn run(command: &str, dir: &str, rest: &[String]) -> Result<String, FolioError> {
    let lib = Library::open(dir)?;
    let json = match command {
        "status" => serde_json::to_string_pretty(&store::library_status(&lib)?)?,
        "list" => serde_json::to_string_pretty(&search::list_documents(
            &lib,
            ListDocumentsRequest {
                scope: Scope::Library,
                filters: Filters::default(),
                sort: SortOrder::Newest,
                cursor: None,
                limit: 100,
            },
        )?)?,
        "search" => serde_json::to_string_pretty(&search::search(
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
        )?)?,
        "import" => serde_json::to_string_pretty(&import::import_batch(
            &lib,
            ImportBatchRequest {
                paths: rest.to_vec(),
                keep_subfolders: true,
                target_folder_id: None,
                on_duplicate: DuplicatePolicy::Skip,
                idempotency_key: new_id("cli"),
            },
        )?)?,
        "work" => {
            let mut ran = 0;
            while jobs::run_next(&lib)? {
                ran += 1;
            }
            format!("{{\"jobsRun\": {ran}}}")
        }
        _ => return Err(FolioError::Invalid(USAGE.into())),
    };
    Ok(json)
}
