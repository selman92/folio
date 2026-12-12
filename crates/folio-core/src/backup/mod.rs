//! Backup and restore (track H): encrypted, verified snapshots of the catalog and originals
//! (plan §09). Passphrases are never stored or logged.
#![allow(unused_variables)] // Wave 2 stubs; remove once implemented.

use crate::contract::{BackupReceipt, BackupRequest, BackupStatus, RestoreReceipt, RestoreRequest};
use crate::db::Library;
use crate::error::FolioError;

/// `backupNow`: SQLite online backup plus referenced blobs into one encrypted archive in
/// `destination_dir`, verified before it is reported.
pub fn backup_now(lib: &Library, req: BackupRequest) -> Result<BackupReceipt, FolioError> {
    todo!("track H")
}

/// `getBackupStatus`: last verified backup, its destination, and whether it is stale.
pub fn backup_status(lib: &Library) -> Result<BackupStatus, FolioError> {
    todo!("track H")
}

/// `restoreBackup`: restores into the empty `target_dir`, validates schema and hashes and
/// rebuilds indexes. Needs no open library; never touches the current one.
pub fn restore_backup(req: RestoreRequest) -> Result<RestoreReceipt, FolioError> {
    todo!("track H")
}
