-- Track M: the opt-in watch folder and its per-file import ledger.

CREATE TABLE watch_folder (
  library_id   TEXT PRIMARY KEY REFERENCES library(id),
  path         TEXT NOT NULL,
  set_at       INTEGER NOT NULL,
  last_scan_at INTEGER
) STRICT;

-- One row per file name seen in a watched folder (rows outlive a change of folder, so
-- switching back re-imports nothing). `seen_*` is the last observation: a file is ready when
-- two ticks in a row see the same size and modification time. `done_*` is the version
-- already handled (imported, a duplicate, or given up on), so each version is imported once
-- across restarts. `imports` counts the new documents this name produced (no foreign key:
-- `document_id`, the latest, may be purged).
CREATE TABLE watch_file (
  library_id    TEXT NOT NULL REFERENCES library(id),
  folder        TEXT NOT NULL,
  name          TEXT NOT NULL,
  seen_size     INTEGER NOT NULL,
  seen_modified INTEGER NOT NULL,
  attempts      INTEGER NOT NULL DEFAULT 0,
  done_size     INTEGER,
  done_modified INTEGER,
  imports       INTEGER NOT NULL DEFAULT 0,
  imported_at   INTEGER,
  document_id   TEXT,
  PRIMARY KEY (library_id, folder, name)
) STRICT;
