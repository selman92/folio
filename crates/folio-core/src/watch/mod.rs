//! Watch folder (track M): opt-in, stable-size check, retry for incomplete writes, the
//! managed library excluded, a per-file import ledger; scanner output is left in place.
//!
//! The host calls `tick` on a timer. A file is imported (through `import::import_batch`, into
//! the Inbox) once two ticks in a row see the same size and modification time and no other
//! process holds it open for writing. The ledger (`watch_file`) remembers the version
//! handled, so a file is imported once across restarts and again only when its size or time
//! changes; unchanged bytes then count as a duplicate, not a new document. "Time" includes
//! the file system's change time (NTFS ChangeTime, Unix ctime), which a copy that preserves
//! the modification time cannot set back, so new content of the same size and modification
//! time is still seen. Files in the watched folder are only ever read.
// ponytail: polling with std, top-level files only; OS change notifications if latency
// matters, and recursion if scanners write into dated subfolders.

use std::collections::{HashMap, HashSet};
use std::fs::{self, Metadata};
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use rusqlite::OptionalExtension;

use crate::contract::{DuplicatePolicy, ImportBatchRequest, SetWatchFolderRequest, SkipReason, WatchFolderStatus};
use crate::db::{Library, now_ms};
use crate::error::FolioError;
use crate::import;

/// An unreadable file (changing while copied, locked) is retried this often, then left
/// alone until it changes again.
const MAX_ATTEMPTS: i64 = 3;
/// Names that browsers, editors and scanner software use while a file is still being written.
const PARTIAL_EXTENSIONS: &[&str] = &["tmp", "temp", "part", "partial", "crdownload", "download", "lock"];

/// `getWatchFolder`: the configured folder and what it has imported, `None` when off.
pub fn get_watch_folder(lib: &Library) -> Result<Option<WatchFolderStatus>, FolioError> {
    let Some(path) = configured(lib)? else { return Ok(None) };
    let (imported, last_imported_at, pending, last_scan_at) = lib.read(|c| {
        Ok(c.query_row(
            "SELECT coalesce(sum(imports), 0), max(imported_at),
                    count(*) FILTER (WHERE done_size IS NOT seen_size OR done_modified IS NOT seen_modified),
                    (SELECT last_scan_at FROM watch_folder WHERE library_id = ?1)
             FROM watch_file WHERE library_id = ?1 AND folder = ?2",
            (lib.id(), &path),
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )?)
    })?;
    Ok(Some(WatchFolderStatus {
        available: is_plain_dir(Path::new(&path)),
        path,
        imported,
        last_imported_at,
        last_scan_at,
        pending,
    }))
}

/// `setWatchFolder`: sets (validated: an existing directory outside the library) or clears
/// the folder; returns the new status. The ledger is kept, so switching back to a folder
/// imports nothing twice.
pub fn set_watch_folder(lib: &Library, req: SetWatchFolderRequest) -> Result<Option<WatchFolderStatus>, FolioError> {
    let Some(raw) = req.path else {
        lib.write(|tx| Ok(tx.execute("DELETE FROM watch_folder WHERE library_id = ?1", [lib.id()])?))?;
        return Ok(None);
    };
    let path = std::path::absolute(&raw).map_err(|_| FolioError::Invalid(format!("{raw} is not a valid path")))?;
    let meta = fs::symlink_metadata(&path).map_err(|_| FolioError::Invalid(format!("{raw} does not exist")))?;
    if meta.file_type().is_symlink() {
        return Err(FolioError::Invalid(format!("{raw} is a link or junction; choose the folder it points to")));
    }
    if !meta.is_dir() {
        return Err(FolioError::Invalid(format!("{raw} is not a folder")));
    }
    let folder = fs::canonicalize(&path)?;
    let library = fs::canonicalize(lib.root())?;
    if folder.starts_with(&library) || library.starts_with(&folder) {
        return Err(FolioError::Invalid("the watch folder cannot be the library, contain it, or be inside it".into()));
    }
    let path = path.to_string_lossy().into_owned();
    lib.write(|tx| {
        tx.execute(
            "INSERT INTO watch_folder (library_id, path, set_at) VALUES (?1, ?2, ?3)
             ON CONFLICT (library_id) DO UPDATE SET path = excluded.path, set_at = excluded.set_at, last_scan_at = NULL",
            (lib.id(), &path, now_ms()),
        )?;
        Ok(())
    })?;
    get_watch_folder(lib)
}

