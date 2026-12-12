-- Wave 2 prep: per-library settings as one JSON document (contract `Settings`).
CREATE TABLE settings (
  library_id TEXT PRIMARY KEY REFERENCES library(id),
  json       TEXT NOT NULL CHECK (json_valid(json)),
  updated_at INTEGER NOT NULL
) STRICT;
