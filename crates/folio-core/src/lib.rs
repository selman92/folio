//! Folio core: storage, catalog, indexing and jobs for one local library. Linked into the
//! desktop host and the `folio` CLI, so every operation also runs headless.
//!
//! Shared (change only through the orchestrator): `contract`, `error`, `db`, `settings`.
//! Track-owned (plan §12): `store`, `import`, `jobs` (A, then G for the job pipeline),
//! `extract` (B), `search` (C), `catalog` (D). Tracks add schema as
//! `src/db/migrations/00N_<track>.sql`.

/// Backup and restore. Track H.
pub mod backup;
/// Capture from phone: an upload-only HTTPS listener while its dialog is open.
pub mod capture;
pub mod catalog;
pub mod contract;
pub mod db;
pub mod error;
/// Portable export. Track H.
pub mod export;
pub mod extract;
pub mod import;
pub mod jobs;
/// Scan assembly: picked images become one document. Track M.
pub mod scan;
pub mod search;
/// Per-library settings. Shared; built in Wave 2 prep.
pub mod settings;
pub mod store;
/// Suggestions: rules and the CLI-agent provider. Track I.
pub mod suggest;
/// Watch folder intake. Track M.
pub mod watch;
/// Gmail intake: new mail's attachments into the Inbox.
pub mod mail;
/// Telegram bot intake: documents and receipt photos sent to a paired bot into the Inbox.
pub mod telegram;
