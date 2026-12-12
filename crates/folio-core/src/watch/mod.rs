//! Watch folder (track M): opt-in, stable-size check, retry for incomplete writes, the
//! managed library excluded, a per-file import ledger; scanner output is left in place.
#![allow(unused_variables)] // Wave 2 stubs; remove once implemented.

use crate::contract::{SetWatchFolderRequest, WatchFolderStatus};
use crate::db::Library;
use crate::error::FolioError;

/// `getWatchFolder`: the configured folder and what it has imported, `None` when off.
pub fn get_watch_folder(lib: &Library) -> Result<Option<WatchFolderStatus>, FolioError> {
    todo!("track M")
}

/// `setWatchFolder`: sets (validated: an existing directory outside the library) or clears
/// the folder; returns the new status.
pub fn set_watch_folder(lib: &Library, req: SetWatchFolderRequest) -> Result<Option<WatchFolderStatus>, FolioError> {
    todo!("track M")
}
