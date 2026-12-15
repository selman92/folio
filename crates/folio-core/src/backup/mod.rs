//! Backup and restore (track H): encrypted, verified snapshots of the catalog and originals
//! (plan §09). Passphrases are never stored or logged.
//!
//! An archive is `folio-backup-YYYYMMDD-HHMMSS.tar.age`: an age file encrypted to the user's
//! passphrase (scrypt; ChaCha20-Poly1305 STREAM, so every 64 KiB chunk is authenticated and
//! truncation is detected) holding a tar of
//!   `manifest.json`   format and schema version, row counts, SHA-256 and size of every file
//!   `folio.db`        SQLite online-backup snapshot of the catalog
//!   `blobs/<sha256>`  each referenced original
//! Derived data (`cache/`) is skipped; previews re-render on demand. Recovery needs only the
//! passphrase: `age -d` and `tar -x` open an archive without Folio.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::{self, File, OpenOptions};
use std::io::{self, BufReader, BufWriter, Read, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use age::secrecy::SecretString;
use rusqlite::backup::{Backup, StepResult};
use rusqlite::{Connection, OpenFlags, OptionalExtension};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::contract::{
    BackupProgress, BackupReceipt, BackupRequest, BackupStage, BackupStatus, FolioEvent, JobStage, RestoreReceipt,
    RestoreRequest,
};
use crate::db::{Library, enum_to_sql, load_documents, new_id, now_ms};
use crate::error::FolioError;
use crate::{extract, import, jobs, search, settings, store};

const FORMAT: &str = "folio-backup";
const FORMAT_VERSION: u32 = 1;
const MANIFEST: &str = "manifest.json";
const CATALOG: &str = "folio.db";
const MAX_MANIFEST_BYTES: u64 = 256 << 20;
/// Large sequential I/O buffer (1 MiB) to minimize syscalls on cloud/network-backed drives.
const IO_BUF: usize = 1 << 20;
/// Buffer feeding age's 64 KiB STREAM encryptor and draining verification streams (256 KiB).
const STREAM_BUF: usize = 256 << 10;
/// No verified backup within this long reports `stale`.
const STALE_AFTER_MS: i64 = 7 * 24 * 60 * 60 * 1000;
/// A `.partial` archive untouched this long is left from a crash, not a backup in progress.
const PARTIAL_ABANDONED: Duration = Duration::from_secs(60 * 60);
/// Tables whose row counts must survive backup and restore unchanged.
const COUNTED: &[&str] = &[
    "document", "revision", "blob", "folder", "category", "tag", "person", "alias", "document_tag",
    "document_person", "page", "text_correction", "saved_view", "document_note",
];
/// The schema that added `document_note`; a backup from before it has no count for the table.
const NOTES_SCHEMA: u32 = 15;
const MIGRATIONS: &[(u32, &str, &str)] = include!(concat!(env!("OUT_DIR"), "/migrations.rs"));
/// `(table, id prefix)`: a restored row whose ID is not `db::new_id(prefix)`-shaped is refused.
const ID_SHAPES: &[(&str, &str)] = &[
    ("library", "lib"), ("document", "d"), ("revision", "r"), ("blob", "b"), ("folder", "f"), ("category", "c"),
    ("tag", "t"), ("person", "p"), ("alias", "a"), ("saved_view", "v"), ("document_note", "n"),
];

// ponytail: "Back up now" only. The opt-in schedule and snapshot retention (seven daily, four
// weekly) are deferred; add them with the settings UI that offers a schedule.

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Manifest {
    format: String,
    format_version: u32,
    schema_version: u32,
    library_id: String,
    created_at: i64,
    /// Documents not in the trash.
    documents: u32,
    counts: BTreeMap<String, i64>,
    /// In archive order, after the manifest.
    files: Vec<FileEntry>,
    /// Originals the library had already lost when the backup ran; restored as missing.
    missing_blobs: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct FileEntry {
    path: String,
    sha256: String,
    size: u64,
}

/// `backupNow`: SQLite online backup plus referenced blobs into one encrypted archive in
/// `destination_dir`, verified before it is reported.
pub fn backup_now(lib: &Library, req: BackupRequest) -> Result<BackupReceipt, FolioError> {
    let BackupRequest { destination_dir, passphrase } = req;
    if passphrase.trim().is_empty() {
        return Err(FolioError::Invalid("a backup passphrase is required".into()));
    }
    let passphrase = SecretString::from(passphrase);
    let dest = PathBuf::from(&destination_dir);
    if !dest.is_dir() {
        return Err(FolioError::NotFound(format!("backup destination {destination_dir} is not available")));
    }

    remove_abandoned_partials(&dest);
    let emit_progress = |stage: BackupStage, files_done: u32, files_total: u32, bytes_done: u64, bytes_total: u64| {
        lib.emit(FolioEvent::BackupProgress(BackupProgress {
            stage,
            files_done,
            files_total,
            bytes_done,
            bytes_total,
        }));
    };
    emit_progress(BackupStage::Preparing, 0, 0, 0, 0);

    let created_at = now_ms();
    let target = free_archive_name(&dest, created_at);
    let partial = RemoveOnDrop(Some(with_suffix(&target, ".partial")));
    // scrypt runs here, before the pin, so imports wait only for the copy.
    let encryptor = age::Encryptor::with_user_passphrase(passphrase.clone());
    let written = {
        // Held until every original is in the archive: the snapshot cannot see an import
        // between placing bytes and committing, and no purge or reconcile can delete bytes
        // the snapshot references while they are copied.
        // ponytail: blocks imports for the whole copy; pin a blob list instead if backups of
        // large libraries make imports wait noticeably.
        let _pin = store::blob_lock();
        let snapshot = snapshot(lib)?;
        let manifest = build_manifest(lib, &snapshot.0, created_at)?;
        check_space(&dest, &manifest)?;
        let files_total = manifest.files.len() as u32;
        let bytes_total: u64 = manifest.files.iter().map(|f| f.size).sum();
        emit_progress(BackupStage::Archiving, 0, files_total, 0, bytes_total);
        write_archive(lib, partial.path(), encryptor, &manifest, &snapshot.0, |files_done, bytes_done| {
            emit_progress(BackupStage::Archiving, files_done, files_total, bytes_done, bytes_total);
        })?;
        emit_progress(BackupStage::Archiving, files_total, files_total, bytes_total, bytes_total);
        manifest
    };

    let files_total = written.files.len() as u32;
    let bytes_total: u64 = written.files.iter().map(|f| f.size).sum();
    emit_progress(BackupStage::Verifying, 0, files_total, 0, bytes_total);
    let mut verify_files: u32 = 0;
    let mut verify_bytes: u64 = 0;
    let mut last_verify_emit = Instant::now();
    let mut scratch = vec![0u8; STREAM_BUF];
    let read_back = read_archive(partial.path(), &passphrase, |entry, data| {
        drain_with_buf(data, &mut scratch).map_err(archive_error)?;
        verify_files = verify_files.saturating_add(1);
        verify_bytes = verify_bytes.saturating_add(entry.size);
        if verify_files == files_total || last_verify_emit.elapsed() >= Duration::from_millis(80) {
            last_verify_emit = Instant::now();
            emit_progress(BackupStage::Verifying, verify_files, files_total, verify_bytes, bytes_total);
        }
        Ok(())
    })?;
    if read_back != written {
        return Err(FolioError::Internal("the backup read back differently from what was written".into()));
    }
    emit_progress(BackupStage::Finalizing, files_total, files_total, bytes_total, bytes_total);
    if target.exists() {
        return Err(FolioError::Conflict(format!("{} appeared while the backup was written", target.display())));
    }
    fs::rename(partial.path(), &target)?;
    std::mem::forget(partial);

    let bytes = fs::metadata(&target)?.len();
    let path = target.display().to_string();
    let verified_at = now_ms();
    lib.write(|tx| {
        tx.execute(
            "INSERT INTO backup_run (library_id, destination, archive_path, bytes, documents, verified_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            (lib.id(), &destination_dir, &path, bytes as i64, written.documents, verified_at),
        )?;
        Ok(())
    })?;
    Ok(BackupReceipt { path, bytes, documents: written.documents, verified: true })
}

/// `getBackupStatus`: last verified backup, its destination, and whether it is stale.
pub fn backup_status(lib: &Library) -> Result<BackupStatus, FolioError> {
    let last: Option<(i64, String)> = lib.read(|c| {
        Ok(c.query_row(
            "SELECT verified_at, destination FROM backup_run WHERE library_id = ?1
             ORDER BY verified_at DESC, id DESC LIMIT 1",
            [lib.id()],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?)
    })?;
    let stale = last.as_ref().is_none_or(|(at, _)| now_ms() - at > STALE_AFTER_MS);
    let (last_verified_at, destination) = last.unzip();
    let destination_available = destination.as_deref().is_some_and(|d| Path::new(d).is_dir());
    Ok(BackupStatus { last_verified_at, destination, destination_available, stale })
}

/// At startup: removes `.partial` archives a crashed backup left in any destination this
/// library has backed up to. Best effort; an unreachable destination is skipped. (A crash
/// during the first backup to a folder is cleaned by the next backup there.)
pub fn remove_partials(lib: &Library) -> Result<(), FolioError> {
    let dests: Vec<String> = lib.read(|c| {
        let mut q = c.prepare("SELECT DISTINCT destination FROM backup_run WHERE library_id = ?1")?;
        Ok(q.query_map([lib.id()], |r| r.get(0))?.collect::<Result<_, _>>()?)
    })?;
    for d in dests {
        remove_abandoned_partials(Path::new(&d));
    }
    Ok(())
}

/// Deletes `folio-backup-*.partial` files in `dir` untouched for `PARTIAL_ABANDONED`; a newer
/// one may be another process's backup in progress.
fn remove_abandoned_partials(dir: &Path) {
    for e in fs::read_dir(dir).into_iter().flatten().flatten() {
        let name = e.file_name().to_string_lossy().into_owned();
        let abandoned = e.metadata().and_then(|m| m.modified()).is_ok_and(|t| t.elapsed().is_ok_and(|a| a > PARTIAL_ABANDONED));
        if name.starts_with("folio-backup-") && name.ends_with(".partial") && abandoned {
            let _ = fs::remove_file(e.path());
        }
    }
}

/// `restoreBackup`: restores into the empty `target_dir`, validates schema and hashes and
/// rebuilds indexes. Needs no open library; never touches the current one.
///
/// An archive is someone else's file until checked (anyone can encrypt a tar with a
/// passphrase they share): the restored catalog must have exactly this build's schema,
/// well-formed hashes and IDs, and an original or a `missingBlobs` entry for every blob row,
/// or the restore fails and leaves nothing. Machine-local and consent state is then reset
/// (`neutralise`), so opening the result runs nothing the user did not set up here.
pub fn restore_backup(req: RestoreRequest) -> Result<RestoreReceipt, FolioError> {
    let RestoreRequest { archive_path, target_dir, passphrase } = req;
    let passphrase = SecretString::from(passphrase);
    let target = PathBuf::from(&target_dir);
    let created = if target.exists() {
        let empty = target.is_dir() && fs::read_dir(&target)?.next().is_none();
        if !empty {
            return Err(FolioError::Invalid(format!("restore needs an empty folder; {target_dir} is not empty")));
        }
        false
    } else {
        // Not create_dir_all: a missing parent (unplugged drive) is an error, not a new tree.
        fs::create_dir(&target)?;
        true
    };
    let discard = Discard { dir: target.clone(), created };
    let documents = restore_into(Path::new(&archive_path), &target, &passphrase)?;
    std::mem::forget(discard);
    Ok(RestoreReceipt { library_dir: target_dir, documents, verified: true })
}

fn restore_into(archive: &Path, target: &Path, passphrase: &SecretString) -> Result<u32, FolioError> {
    let manifest = read_archive(archive, passphrase, |entry, data| {
        let dest = match entry.path.as_str() {
            CATALOG => target.join(CATALOG),
            // store's layout; checked against store::blob_file once the library is open.
            _ => target.join("blobs").join(&entry.sha256[..2]).join(&entry.sha256),
        };
        fs::create_dir_all(dest.parent().expect("has a parent"))?;
        let mut out = OpenOptions::new().write(true).create_new(true).open(&dest)?;
        io::copy(data, &mut out).map_err(archive_error)?;
        out.sync_all()?;
        Ok(())
    })?;

    let lib = Library::open(target)?; // runs migrations up to this build
    vet_catalog(&lib, &manifest)?;
    lib.write(neutralise)?;
    let active: Vec<String> = lib.read(|c| {
        let mut q = c.prepare("SELECT id FROM document WHERE trashed_at IS NULL ORDER BY id")?;
        let rows = q.query_map([], |r| r.get(0))?;
        Ok(rows.collect::<Result<_, _>>()?)
    })?;
    // Both indexes are rebuilt from source text, so a restore never depends on a copied index.
    lib.write(|tx| search::rebuild(tx))?;
    store::reconcile(&lib)?; // marks originals listed in missing_blobs, requeues dead leases

    let restored = lib.read(count_rows)?;
    // A backup made before notes existed does not count them; it must restore with none.
    let mut expected = manifest.counts.clone();
    if manifest.schema_version < NOTES_SCHEMA {
        expected.entry("document_note".into()).or_insert(0);
    }
    if restored != expected {
        return Err(FolioError::Invalid(format!(
            "restored library does not match the backup manifest: {restored:?} vs {:?}",
            manifest.counts
        )));
    }
    let shas: Vec<String> = lib.read(|c| {
        let mut q = c.prepare("SELECT sha256 FROM blob")?;
        Ok(q.query_map([], |r| r.get(0))?.collect::<Result<_, _>>()?)
    })?;
    for sha in shas.iter().filter(|s| !manifest.missing_blobs.contains(s)) {
        if !store::blob_file(&lib, sha)?.is_file() {
            return Err(FolioError::Internal(format!("restored original {sha} is not where the library looks")));
        }
    }
    // Open every record the way the UI will before reporting success.
    let loaded = lib.read(|c| load_documents(c, &active))?;
    Ok(loaded.len() as u32)
}

/// The restored catalog is one this build would have written: the same tables, indexes and
/// triggers (no planted trigger can undo `neutralise` or rewrite rows later), intact
/// references, 64-hex hashes, `new_id`-shaped IDs (they become paths and URLs), and every
/// blob row either shipped in the archive or listed as missing.
fn vet_catalog(lib: &Library, m: &Manifest) -> Result<(), FolioError> {
    let refuse = |what: &str| FolioError::Invalid(format!("this backup's catalog was not written by Folio: {what}"));
    let schema = |c: &Connection| -> rusqlite::Result<Vec<(String, String, Option<String>)>> {
        let mut q = c.prepare("SELECT type, name, sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_stat%' ORDER BY type, name")?;
        q.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?.collect()
    };
    let fresh = Connection::open_in_memory()?;
    for (_, name, sql) in MIGRATIONS {
        fresh.execute_batch(sql).map_err(|e| FolioError::Database(format!("migration {name}: {e}")))?;
    }
    let want = schema(&fresh)?;
    let shipped: HashSet<&str> = m.files.iter().filter(|f| f.path != CATALOG).map(|f| f.sha256.as_str()).collect();
    let missing: HashSet<&str> = m.missing_blobs.iter().map(String::as_str).collect();
    lib.read(|c| {
        if schema(c)? != want {
            return Err(refuse("its tables, indexes or triggers differ"));
        }
        if c.prepare("PRAGMA foreign_key_check")?.exists([])? {
            return Err(refuse("it has broken references"));
        }
        let mut q = c.prepare("SELECT sha256 FROM blob")?;
        for sha in q.query_map([], |r| r.get::<_, String>(0))? {
            let sha = sha?;
            if !is_sha256(&sha) || !(shipped.contains(sha.as_str()) || missing.contains(sha.as_str())) {
                return Err(refuse("an original is malformed or neither included nor listed as missing"));
            }
        }
        for (table, prefix) in ID_SHAPES {
            let mut q = c.prepare(&format!("SELECT id FROM {table}"))?;
            for id in q.query_map([], |r| r.get::<_, String>(0))? {
                if !store::valid_id(&id?, prefix) {
                    return Err(refuse(&format!("a malformed {table} id")));
                }
            }
        }
        Ok(())
    })
}

/// Resets what belongs to the machine and the person who set it up, not to the catalog:
/// - AI: provider `off`, CLI command, disclosure acceptance and CLI consent cleared (preset,
///   exclusions and the other settings kept);
/// - the watch folder and its ledger;
/// - the Gmail and Telegram connections (their tokens are in the other machine's credential
///   store; options, filters and the per-item ledgers, which are provenance, are kept);
/// - backup history (destinations are paths on the other machine);
/// - queued and running jobs (restored job rows could name any work), with extraction and
///   thumbnails queued again for current revisions that have no extraction job left.
fn neutralise(tx: &rusqlite::Transaction) -> Result<(), FolioError> {
    settings::reset_machine_local(tx)?;
    tx.execute_batch(
        "DELETE FROM watch_file; DELETE FROM watch_folder; DELETE FROM backup_run;
         DELETE FROM job WHERE state IN ('queued', 'running'); DELETE FROM mail_account; DELETE FROM telegram_account;",
    )?;
    let todo: Vec<(String, String)> = {
        let mut q = tx.prepare(
            "SELECT r.id, b.media_type FROM document d
             JOIN revision r ON r.id = d.current_revision_id JOIN blob b ON b.id = r.blob_id
             WHERE NOT EXISTS (SELECT 1 FROM job j WHERE j.revision_id = r.id AND j.stage = ?1)",
        )?;
        q.query_map([enum_to_sql(&JobStage::Extract)?], |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<Result<_, _>>()?
    };
    for (revision, media_type) in todo {
        for (stage, ordinal) in import::initial_jobs(&media_type) {
            jobs::enqueue(tx, stage, &revision, ordinal, extract::ENGINE_VERSION)?;
        }
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Writing
// ---------------------------------------------------------------------------

/// A consistent copy of the catalog via the online backup API, as one self-contained file
/// in the library's staging directory (private storage; removed on drop).
fn snapshot(lib: &Library) -> Result<TempDb, FolioError> {
    let dir = store::staging_dir(lib);
    fs::create_dir_all(&dir)?;
    // `<pid>-` keeps reconcile in this process from deleting it.
    let tmp = TempDb(dir.join(format!("{}-{}.db", std::process::id(), new_id("bk"))));
    let mut dst = Connection::open(&tmp.0)?;
    lib.read(|src| {
        let backup = Backup::new(src, &mut dst)?;
        while !matches!(backup.step(-1)?, StepResult::Done) {
            std::thread::sleep(Duration::from_millis(20));
        }
        Ok(())
    })?;
    // The copied header still says WAL; make the snapshot a single file.
    dst.pragma_update_and_check(None, "journal_mode", "DELETE", |r| r.get::<_, String>(0))?;
    dst.close().map_err(|(_, e)| e)?;
    Ok(tmp)
}

fn build_manifest(lib: &Library, snapshot: &Path, created_at: i64) -> Result<Manifest, FolioError> {
    let c = Connection::open_with_flags(snapshot, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    let schema_version: u32 = c.pragma_query_value(None, "user_version", |r| r.get(0))?;
    let documents = c.query_row("SELECT count(*) FROM document WHERE trashed_at IS NULL", [], |r| r.get(0))?;
    let counts = count_rows(&c)?;
    let blobs: Vec<(String, i64)> = {
        let mut q = c.prepare("SELECT sha256, size FROM blob ORDER BY sha256")?;
        q.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<Result<_, _>>()?
    };
    drop(c);

    let (sha256, size) = store::hash_file(snapshot)?;
    let mut files = vec![FileEntry { path: CATALOG.into(), sha256, size }];
    let mut missing_blobs = Vec::new();
    for (sha, size) in blobs {
        let present = fs::metadata(store::blob_file(lib, &sha)?).is_ok_and(|m| m.is_file() && m.len() == size as u64);
        if present {
            files.push(FileEntry { path: format!("blobs/{sha}"), sha256: sha, size: size as u64 });
        } else {
            missing_blobs.push(sha);
        }
    }
    Ok(Manifest {
        format: FORMAT.into(),
        format_version: FORMAT_VERSION,
        schema_version,
        library_id: lib.id().into(),
        created_at,
        documents,
        counts,
        files,
        missing_blobs,
    })
}

fn count_rows(c: &Connection) -> Result<BTreeMap<String, i64>, FolioError> {
    let mut counts = BTreeMap::new();
    for table in COUNTED {
        counts.insert((*table).to_owned(), c.query_row(&format!("SELECT count(*) FROM {table}"), [], |r| r.get(0))?);
    }
    Ok(counts)
}

fn check_space(dest: &Path, manifest: &Manifest) -> Result<(), FolioError> {
    // Payload plus tar headers and padding, age chunk tags and the manifest, generously.
    let need = manifest.files.iter().map(|f| f.size + 1024).sum::<u64>() + (1 << 20);
    match store::available_space(dest) {
        Some(free) if free < need => Err(FolioError::OutOfSpace(format!(
            "the backup needs about {need} bytes and the destination has {free} free"
        ))),
        _ => Ok(()),
    }
}

fn drain_with_buf(r: &mut dyn Read, buf: &mut [u8]) -> io::Result<()> {
    loop {
        if r.read(buf)? == 0 {
            return Ok(());
        }
    }
}

fn write_archive(
    lib: &Library,
    path: &Path,
    encryptor: age::Encryptor,
    manifest: &Manifest,
    catalog: &Path,
    mut on_progress: impl FnMut(u32, u64),
) -> Result<(), FolioError> {
    let file = OpenOptions::new().write(true).create_new(true).open(path)?;
    let encrypted = encryptor.wrap_output(BufWriter::with_capacity(IO_BUF, file))?;
    let mut tar = tar::Builder::new(BufWriter::with_capacity(STREAM_BUF, encrypted));

    let json = serde_json::to_vec_pretty(manifest)?;
    append(&mut tar, MANIFEST, json.len() as u64, &json[..])?;
    let mut files_done: u32 = 0;
    let mut bytes_done: u64 = 0;
    let mut last_emit = Instant::now();
    for entry in &manifest.files {
        let source = match entry.path.as_str() {
            CATALOG => catalog.to_path_buf(),
            _ => store::blob_file(lib, &entry.sha256)?,
        };
        let reader = BufReader::with_capacity(STREAM_BUF, File::open(source)?.take(entry.size));
        let got = append(&mut tar, &entry.path, entry.size, reader)?;
        if got != (entry.sha256.clone(), entry.size) {
            return Err(FolioError::Io(format!(
                "{} changed or is damaged on disk; no backup was written",
                entry.path
            )));
        }
        files_done = files_done.saturating_add(1);
        bytes_done = bytes_done.saturating_add(entry.size);
        if last_emit.elapsed() >= Duration::from_millis(80) {
            last_emit = Instant::now();
            on_progress(files_done, bytes_done);
        }
    }
    on_progress(files_done, bytes_done);
    let encrypted = tar.into_inner()?.into_inner().map_err(|e| e.into_error())?;
    let file = encrypted.finish()?.into_inner().map_err(|e| e.into_error())?;
    file.sync_all()?;
    Ok(())
}

/// Appends one regular file and returns the SHA-256 and length of what was written.
fn append<W: Write>(tar: &mut tar::Builder<W>, path: &str, size: u64, data: impl Read) -> Result<(String, u64), FolioError> {
    let mut header = tar::Header::new_ustar();
    header.set_entry_type(tar::EntryType::Regular);
    header.set_size(size);
    header.set_mode(0o600);
    header.set_mtime(0);
    let mut data = Hashing::new(data);
    tar.append_data(&mut header, path, &mut data)?;
    Ok(data.finish())
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

/// Decrypts and walks an archive: validates the manifest, hands every listed file to
/// `extract` and checks its hash and size, rejects anything unlisted or missing, and reads
/// to the end so the final chunk's authentication is checked too.
fn read_archive(
    path: &Path,
    passphrase: &SecretString,
    mut extract: impl FnMut(&FileEntry, &mut dyn Read) -> Result<(), FolioError>,
) -> Result<Manifest, FolioError> {
    let file = File::open(path).map_err(|e| match e.kind() {
        io::ErrorKind::NotFound => FolioError::NotFound(format!("backup archive {} not found", path.display())),
        _ => e.into(),
    })?;
    let decryptor = age::Decryptor::new_buffered(BufReader::with_capacity(IO_BUF, file)).map_err(decrypt_error)?;
    if !decryptor.is_scrypt() {
        return Err(FolioError::Invalid("not a passphrase-protected Folio backup".into()));
    }
    let identity = age::scrypt::Identity::new(passphrase.clone());
    let mut plain = decryptor.decrypt(std::iter::once(&identity as &dyn age::Identity)).map_err(decrypt_error)?;

    let manifest = {
        let mut archive = tar::Archive::new(&mut plain);
        let mut entries = archive.entries().map_err(archive_error)?;
        let mut first = entries.next().ok_or_else(damaged)?.map_err(archive_error)?;
        if first.path_bytes().as_ref() != MANIFEST.as_bytes() || first.size() > MAX_MANIFEST_BYTES {
            return Err(FolioError::Invalid("not a Folio backup: no manifest".into()));
        }
        let mut json = Vec::new();
        first.read_to_end(&mut json).map_err(archive_error)?;
        let manifest: Manifest =
            serde_json::from_slice(&json).map_err(|_| FolioError::Invalid("backup manifest is unreadable".into()))?;
        check_manifest(&manifest)?;

        let mut pending: HashMap<String, FileEntry> =
            manifest.files.iter().map(|f| (f.path.clone(), f.clone())).collect();
        for entry in entries {
            let mut entry = entry.map_err(archive_error)?;
            let name = String::from_utf8_lossy(&entry.path_bytes()).into_owned();
            let Some(want) = pending.remove(&name) else {
                return Err(FolioError::Invalid(format!("backup holds an unexpected entry {name}")));
            };
            if entry.header().entry_type() != tar::EntryType::Regular || entry.size() != want.size {
                return Err(damaged());
            }
            let mut data = Hashing::new(&mut entry);
            extract(&want, &mut data)?;
            let mut rest = [0u8; 8192];
            drain_with_buf(&mut data, &mut rest).map_err(archive_error)?;
            if data.finish() != (want.sha256.clone(), want.size) {
                return Err(FolioError::Invalid(format!("{name} in the backup failed its checksum")));
            }
        }
        if !pending.is_empty() {
            return Err(damaged());
        }
        manifest
    };
    io::copy(&mut plain, &mut io::sink()).map_err(archive_error)?;
    Ok(manifest)
}

/// Format, schema and file list are something this build can restore, and every path is
/// one the restore maps to a fixed place (no traversal, no duplicates).
fn check_manifest(m: &Manifest) -> Result<(), FolioError> {
    if m.format != FORMAT {
        return Err(FolioError::Invalid("not a Folio backup".into()));
    }
    let latest = MIGRATIONS.last().map_or(0, |m| m.0);
    if m.format_version != FORMAT_VERSION || m.schema_version > latest {
        return Err(FolioError::Unsupported(format!(
            "this backup (format {}, schema {}) was made by a newer Folio; this build reads format {FORMAT_VERSION}, schema {latest}",
            m.format_version, m.schema_version
        )));
    }
    let mut seen = std::collections::HashSet::new();
    let catalogs = m.files.iter().filter(|f| f.path == CATALOG).count();
    for f in &m.files {
        let ok = f.path == CATALOG || f.path.strip_prefix("blobs/").is_some_and(|s| s == f.sha256 && is_sha256(s));
        if !ok || !is_sha256(&f.sha256) || !seen.insert(&f.path) {
            return Err(FolioError::Invalid(format!("backup manifest lists an invalid entry {}", f.path)));
        }
    }
    if catalogs != 1 {
        return Err(FolioError::Invalid("backup manifest lists no catalog".into()));
    }
    let shipped: HashSet<&str> = m.files.iter().map(|f| f.sha256.as_str()).collect();
    let mut listed = HashSet::new();
    if let Some(bad) = m.missing_blobs.iter().find(|s| !is_sha256(s) || shipped.contains(s.as_str()) || !listed.insert(*s)) {
        return Err(FolioError::Invalid(format!("backup manifest lists an invalid missing original {bad:?}")));
    }
    Ok(())
}

fn decrypt_error(e: age::DecryptError) -> FolioError {
    use age::DecryptError as E;
    match e {
        E::DecryptionFailed | E::KeyDecryptionFailed | E::NoMatchingKeys => {
            FolioError::NeedsPassword("the passphrase does not open this backup".into())
        }
        E::ExcessiveWork { .. } => {
            FolioError::Unsupported("this backup needs more work to unlock than this computer allows".into())
        }
        E::Io(e) => archive_error(e),
        _ => FolioError::Invalid("not a Folio backup, or its header is damaged".into()),
    }
}

/// Reading the archive: failed authentication and early end both mean a damaged file.
fn archive_error(e: io::Error) -> FolioError {
    match e.kind() {
        io::ErrorKind::InvalidData | io::ErrorKind::UnexpectedEof => damaged(),
        _ => e.into(),
    }
}

fn damaged() -> FolioError {
    FolioError::Invalid("the backup archive is damaged or incomplete".into())
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/// Hashes what passes through.
pub(crate) struct Hashing<R> {
    inner: R,
    hasher: Sha256,
    len: u64,
}

impl<R> Hashing<R> {
    pub(crate) fn new(inner: R) -> Self {
        Self { inner, hasher: Sha256::new(), len: 0 }
    }
    pub(crate) fn finish(self) -> (String, u64) {
        (self.hasher.finalize().iter().map(|b| format!("{b:02x}")).collect(), self.len)
    }
}

impl<R: Read> Read for Hashing<R> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let n = self.inner.read(buf)?;
        self.hasher.update(&buf[..n]);
        self.len += n as u64;
        Ok(n)
    }
}

/// Removes the file at the path it holds when dropped; `mem::forget` keeps it.
struct RemoveOnDrop(Option<PathBuf>);

impl RemoveOnDrop {
    fn path(&self) -> &Path {
        self.0.as_deref().expect("set until forgotten")
    }
}

impl Drop for RemoveOnDrop {
    fn drop(&mut self) {
        if let Some(p) = self.0.take() {
            let _ = fs::remove_file(p);
        }
    }
}

/// The catalog snapshot and any journal files SQLite left beside it.
struct TempDb(PathBuf);

impl Drop for TempDb {
    fn drop(&mut self) {
        for suffix in ["", "-journal", "-wal", "-shm"] {
            let _ = fs::remove_file(with_suffix(&self.0, suffix));
        }
    }
}

/// A failed restore leaves nothing: the folder it created, or what it wrote into the empty
/// folder it was given. `mem::forget` keeps the result.
struct Discard {
    dir: PathBuf,
    created: bool,
}

impl Drop for Discard {
    fn drop(&mut self) {
        if self.created {
            let _ = fs::remove_dir_all(&self.dir);
        } else if let Ok(entries) = fs::read_dir(&self.dir) {
            for e in entries.flatten() {
                let p = e.path();
                let _ = if p.is_dir() { fs::remove_dir_all(&p) } else { fs::remove_file(&p) };
            }
        }
    }
}

fn with_suffix(path: &Path, suffix: &str) -> PathBuf {
    let mut s = path.as_os_str().to_owned();
    s.push(suffix);
    PathBuf::from(s)
}

/// `folio-backup-YYYYMMDD-HHMMSS[-N].tar.age`, never an existing name.
fn free_archive_name(dest: &Path, at: i64) -> PathBuf {
    let (y, mo, d, h, mi, s) = utc_parts(at);
    let stem = format!("folio-backup-{y:04}{mo:02}{d:02}-{h:02}{mi:02}{s:02}");
    (1..)
        .map(|n| dest.join(if n == 1 { format!("{stem}.tar.age") } else { format!("{stem}-{n}.tar.age") }))
        .find(|p| !p.exists() && !with_suffix(p, ".partial").exists())
        .expect("unbounded")
}

fn is_sha256(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// UTC (year, month, day, hour, minute, second) of epoch milliseconds (civil-from-days).
pub(crate) fn utc_parts(ms: i64) -> (i64, u32, u32, u32, u32, u32) {
    let secs = ms.div_euclid(1000);
    let (days, sod) = (secs.div_euclid(86_400), secs.rem_euclid(86_400));
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    (y, m as u32, d as u32, (sod / 3600) as u32, (sod % 3600 / 60) as u32, (sod % 60) as u32)
}

#[cfg(test)]
mod tests {
    #[test]
    fn utc_parts_known_dates() {
        assert_eq!(super::utc_parts(0), (1970, 1, 1, 0, 0, 0));
        assert_eq!(super::utc_parts(951_782_400_000), (2000, 2, 29, 0, 0, 0));
        assert_eq!(super::utc_parts(1_797_115_815_000), (2026, 12, 12, 22, 50, 15));
    }
}
