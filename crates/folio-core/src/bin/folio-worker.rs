//! Extraction worker: parses, renders and OCRs one untrusted file per process, so a crash
//! or hang never reaches the host. Spawned by `folio_core::extract`; reads one JSON request
//! on stdin and answers with JSON lines on stdout.

fn main() -> std::process::ExitCode {
    folio_core::extract::worker_main()
}
