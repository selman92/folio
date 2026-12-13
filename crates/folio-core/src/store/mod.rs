//! Storage (track A): managed copies of original bytes stored by content hash, blob
//! verification, permanent deletion, crash reconciliation and the library status line.
//!
//! Layout under the library root:
//!   `blobs/ab/<sha256>`        immutable original bytes, one file per distinct content
//!   `staging/<pid>-<id>.part`  copies in flight, on the same volume so placement is a rename
//!   `cache/<artifact.path>`    derivatives (previews), deletable at any time
//!
//! Bytes become durable in order: stage (stream + hash) -> flush + size check -> rename to
//! the hash path -> catalog commit. A crash between any two steps leaves either a staging
//! file or an unreferenced blob, both removed by `reconcile`.

use std::collections::HashSet;
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::{Mutex, MutexGuard};

use rusqlite::OptionalExtension;
use sha2::{Digest, Sha256};

use crate::contract::{ChangeReceipt, DocumentIdsRequest, FolioEvent, LibraryStatus};
use crate::db::{Library, new_id, now_ms};
use crate::error::FolioError;
use crate::{extract, jobs, search};

/// Free space kept in reserve: imports stop before it, the status line warns below it.
pub const SAFETY_MARGIN_BYTES: u64 = 256 * 1024 * 1024;
const BLOBS_DIR: &str = "blobs";
const STAGING_DIR: &str = "staging";
/// Root of `artifact.path`; track B writes derivatives here.
pub const CACHE_DIR: &str = "cache";

static BLOB_LOCK: Mutex<()> = Mutex::new(());

/// Held from placing bytes until the catalog commit (import) and from the catalog commit
/// until bytes are deleted (purge, reconcile), so a purge can never delete bytes that an
/// import is about to reference.
// ponytail: process-wide lock; a second process on the same library (CLI next to the app)
// is not excluded. Add a lock file in the library root if that becomes a supported setup.
pub fn blob_lock() -> MutexGuard<'static, ()> {
    BLOB_LOCK.lock().unwrap_or_else(|e| e.into_inner())
}

