//! The one error type crossing the contract. Serializes as `{ class, message }` so the UI
//! branches on `class`.

use serde::{Deserialize, Serialize};
use ts_rs::TS;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "class", content = "message", rename_all = "camelCase")]
#[ts(export)]
pub enum FolioError {
    NotFound(String),
    /// Expected version did not match; refetch and retry.
    Conflict(String),
    /// The request itself is wrong (validation, unknown ID in a filter, cycle).
    Invalid(String),
    /// Cursor no longer matches the query or index generation; restart from the top.
    StaleCursor(String),
    NeedsPassword(String),
    OutOfSpace(String),
    /// Format or library version this build cannot handle.
    Unsupported(String),
    Io(String),
    Database(String),
    Internal(String),
}

impl FolioError {
    /// The `class` value as serialized, e.g. `notFound`.
    pub fn class(&self) -> &'static str {
        match self {
            Self::NotFound(_) => "notFound",
            Self::Conflict(_) => "conflict",
            Self::Invalid(_) => "invalid",
            Self::StaleCursor(_) => "staleCursor",
            Self::NeedsPassword(_) => "needsPassword",
            Self::OutOfSpace(_) => "outOfSpace",
            Self::Unsupported(_) => "unsupported",
            Self::Io(_) => "io",
            Self::Database(_) => "database",
            Self::Internal(_) => "internal",
        }
    }

    pub fn message(&self) -> &str {
        match self {
            Self::NotFound(m)
            | Self::Conflict(m)
            | Self::Invalid(m)
            | Self::StaleCursor(m)
            | Self::NeedsPassword(m)
            | Self::OutOfSpace(m)
            | Self::Unsupported(m)
            | Self::Io(m)
            | Self::Database(m)
            | Self::Internal(m) => m,
        }
    }
}

impl std::fmt::Display for FolioError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.class(), self.message())
    }
}

impl std::error::Error for FolioError {}

impl From<rusqlite::Error> for FolioError {
    fn from(e: rusqlite::Error) -> Self {
        match e {
            rusqlite::Error::QueryReturnedNoRows => Self::NotFound(e.to_string()),
            rusqlite::Error::SqliteFailure(f, _) if f.code == rusqlite::ErrorCode::DiskFull => {
                Self::OutOfSpace(e.to_string())
            }
            _ => Self::Database(e.to_string()),
        }
    }
}

impl From<std::io::Error> for FolioError {
    fn from(e: std::io::Error) -> Self {
        match e.kind() {
            std::io::ErrorKind::NotFound => Self::NotFound(e.to_string()),
            std::io::ErrorKind::StorageFull => Self::OutOfSpace(e.to_string()),
            _ => Self::Io(e.to_string()),
        }
    }
}

impl From<serde_json::Error> for FolioError {
    fn from(e: serde_json::Error) -> Self {
        Self::Internal(e.to_string())
    }
}
