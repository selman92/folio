//! Suggestions (track I): deterministic rules and the CLI-agent provider. Document text is
//! untrusted; provider output is schema-validated here, restricted to candidate IDs, and
//! never links a person unconfirmed (plan §07).
#![allow(unused_variables)] // Wave 2 stubs; remove once implemented.

use crate::contract::{CliAgentInfo, SuggestionPayloadPreview};
use crate::db::Library;
use crate::error::FolioError;

/// `requestSuggestion`: queues a `Suggest` job for the document's current revision.
pub fn request_suggestion(lib: &Library, document_id: &str) -> Result<(), FolioError> {
    todo!("track I")
}

/// Job handler for `JobStage::Suggest` (dispatched by `jobs`): computes and stores a pending
/// suggestion for the document, honouring the AI settings and exclusions.
pub fn generate(lib: &Library, document_id: &str) -> Result<(), FolioError> {
    todo!("track I")
}

/// `previewSuggestionPayload`: exactly what the configured provider would receive.
pub fn preview_payload(lib: &Library, document_id: &str) -> Result<SuggestionPayloadPreview, FolioError> {
    todo!("track I")
}

/// `detectCliAgents`: which CLI presets are installed, with path and version.
pub fn detect_cli_agents() -> Result<Vec<CliAgentInfo>, FolioError> {
    todo!("track I")
}