/// Counts for the status line and the `library_status` command.
pub fn library_status(lib: &Library) -> Result<LibraryStatus, FolioError> {
    let low_disk_space = available_space(lib.root()).is_some_and(|free| free < SAFETY_MARGIN_BYTES);
    lib.read(|c| {
        let document_count =
            c.query_row("SELECT count(*) FROM document WHERE trashed_at IS NULL", [], |r| r.get(0))?;
        // Extraction's flag rows are recovery states shown on documents, not failures.
        let (pending_jobs, failed_jobs) = c.query_row(
            "SELECT count(*) FILTER (WHERE state IN ('queued', 'running')),
                    count(*) FILTER (WHERE state = 'failed' AND engine_version <> ?1)
             FROM job",
            [extract::FLAG_ENGINE],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        Ok(LibraryStatus {
            library_id: lib.id().to_owned(),
            library_dir: lib.root().to_string_lossy().into_owned(),
            document_count,
            pending_jobs,
            failed_jobs,
            low_disk_space,
            processing_paused: jobs::is_paused(),
        })
    })
}

/// Absolute path of a revision's managed bytes, for extraction workers and export.
/// `NotFound` when the revision is unknown or its managed copy is gone.
pub fn blob_path(lib: &Library, revision_id: &str) -> Result<PathBuf, FolioError> {
    let sha: String = lib.read(|c| {
        Ok(c.query_row(
            "SELECT b.sha256 FROM revision r JOIN blob b ON b.id = r.blob_id WHERE r.id = ?1",
            [revision_id],
            |r| r.get(0),
        )?)
    })?;
    let path = blob_file(lib, &sha)?;
    if !path.is_file() {
        return Err(FolioError::NotFound(format!("original of revision {revision_id} is missing")));
    }
    Ok(path)
}

/// Where the bytes with this hash live (whether or not they exist). A stored hash is
/// untrusted (a restored catalog is someone else's file): anything but 64 lowercase hex
/// digits is an error, never a path.
pub fn blob_file(lib: &Library, sha256: &str) -> Result<PathBuf, FolioError> {
    if !is_sha256(sha256) {
        return Err(FolioError::Invalid("a stored content hash is malformed".into()));
    }
    Ok(lib.root().join(BLOBS_DIR).join(&sha256[..2]).join(sha256))
}

/// Permanently deletes trashed documents with their revisions, pages, spans, artifacts,
/// jobs, suggestions, search rows and history payloads, then deletes bytes no remaining
/// revision references. Not undoable. Fails with `Invalid` (changing nothing) if any ID is
/// not in the trash; IDs that no longer exist count as already purged.
pub fn purge_documents(lib: &Library, req: DocumentIdsRequest) -> Result<ChangeReceipt, FolioError> {
    let _lock = blob_lock();
    let (purged, dead_blobs, artifacts, seq) = lib.write(|tx| {
        let mut purged = Vec::new();
        for id in &req.document_ids {
            let trashed: Option<Option<i64>> = tx
                .query_row("SELECT trashed_at FROM document WHERE id = ?1 AND library_id = ?2", (id, lib.id()), |r| {
                    r.get(0)
                })
                .optional()?;
            match trashed {
                None => {}
                Some(None) => return Err(FolioError::Invalid(format!("document {id} is not in the trash"))),
                Some(Some(_)) if purged.contains(id) => {}
                Some(Some(_)) => purged.push(id.clone()),
            }
        }

        let mut blob_ids = Vec::new();
        let mut artifacts = Vec::new();
        for id in &purged {
            let mut q = tx.prepare_cached("SELECT DISTINCT blob_id FROM revision WHERE document_id = ?1")?;
            blob_ids.extend(q.query_map([id], |r| r.get::<_, String>(0))?.collect::<Result<Vec<_>, _>>()?);
            let mut q = tx.prepare_cached(
                "SELECT a.path FROM artifact a JOIN revision r ON r.id = a.revision_id WHERE r.document_id = ?1",
            )?;
            artifacts.extend(q.query_map([id], |r| r.get::<_, String>(0))?.collect::<Result<Vec<_>, _>>()?);
            // History payloads go with the document; a tombstone row (no payload) replaces them.
            tx.execute("DELETE FROM change WHERE entity_id = ?1", [id])?;
            // So do its notes' payloads, for notes still there and for ones deleted earlier. By
            // note ID: an edit's row holds only the text, the add and delete rows name the document.
            tx.execute(
                "DELETE FROM change
                 WHERE entity_kind = 'documentNote'
                   AND entity_id IN (
                     SELECT id FROM document_note WHERE document_id = ?1
                     UNION
                     SELECT entity_id FROM change
                      WHERE entity_kind = 'documentNote'
                        AND (json_extract(old_json, '$.documentId') = ?1 OR json_extract(new_json, '$.documentId') = ?1))",
                [id],
            )?;
            // Cascades to revisions, import sources, pages (and page_fts via triggers), spans,
            // corrections, artifacts, jobs, suggestions, notes, tag and person links.
            tx.execute("DELETE FROM document WHERE id = ?1", [id])?;
        }
        search::index_metadata(tx, &purged)?;

        let mut dead_blobs = Vec::new();
        for blob in &blob_ids {
            let sha: Option<String> = tx
                .query_row(
                    "DELETE FROM blob WHERE id = ?1 AND NOT EXISTS (SELECT 1 FROM revision WHERE blob_id = ?1)
                     RETURNING sha256",
                    [blob],
                    |r| r.get(0),
                )
                .optional()?;
            dead_blobs.extend(sha);
        }

        let mut seq = 0;
        for id in &purged {
            tx.execute(
                "INSERT INTO change (library_id, group_id, mutation_id, entity_kind, entity_id, created_at)
                 VALUES (?1, ?2, ?2, 'document', ?3, ?4)",
                (lib.id(), &req.mutation_id, id, now_ms()),
            )?;
            seq = tx.last_insert_rowid() as u64;
        }
        Ok((purged, dead_blobs, artifacts, seq))
    })?;

    // Committed: the bytes are unreferenced. A failure here leaves an orphan for reconcile.
    for path in dead_blobs.iter().filter_map(|sha| blob_file(lib, sha).ok()) {
        remove_if_exists(&path);
    }
    for rel in &artifacts {
        if let Some(path) = cache_file(lib, rel) {
            remove_if_exists(&path);
        }
    }
    if !purged.is_empty() {
        lib.emit(FolioEvent::DocumentsChanged { seq, document_ids: purged.clone() });
    }
    Ok(ChangeReceipt { affected: purged.len() as u32, document_ids: purged, undo_id: None })
}

/// After a crash, before workers start: removes abandoned staging files and blobs no
/// catalog row references, marks blobs whose managed copy is gone or truncated
/// (`blob.missing_at`, shown as `OriginalMissing`) and clears the mark when the copy is back,
/// and requeues jobs whose worker died. Never deletes a catalog row.
// ponytail: verifies size, not hash, of every blob; re-hash on demand or in a slow
// background scrub if silent corruption becomes a concern.
pub fn reconcile(lib: &Library) -> Result<(), FolioError> {
    let _lock = blob_lock();

    let own_prefix = format!("{}-", std::process::id());
    for entry in read_dir_or_empty(&staging_dir(lib))? {
        if !entry.file_name().to_string_lossy().starts_with(&own_prefix) {
            remove_if_exists(&entry.path());
        }
    }

    let blobs: Vec<(String, String, u64, bool)> = lib.read(|c| {
        let mut q = c.prepare("SELECT id, sha256, size, missing_at IS NOT NULL FROM blob WHERE library_id = ?1")?;
        let rows = q.query_map([lib.id()], |r| Ok((r.get(0)?, r.get(1)?, r.get::<_, i64>(2)? as u64, r.get(3)?)))?;
        Ok(rows.collect::<Result<_, _>>()?)
    })?;
    let known: HashSet<&str> = blobs.iter().map(|b| b.1.as_str()).collect();
    for fan in read_dir_or_empty(&lib.root().join(BLOBS_DIR))? {
        for file in read_dir_or_empty(&fan.path())? {
            let name = file.file_name().to_string_lossy().into_owned();
            if is_sha256(&name) && !known.contains(name.as_str()) {
                remove_if_exists(&file.path());
            }
        }
    }

    let now = now_ms();
    lib.write(|tx| {
        for (id, sha, size, marked) in &blobs {
            let present = blob_file(lib, sha).is_ok_and(|p| fs::metadata(p).is_ok_and(|m| m.is_file() && m.len() == *size));
            if present == *marked {
                let missing_at = (!present).then_some(now);
                tx.execute("UPDATE blob SET missing_at = ?1 WHERE id = ?2", (missing_at, id))?;
            }
        }
        // The process that held these leases is gone: let reclaim_expired count the attempt.
        tx.execute("UPDATE job SET lease_expires_at = 0 WHERE state = 'running'", [])?;
        Ok(())
    })?;
    jobs::reclaim_expired(lib)?;
    Ok(())
}

/// Free bytes available to this user on the volume holding `path`, `None` if unknown.
#[cfg(windows)]
pub fn available_space(path: &Path) -> Option<u64> {
    use std::os::windows::ffi::OsStrExt;
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetDiskFreeSpaceExW(dir: *const u16, free_to_caller: *mut u64, total: *mut u64, free: *mut u64) -> i32;
    }
    let wide: Vec<u16> = path.as_os_str().encode_wide().chain([0]).collect();
    let mut free = 0u64;
    // SAFETY: `wide` is NUL-terminated; the API accepts null for the counters we skip.
    let ok = unsafe { GetDiskFreeSpaceExW(wide.as_ptr(), &mut free, std::ptr::null_mut(), std::ptr::null_mut()) };
    (ok != 0).then_some(free)
}

