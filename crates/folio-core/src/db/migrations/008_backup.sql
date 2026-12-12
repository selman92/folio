-- Track H: verified backups, newest last, for `backup_status`. Only archives that were read
-- back and matched their manifest are recorded. Never holds the passphrase.
CREATE TABLE backup_run (
  id           INTEGER PRIMARY KEY,
  library_id   TEXT NOT NULL REFERENCES library(id),
  destination  TEXT NOT NULL,
  archive_path TEXT NOT NULL,
  bytes        INTEGER NOT NULL CHECK (bytes >= 0),
  documents    INTEGER NOT NULL CHECK (documents >= 0),
  verified_at  INTEGER NOT NULL
) STRICT;
CREATE INDEX backup_run_latest ON backup_run(library_id, verified_at);