/// One polling pass; returns how many new documents it created. A missing or unreadable
/// folder (unplugged drive) is reported by `get_watch_folder` and simply skipped here.
/// Errors are the library's (database, out of space), never the folder's.
pub fn tick(lib: &Library) -> Result<u32, FolioError> {
    let Some(folder) = configured(lib)? else { return Ok(0) };
    let dir = PathBuf::from(&folder);
    if !is_plain_dir(&dir) {
        return Ok(0);
    }
    let Ok(entries) = fs::read_dir(&dir) else { return Ok(0) };
    let mut files: Vec<(String, PathBuf)> =
        entries.filter_map(|e| e.ok()).map(|e| (e.file_name().to_string_lossy().into_owned(), e.path())).collect();
    files.sort();

    let ledger: HashMap<String, Entry> = lib.read(|c| {
        let mut q = c.prepare(
            "SELECT name, seen_size, seen_modified, attempts, done_size, done_modified FROM watch_file
             WHERE library_id = ?1 AND folder = ?2",
        )?;
        let rows = q.query_map((lib.id(), &folder), |r| {
            Ok((r.get(0)?, Entry { seen: (r.get(1)?, r.get(2)?), attempts: r.get(3)?, done: r.get::<_, Option<i64>>(4)?.zip(r.get(5)?) }))
        })?;
        Ok(rows.collect::<Result<_, _>>()?)
    })?;

    let mut imported = 0;
    let mut present = HashSet::new();
    for (name, path) in files {
        let Ok(meta) = fs::symlink_metadata(&path) else { continue };
        if !meta.is_file() || ignored(&name, &meta) {
            continue; // folders, links, hidden and partial files
        }
        present.insert(name.clone());
        let now = (meta.len() as i64, changed_ms(&path, &meta));
        let entry = ledger.get(&name);
        if entry.is_some_and(|e| e.done == Some(now)) {
            continue; // this version is handled
        }
        if entry.is_none_or(|e| e.seen != now) {
            lib.write(|tx| {
                tx.execute(
                    "INSERT INTO watch_file (library_id, folder, name, seen_size, seen_modified) VALUES (?1, ?2, ?3, ?4, ?5)
                     ON CONFLICT (library_id, folder, name) DO UPDATE SET
                       seen_size = excluded.seen_size, seen_modified = excluded.seen_modified, attempts = 0",
                    (lib.id(), &folder, &name, now.0, now.1),
                )?;
                Ok(())
            })?;
            continue; // new or still changing: look again next tick
        }
        if now.0 == 0 || being_written(&path) {
            continue; // created but not filled yet, or a writer still holds it
        }

        let attempts = entry.map_or(0, |e| e.attempts);
        // The key makes a crash between import and ledger update harmless: the retry gets the
        // stored receipt instead of importing again.
        let key = format!("watch:{}:{}:{}:{attempts}", path.display(), now.0, now.1);
        let receipt = import::import_batch(
            lib,
            ImportBatchRequest {
                paths: vec![path.to_string_lossy().into_owned()],
                keep_subfolders: false,
                target_folder_id: None,
                on_duplicate: DuplicatePolicy::Skip,
                idempotency_key: key,
            },
        )?;
        let document = receipt.document_ids.first().cloned();
        let unreadable = receipt.skipped.iter().any(|s| matches!(s.reason, SkipReason::Unreadable));
        let retry = document.is_none() && receipt.duplicates.is_empty() && unreadable && attempts + 1 < MAX_ATTEMPTS;
        lib.write(|tx| {
            if retry {
                tx.execute(
                    "UPDATE watch_file SET attempts = attempts + 1 WHERE library_id = ?1 AND folder = ?2 AND name = ?3",
                    (lib.id(), &folder, &name),
                )?;
            } else {
                tx.execute(
                    "UPDATE watch_file SET done_size = ?4, done_modified = ?5, attempts = 0,
                       imports = imports + (?7 IS NOT NULL), imported_at = iif(?7 IS NULL, imported_at, ?6),
                       document_id = coalesce(?7, document_id)
                     WHERE library_id = ?1 AND folder = ?2 AND name = ?3",
                    (lib.id(), &folder, &name, now.0, now.1, now_ms(), &document),
                )?;
                tx.execute("UPDATE revision SET capture_source = 'watch' WHERE import_batch_id = ?1", [&receipt.batch_id])?;
            }
            Ok(())
        })?;
        imported += u32::from(document.is_some());
    }

    // Forget files that vanished before they were handled; handled ones stay in the ledger.
    lib.write(|tx| {
        for (name, entry) in &ledger {
            if entry.done.is_none() && !present.contains(name) {
                tx.execute("DELETE FROM watch_file WHERE library_id = ?1 AND folder = ?2 AND name = ?3", (lib.id(), &folder, name))?;
            }
        }
        tx.execute("UPDATE watch_folder SET last_scan_at = ?2 WHERE library_id = ?1", (lib.id(), now_ms()))?;
        Ok(())
    })?;
    Ok(imported)
}

