//! The library handle: one directory holding `folio.db` (SQLite, WAL) plus managed files.
//! Writes go through one writer connection; reads use a separate connection and see one
//! consistent snapshot per `read` call.

mod documents;

pub use documents::load_documents;

use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard, RwLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use rusqlite::{Connection, Transaction, TransactionBehavior};
use serde::{Serialize, de::DeserializeOwned};

use crate::contract::FolioEvent;
use crate::error::FolioError;

/// `(version, name, sql)` for every file in `src/db/migrations`, in version order.
const MIGRATIONS: &[(u32, &str, &str)] = include!(concat!(env!("OUT_DIR"), "/migrations.rs"));
const DB_FILE: &str = "folio.db";

type EventSink = Box<dyn Fn(&FolioEvent) + Send + Sync>;

pub struct Library {
    root: PathBuf,
    id: String,
    writer: Mutex<Connection>,
    // ponytail: a single read connection behind a mutex; pool readers if concurrent
    // queries ever contend (search while OCR writes is fine: WAL readers never block).
    reader: Mutex<Connection>,
    sink: RwLock<Option<EventSink>>,
}

impl Library {
    /// Opens the library in `root`, creating the directory and database if needed and
    /// applying pending migrations.
    pub fn open(root: impl AsRef<Path>) -> Result<Self, FolioError> {
        let root = root.as_ref().to_path_buf();
        std::fs::create_dir_all(&root)?;
        let path = root.join(DB_FILE);

        let mut writer = Connection::open(&path)?;
        writer.pragma_update_and_check(None, "journal_mode", "WAL", |r| r.get::<_, String>(0))?;
        writer.execute_batch("PRAGMA foreign_keys = ON; PRAGMA synchronous = NORMAL;")?;
        writer.busy_timeout(Duration::from_secs(5))?;
        migrate(&mut writer)?;
        let id = ensure_library_row(&writer, &root)?;

        let reader = Connection::open(&path)?;
        // 64 MB page cache: measured to halve median search time on a 10k-document library.
        reader.execute_batch("PRAGMA foreign_keys = ON; PRAGMA query_only = ON; PRAGMA cache_size = -65536;")?;
        reader.busy_timeout(Duration::from_secs(5))?;

        Ok(Self {
            root,
            id,
            writer: Mutex::new(writer),
            reader: Mutex::new(reader),
            sink: RwLock::new(None),
        })
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    /// The `library.id` every catalog row in this database carries.
    pub fn id(&self) -> &str {
        &self.id
    }

    /// Runs `f` in an IMMEDIATE transaction on the writer and commits if it returns `Ok`.
    /// Keep these short: every other write waits.
    pub fn write<T>(
        &self,
        f: impl FnOnce(&Transaction) -> Result<T, FolioError>,
    ) -> Result<T, FolioError> {
        let mut conn = lock(&self.writer);
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let out = f(&tx)?;
        tx.commit()?;
        Ok(out)
    }

    /// Runs `f` on the read connection inside one snapshot.
    pub fn read<T>(&self, f: impl FnOnce(&Connection) -> Result<T, FolioError>) -> Result<T, FolioError> {
        let mut conn = lock(&self.reader);
        let tx = conn.transaction()?;
        f(&tx)
    }

    /// Routes events to the host (Tauri `emit`, CLI printing, tests).
    pub fn set_event_sink(&self, sink: impl Fn(&FolioEvent) + Send + Sync + 'static) {
        *self.sink.write().unwrap_or_else(|e| e.into_inner()) = Some(Box::new(sink));
    }

    /// Call after the transaction that caused the event has committed.
    pub fn emit(&self, event: FolioEvent) {
        if let Some(sink) = self.sink.read().unwrap_or_else(|e| e.into_inner()).as_ref() {
            sink(&event);
        }
    }
}

/// A panic inside `read`/`write` rolls the transaction back, so the connection stays usable.
fn lock(m: &Mutex<Connection>) -> MutexGuard<'_, Connection> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

fn migrate(conn: &mut Connection) -> Result<(), FolioError> {
    let current: u32 = conn.pragma_query_value(None, "user_version", |r| r.get(0))?;
    let latest = MIGRATIONS.last().map_or(0, |m| m.0);
    if current > latest {
        return Err(FolioError::Unsupported(format!(
            "library schema {current} is newer than this build ({latest})"
        )));
    }
    for &(version, name, sql) in MIGRATIONS.iter().filter(|m| m.0 > current) {
        let tx = conn.transaction()?;
        tx.execute_batch(sql)
            .map_err(|e| FolioError::Database(format!("migration {name}: {e}")))?;
        tx.pragma_update(None, "user_version", version)?;
        tx.commit()?;
    }
    Ok(())
}

fn ensure_library_row(conn: &Connection, root: &Path) -> Result<String, FolioError> {
    let existing = conn.query_row("SELECT id FROM library ORDER BY created_at LIMIT 1", [], |r| r.get(0));
    match existing {
        Ok(id) => Ok(id),
        Err(rusqlite::Error::QueryReturnedNoRows) => {
            let id = new_id("lib");
            let name = root.file_name().map_or("Library".into(), |n| n.to_string_lossy().into_owned());
            conn.execute(
                "INSERT INTO library (id, name, created_at) VALUES (?1, ?2, ?3)",
                (&id, &name, now_ms()),
            )?;
            Ok(id)
        }
        Err(e) => Err(e.into()),
    }
}

/// A new stable random ID such as `d_3f2a…`.
pub fn new_id(prefix: &str) -> String {
    format!("{prefix}_{}", uuid::Uuid::new_v4().simple())
}

/// Current time as UTC milliseconds since the epoch.
pub fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis() as i64)
}

/// Uniqueness key for tag, category and alias names: case- and spacing-insensitive.
// ponytail: no Unicode normalization (NFKC) yet; add the unicode-normalization crate when
// composed/decomposed duplicates show up.
pub fn name_key(name: &str) -> String {
    name.split_whitespace().collect::<Vec<_>>().join(" ").to_lowercase()
}

/// Contract enum -> the text stored in enum-like columns (its camelCase serde name).
pub fn enum_to_sql<T: Serialize>(value: &T) -> Result<String, FolioError> {
    match serde_json::to_value(value)? {
        serde_json::Value::String(s) => Ok(s),
        other => Err(FolioError::Internal(format!("{other} is not a unit enum"))),
    }
}

/// Text from an enum-like column -> contract enum.
pub fn enum_from_sql<T: DeserializeOwned>(text: &str) -> Result<T, FolioError> {
    Ok(serde_json::from_value(serde_json::Value::String(text.to_owned()))?)
}
