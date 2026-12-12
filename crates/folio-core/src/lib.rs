//! Folio core: storage, catalog, indexing and jobs for one local library. Linked into the
//! desktop host and the `folio` CLI, so every operation also runs headless.
//!
//! Shared (change only through the orchestrator): `contract`, `error`, `db`.
//! Track-owned (plan §12): `store`, `import`, `jobs` (A), `extract` (B), `search` (C),
//! `catalog` (D). Tracks add schema as `src/db/migrations/00N_<track>.sql`.

pub mod catalog;
pub mod contract;
pub mod db;
pub mod error;
pub mod extract;
pub mod import;
pub mod jobs;
pub mod search;
pub mod store;