struct Entry {
    seen: (i64, i64),
    attempts: i64,
    done: Option<(i64, i64)>,
}

fn configured(lib: &Library) -> Result<Option<String>, FolioError> {
    lib.read(|c| Ok(c.query_row("SELECT path FROM watch_folder WHERE library_id = ?1", [lib.id()], |r| r.get(0)).optional()?))
}

/// An existing directory that is not itself a link or junction.
fn is_plain_dir(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok_and(|m| m.is_dir() && !m.file_type().is_symlink())
}

/// The later of the modification time and the file system's change time, in ms. Stored as
/// the ledger's `*_modified`.
fn changed_ms(path: &Path, meta: &Metadata) -> i64 {
    let modified = meta.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map_or(0, |d| d.as_millis() as i64);
    modified.max(change_time_ms(path, meta).unwrap_or(0))
}

/// NTFS ChangeTime, read through a handle opened for attributes only (no content access, no
/// sharing conflict with a writer). `None` where unavailable (FAT reports none).
#[cfg(windows)]
fn change_time_ms(path: &Path, _meta: &Metadata) -> Option<i64> {
    use std::os::windows::fs::OpenOptionsExt;
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_BASIC_INFO, FILE_READ_ATTRIBUTES, FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE, FileBasicInfo,
        GetFileInformationByHandleEx,
    };
    let file = fs::OpenOptions::new()
        .access_mode(FILE_READ_ATTRIBUTES)
        .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE)
        .open(path)
        .ok()?;
    let mut info = FILE_BASIC_INFO::default();
    // SAFETY: a live handle, and a buffer of exactly the size passed.
    let ok = unsafe {
        GetFileInformationByHandleEx(file.as_raw_handle(), FileBasicInfo, (&raw mut info).cast(), size_of::<FILE_BASIC_INFO>() as u32)
    };
    // 100 ns ticks since 1601 to ms since 1970.
    (ok != 0 && info.ChangeTime > 0).then(|| (info.ChangeTime - 116_444_736_000_000_000) / 10_000)
}

#[cfg(unix)]
fn change_time_ms(_path: &Path, meta: &Metadata) -> Option<i64> {
    use std::os::unix::fs::MetadataExt;
    Some(meta.ctime() * 1000 + meta.ctime_nsec() / 1_000_000)
}

/// Hidden, system and Office lock files, and names used for downloads in progress.
fn ignored(name: &str, meta: &Metadata) -> bool {
    let ext = Path::new(name).extension().map(|e| e.to_string_lossy().to_lowercase()).unwrap_or_default();
    if name.starts_with('.') || name.starts_with("~$") || PARTIAL_EXTENSIONS.contains(&ext.as_str()) {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const HIDDEN: u32 = 0x2;
        const SYSTEM: u32 = 0x4;
        meta.file_attributes() & (HIDDEN | SYSTEM) != 0
    }
    #[cfg(not(windows))]
    {
        let _ = meta;
        false
    }
}

/// Whether another process still has the file open for writing: an open that refuses to
/// share write access fails while such a handle exists. Held for an instant only.
#[cfg(windows)]
fn being_written(path: &Path) -> bool {
    use std::os::windows::fs::OpenOptionsExt;
    const FILE_SHARE_READ: u32 = 0x1;
    const FILE_SHARE_DELETE: u32 = 0x4;
    fs::OpenOptions::new().read(true).share_mode(FILE_SHARE_READ | FILE_SHARE_DELETE).open(path).is_err()
}

// ponytail: elsewhere the stable-size check alone decides; add a lsof-style check on macOS
// if half-written files ever get through.
#[cfg(not(windows))]
fn being_written(path: &Path) -> bool {
    fs::File::open(path).is_err()
}