// ponytail: Windows only for now; add statvfs (libc) with the macOS build.
#[cfg(not(windows))]
pub fn available_space(_path: &Path) -> Option<u64> {
    None
}

// ---------------------------------------------------------------------------
// Staging and placement
// ---------------------------------------------------------------------------

/// Deletes the file at the path it holds when dropped, unless the path was taken.
struct Cleanup(Option<PathBuf>);

impl Drop for Cleanup {
    fn drop(&mut self) {
        if let Some(path) = self.0.take() {
            remove_if_exists(&path);
        }
    }
}

/// A copy in flight: bytes written so far, hashed as they go. Dropping it deletes the file.
pub struct Staging {
    file: File,
    hasher: Sha256,
    size: u64,
    cleanup: Cleanup,
}

/// Flushed, size-verified bytes waiting to be placed. Dropping it deletes the file.
pub struct Staged {
    pub sha256: String,
    pub size: u64,
    cleanup: Cleanup,
}

impl Staging {
    pub fn create(lib: &Library) -> Result<Self, FolioError> {
        let dir = staging_dir(lib);
        fs::create_dir_all(&dir)?;
        let path = dir.join(format!("{}-{}.part", std::process::id(), new_id("s")));
        let file = OpenOptions::new().write(true).create_new(true).open(&path)?;
        Ok(Self { file, hasher: Sha256::new(), size: 0, cleanup: Cleanup(Some(path)) })
    }

    pub fn write(&mut self, data: &[u8]) -> Result<(), FolioError> {
        self.file.write_all(data)?;
        self.hasher.update(data);
        self.size += data.len() as u64;
        Ok(())
    }

    /// Flushes to disk and checks the file holds exactly the bytes written.
    pub fn finish(self) -> Result<Staged, FolioError> {
        let Staging { file, hasher, size, cleanup } = self;
        file.sync_all()?;
        let on_disk = file.metadata()?.len();
        drop(file); // closed before the rename
        if on_disk != size {
            return Err(FolioError::Io(format!("staged copy has {on_disk} bytes, expected {size}")));
        }
        Ok(Staged { sha256: to_hex(&hasher.finalize()), size, cleanup })
    }
}

impl Staged {
    pub fn path(&self) -> &Path {
        self.cleanup.0.as_deref().expect("staged file present until placed")
    }
}

/// Moves staged bytes to their hash path atomically, or drops them when identical bytes
/// are already there. Call with `blob_lock()` held through the catalog commit.
pub fn place(lib: &Library, mut staged: Staged) -> Result<PathBuf, FolioError> {
    let target = blob_file(lib, &staged.sha256)?;
    if fs::metadata(&target).is_ok_and(|m| m.is_file() && m.len() == staged.size) {
        return Ok(target); // dropping `staged` removes the redundant copy
    }
    let dir = target.parent().expect("blob path has a parent");
    fs::create_dir_all(dir)?;
    let from = staged.cleanup.0.take().expect("staged file present until placed");
    // Replaces a truncated or corrupt copy left at the same path.
    if let Err(e) = fs::rename(&from, &target) {
        staged.cleanup.0 = Some(from);
        return Err(e.into());
    }
    #[cfg(unix)]
    File::open(dir)?.sync_all()?; // make the rename durable; NTFS journals it already
    Ok(target)
}

/// SHA-256 (hex) and length of a file, streamed.
pub fn hash_file(path: &Path) -> std::io::Result<(String, u64)> {
    let mut file = File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buf = vec![0; 256 * 1024];
    let mut size = 0u64;
    loop {
        let n = match file.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => n,
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(e),
        };
        hasher.update(&buf[..n]);
        size += n as u64;
    }
    Ok((to_hex(&hasher.finalize()), size))
}

fn to_hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// An ID as `db::new_id(prefix)` makes them: `<prefix>_` and 1 to 64 ASCII letters or
/// digits. Checked wherever a stored ID becomes part of a path.
pub fn valid_id(id: &str, prefix: &str) -> bool {
    id.strip_prefix(prefix)
        .and_then(|r| r.strip_prefix('_'))
        .is_some_and(|r| (1..=64).contains(&r.len()) && r.bytes().all(|b| b.is_ascii_alphanumeric()))
}

pub(crate) fn is_sha256(name: &str) -> bool {
    name.len() == 64 && name.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// Where copies in flight live; files named `<pid>-…` belong to that process.
pub fn staging_dir(lib: &Library) -> PathBuf {
    lib.root().join(STAGING_DIR)
}

/// `artifact.path` under the cache directory; `None` for anything that could escape it.
fn cache_file(lib: &Library, rel: &str) -> Option<PathBuf> {
    let rel = Path::new(rel);
    rel.components().all(|c| matches!(c, Component::Normal(_))).then(|| lib.root().join(CACHE_DIR).join(rel))
}

fn read_dir_or_empty(dir: &Path) -> Result<Vec<fs::DirEntry>, FolioError> {
    match fs::read_dir(dir) {
        Ok(rd) => Ok(rd.collect::<Result<_, _>>()?),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(e) => Err(e.into()),
    }
}

/// Best effort: whatever is left behind is removed by the next `reconcile`.
fn remove_if_exists(path: &Path) {
    let _ = fs::remove_file(path);
}
