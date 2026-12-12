-- Folio schema v1 (plan §03).
-- Conventions:
-- * Text IDs are stable random IDs with a type prefix (see contract.rs). Pages, spans,
--   artifacts and jobs use integer keys: they are addressed by revision + ordinal.
-- * Timestamps are UTC milliseconds since the epoch. Date-only values are 'YYYY-MM-DD'.
-- * Enum-like text columns hold the camelCase names the contract serializes.
-- * Catalog rows carry library_id, and composite foreign keys (library_id, x_id) keep every
--   reference inside one library. Never use ON DELETE SET NULL on those keys: it would null
--   library_id too.

CREATE TABLE library (
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  created_at INTEGER NOT NULL
) STRICT;

-- Filing --------------------------------------------------------------------

CREATE TABLE folder (
  id         TEXT PRIMARY KEY,
  library_id TEXT NOT NULL REFERENCES library(id),
  parent_id  TEXT,
  name       TEXT NOT NULL CHECK (length(trim(name)) > 0),
  created_at INTEGER NOT NULL,
  UNIQUE (library_id, id),
  FOREIGN KEY (library_id, parent_id) REFERENCES folder(library_id, id)
) STRICT;
CREATE UNIQUE INDEX folder_sibling_name ON folder(library_id, coalesce(parent_id, ''), name COLLATE NOCASE);
CREATE INDEX folder_parent ON folder(parent_id);

-- Nested folders may not form a cycle.
CREATE TRIGGER folder_no_cycle BEFORE UPDATE OF parent_id ON folder
WHEN NEW.parent_id IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'folder cycle')
  WHERE EXISTS (
    WITH RECURSIVE up(id) AS (
      SELECT NEW.parent_id
      UNION
      SELECT f.parent_id FROM folder f JOIN up ON f.id = up.id WHERE f.parent_id IS NOT NULL
    )
    SELECT 1 FROM up WHERE up.id = NEW.id
  );
END;

CREATE TABLE category (
  id         TEXT PRIMARY KEY,
  library_id TEXT NOT NULL REFERENCES library(id),
  name       TEXT NOT NULL CHECK (length(trim(name)) > 0),
  name_key   TEXT NOT NULL,               -- db::name_key(name)
  color      TEXT,
  created_at INTEGER NOT NULL,
  UNIQUE (library_id, id),
  UNIQUE (library_id, name_key)
) STRICT;

CREATE TABLE tag (
  id         TEXT PRIMARY KEY,
  library_id TEXT NOT NULL REFERENCES library(id),
  name       TEXT NOT NULL CHECK (length(trim(name)) > 0),  -- display casing
  name_key   TEXT NOT NULL,                                 -- db::name_key(name)
  created_at INTEGER NOT NULL,
  UNIQUE (library_id, id),
  UNIQUE (library_id, name_key)
) STRICT;

-- Identical names are allowed; aliases and the note disambiguate.
CREATE TABLE person (
  id         TEXT PRIMARY KEY,
  library_id TEXT NOT NULL REFERENCES library(id),
  name       TEXT NOT NULL CHECK (length(trim(name)) > 0),
  note       TEXT,
  created_at INTEGER NOT NULL,
  UNIQUE (library_id, id)
) STRICT;

CREATE TABLE alias (
  id         TEXT PRIMARY KEY,
  library_id TEXT NOT NULL,
  person_id  TEXT NOT NULL,
  alias      TEXT NOT NULL CHECK (length(trim(alias)) > 0),
  alias_key  TEXT NOT NULL,
  UNIQUE (person_id, alias_key),
  FOREIGN KEY (library_id, person_id) REFERENCES person(library_id, id) ON DELETE CASCADE
) STRICT;
CREATE INDEX alias_lookup ON alias(library_id, alias_key);

-- Bytes, documents, revisions --------------------------------------------------

-- Immutable bytes, stored by hash under the library directory.
CREATE TABLE blob (
  id         TEXT PRIMARY KEY,
  library_id TEXT NOT NULL REFERENCES library(id),
  sha256     TEXT NOT NULL CHECK (length(sha256) = 64),
  size       INTEGER NOT NULL CHECK (size >= 0),
  media_type TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  missing_at INTEGER,                     -- managed copy failed verification
  UNIQUE (library_id, id),
  UNIQUE (library_id, sha256)
) STRICT;

CREATE TABLE import_batch (
  id               TEXT PRIMARY KEY,
  library_id       TEXT NOT NULL REFERENCES library(id),
  idempotency_key  TEXT NOT NULL,
  keep_subfolders  INTEGER NOT NULL CHECK (keep_subfolders IN (0, 1)),
  target_folder_id TEXT,
  on_duplicate     TEXT NOT NULL CHECK (on_duplicate IN ('skip', 'addSource', 'keepSeparate')),
  state            TEXT NOT NULL DEFAULT 'queued' CHECK (state IN ('queued', 'running', 'done', 'cancelled')),
  created_at       INTEGER NOT NULL,
  UNIQUE (library_id, id),
  UNIQUE (library_id, idempotency_key),
  FOREIGN KEY (library_id, target_folder_id) REFERENCES folder(library_id, id)
) STRICT;

CREATE TABLE document (
  id                  TEXT PRIMARY KEY,
  library_id          TEXT NOT NULL REFERENCES library(id),
  title               TEXT NOT NULL,
  doc_date            TEXT CHECK (doc_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  doc_date_precision  TEXT CHECK (doc_date_precision IN ('year', 'month', 'day')),
  doc_date_source     TEXT CHECK (doc_date_source IN ('user', 'document', 'filename', 'import')),
  added_at            INTEGER NOT NULL,
  folder_id           TEXT,
  category_id         TEXT,
  starred             INTEGER NOT NULL DEFAULT 0 CHECK (starred IN (0, 1)),
  review_state        TEXT NOT NULL DEFAULT 'inbox' CHECK (review_state IN ('inbox', 'reviewed')),
  current_revision_id TEXT NOT NULL,
  version             INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  trashed_at          INTEGER,
  CHECK ((doc_date IS NULL) = (doc_date_precision IS NULL)
     AND (doc_date IS NULL) = (doc_date_source IS NULL)),
  UNIQUE (library_id, id),
  FOREIGN KEY (library_id, folder_id) REFERENCES folder(library_id, id),
  FOREIGN KEY (library_id, category_id) REFERENCES category(library_id, id),
  -- The current revision must be one of this document's revisions.
  FOREIGN KEY (id, current_revision_id) REFERENCES revision(document_id, id) DEFERRABLE INITIALLY DEFERRED
) STRICT;
-- Active documents by library plus each sort/filter key, ID as the stable tie-breaker.
CREATE INDEX document_by_folder   ON document(library_id, folder_id, id)   WHERE trashed_at IS NULL;
CREATE INDEX document_by_category ON document(library_id, category_id, id) WHERE trashed_at IS NULL;
CREATE INDEX document_by_date     ON document(library_id, doc_date, id)    WHERE trashed_at IS NULL;
CREATE INDEX document_by_added    ON document(library_id, added_at, id)    WHERE trashed_at IS NULL;

CREATE TABLE revision (
  id                TEXT PRIMARY KEY,
  library_id        TEXT NOT NULL,
  document_id       TEXT NOT NULL,
  blob_id           TEXT NOT NULL,
  predecessor_id    TEXT REFERENCES revision(id),
  original_filename TEXT NOT NULL,
  capture_source    TEXT NOT NULL CHECK (capture_source IN ('import', 'scan', 'watch')),
  import_batch_id   TEXT,
  page_count        INTEGER CHECK (page_count >= 0),   -- NULL until extracted
  created_at        INTEGER NOT NULL,
  UNIQUE (library_id, id),
  UNIQUE (document_id, id),
  FOREIGN KEY (library_id, document_id) REFERENCES document(library_id, id) ON DELETE CASCADE,
  FOREIGN KEY (library_id, blob_id) REFERENCES blob(library_id, id),
  FOREIGN KEY (library_id, import_batch_id) REFERENCES import_batch(library_id, id)
) STRICT;
CREATE INDEX revision_blob ON revision(blob_id);   -- delete bytes only when unreferenced

-- Where a revision's bytes came from. Paths are optional and private: never sent to the
-- UI or written to diagnostics.
CREATE TABLE import_source (
  id                 TEXT PRIMARY KEY,
  library_id         TEXT NOT NULL,
  revision_id        TEXT NOT NULL,
  batch_id           TEXT,
  original_filename  TEXT NOT NULL,
  original_path      TEXT,
  source_modified_at INTEGER,
  imported_at        INTEGER NOT NULL,
  FOREIGN KEY (library_id, revision_id) REFERENCES revision(library_id, id) ON DELETE CASCADE,
  FOREIGN KEY (library_id, batch_id) REFERENCES import_batch(library_id, id)
) STRICT;
CREATE INDEX import_source_revision ON import_source(revision_id);

-- Pages, text, derived artifacts ----------------------------------------------------

CREATE TABLE page (
  id             INTEGER PRIMARY KEY,   -- stable rowid: page_fts is external-content keyed on it
  revision_id    TEXT NOT NULL REFERENCES revision(id) ON DELETE CASCADE,
  ordinal        INTEGER NOT NULL CHECK (ordinal >= 1),
  width_pt       REAL,
  height_pt      REAL,
  rotation       INTEGER NOT NULL DEFAULT 0 CHECK (rotation IN (0, 90, 180, 270)),
  text_origin    TEXT NOT NULL DEFAULT 'none' CHECK (text_origin IN ('none', 'native', 'ocr', 'mixed')),
  language       TEXT,
  confidence     REAL,
  text           TEXT NOT NULL DEFAULT '',   -- indexed source text, kept so indexes can be rebuilt
  engine_version TEXT NOT NULL DEFAULT '',
  UNIQUE (revision_id, ordinal)
) STRICT;

-- Offsets are UTF-8 byte offsets into page.text; convert to UTF-16 at the contract edge.
CREATE TABLE text_span (
  id           INTEGER PRIMARY KEY,
  page_id      INTEGER NOT NULL REFERENCES page(id) ON DELETE CASCADE,
  start_offset INTEGER NOT NULL CHECK (start_offset >= 0),
  end_offset   INTEGER NOT NULL CHECK (end_offset >= start_offset),
  x REAL, y REAL, w REAL, h REAL,            -- optional rectangle, fractions of the page
  origin       TEXT NOT NULL CHECK (origin IN ('native', 'ocr')),
  confidence   REAL
) STRICT;
CREATE INDEX text_span_page ON text_span(page_id, start_offset);

-- User corrections live apart from extracted text and survive reindexing, so they key on
-- revision + page ordinal rather than page.id.
CREATE TABLE text_correction (
  id           INTEGER PRIMARY KEY,
  revision_id  TEXT NOT NULL REFERENCES revision(id) ON DELETE CASCADE,
  ordinal      INTEGER NOT NULL CHECK (ordinal >= 1),
  start_offset INTEGER NOT NULL,
  end_offset   INTEGER NOT NULL,
  original     TEXT NOT NULL,               -- for re-anchoring after reindex
  replacement  TEXT NOT NULL,
  created_at   INTEGER NOT NULL
) STRICT;
CREATE INDEX text_correction_page ON text_correction(revision_id, ordinal);

-- Previews and other derivatives. Caches: deletable at any time.
CREATE TABLE artifact (
  id             INTEGER PRIMARY KEY,
  revision_id    TEXT NOT NULL REFERENCES revision(id) ON DELETE CASCADE,
  ordinal        INTEGER NOT NULL DEFAULT 0,   -- page ordinal, 0 = whole revision
  kind           TEXT NOT NULL,                -- 'thumbnail', 'page', ...
  scale          TEXT NOT NULL DEFAULT '',     -- contract ScaleBucket name
  engine_version TEXT NOT NULL,
  path           TEXT NOT NULL,                -- relative to the library cache directory
  created_at     INTEGER NOT NULL,
  UNIQUE (revision_id, ordinal, kind, scale, engine_version)
) STRICT;

-- Many-to-many links ---------------------------------------------------------------

CREATE TABLE document_tag (
  library_id  TEXT NOT NULL,
  document_id TEXT NOT NULL,
  tag_id      TEXT NOT NULL,
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (document_id, tag_id),
  FOREIGN KEY (library_id, document_id) REFERENCES document(library_id, id) ON DELETE CASCADE,
  FOREIGN KEY (library_id, tag_id) REFERENCES tag(library_id, id) ON DELETE CASCADE
) STRICT;
CREATE INDEX document_tag_reverse ON document_tag(tag_id, document_id);

-- role '' means "no role"; one row per person/role pair.
CREATE TABLE document_person (
  library_id  TEXT NOT NULL,
  document_id TEXT NOT NULL,
  person_id   TEXT NOT NULL,
  role        TEXT NOT NULL DEFAULT '',
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (document_id, person_id, role),
  FOREIGN KEY (library_id, document_id) REFERENCES document(library_id, id) ON DELETE CASCADE,
  FOREIGN KEY (library_id, person_id) REFERENCES person(library_id, id) ON DELETE CASCADE
) STRICT;
CREATE INDEX document_person_reverse ON document_person(person_id, document_id);

-- Work, proposals, history, views ----------------------------------------------------

-- error_class holds a FolioError class, or one of 'needsPassword', 'previewUnavailable',
-- 'poorScan', which db::load_documents surfaces as document flags.
CREATE TABLE job (
  id               INTEGER PRIMARY KEY,
  library_id       TEXT NOT NULL REFERENCES library(id),
  stage            TEXT NOT NULL CHECK (stage IN ('import', 'extract', 'ocr', 'thumbnail', 'index', 'suggest')),
  revision_id      TEXT REFERENCES revision(id) ON DELETE CASCADE,
  ordinal          INTEGER NOT NULL DEFAULT 0,   -- page, 0 = whole revision
  engine_version   TEXT NOT NULL DEFAULT '',
  batch_id         TEXT REFERENCES import_batch(id),
  state            TEXT NOT NULL DEFAULT 'queued' CHECK (state IN ('queued', 'running', 'done', 'failed', 'cancelled')),
  priority         INTEGER NOT NULL DEFAULT 0,
  attempt          INTEGER NOT NULL DEFAULT 0,
  lease_expires_at INTEGER,
  input_hash       TEXT,
  error_class      TEXT,
  error_message    TEXT,
  created_at       INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL
) STRICT;
CREATE UNIQUE INDEX job_key ON job(revision_id, stage, ordinal, engine_version);
CREATE INDEX job_queue ON job(state, priority DESC, id) WHERE state IN ('queued', 'running');
CREATE INDEX job_batch ON job(batch_id);

CREATE TABLE suggestion (
  id              TEXT PRIMARY KEY,
  library_id      TEXT NOT NULL,
  document_id     TEXT NOT NULL,
  source_version  INTEGER NOT NULL,             -- document.version the proposal was computed against
  provider        TEXT NOT NULL,                -- 'rules', 'local-model', 'cli:claude', ...
  input_hash      TEXT NOT NULL,
  fields_json     TEXT NOT NULL CHECK (json_valid(fields_json)),     -- SuggestedField[]
  evidence_json   TEXT NOT NULL CHECK (json_valid(evidence_json)),   -- Evidence[]
  old_values_json TEXT CHECK (json_valid(old_values_json)),          -- values replaced on apply
  decision_json   TEXT CHECK (json_valid(decision_json)),            -- accepted keys and edits
  state           TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'applied', 'dismissed', 'skipped', 'stale')),
  created_at      INTEGER NOT NULL,
  decided_at      INTEGER,
  FOREIGN KEY (library_id, document_id) REFERENCES document(library_id, id) ON DELETE CASCADE
) STRICT;
CREATE INDEX suggestion_document ON suggestion(document_id, state);
-- A skipped proposal cannot come back unchanged.
CREATE UNIQUE INDEX suggestion_input ON suggestion(document_id, provider, input_hash);

-- Monotonic change log: undo order now, sync cursor later.
CREATE TABLE change (
  seq         INTEGER PRIMARY KEY AUTOINCREMENT,
  library_id  TEXT NOT NULL REFERENCES library(id),
  group_id    TEXT NOT NULL,               -- one user action = the undoId sent to the UI
  mutation_id TEXT NOT NULL,               -- client idempotency key
  entity_kind TEXT NOT NULL,               -- 'document' or a CatalogKind name
  entity_id   TEXT NOT NULL,
  old_json    TEXT CHECK (json_valid(old_json)),
  new_json    TEXT CHECK (json_valid(new_json)),
  created_at  INTEGER NOT NULL,
  undone_at   INTEGER
) STRICT;
CREATE INDEX change_group ON change(group_id);
CREATE INDEX change_entity ON change(entity_id, seq);   -- purge history with the document
CREATE INDEX change_mutation ON change(mutation_id);

CREATE TABLE saved_view (
  id             TEXT PRIMARY KEY,
  library_id     TEXT NOT NULL REFERENCES library(id),
  name           TEXT NOT NULL CHECK (length(trim(name)) > 0),
  filter_json    TEXT NOT NULL CHECK (json_valid(filter_json)),   -- contract Filters, stable IDs
  filter_version INTEGER NOT NULL DEFAULT 1,
  broken         INTEGER NOT NULL DEFAULT 0 CHECK (broken IN (0, 1)),
  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL,
  UNIQUE (library_id, id)
) STRICT;

-- Full-text indexes -----------------------------------------------------------------

-- Metadata index: one row per active document, rebuilt by search::index_metadata in the
-- same transaction as the fields it covers.
CREATE VIRTUAL TABLE document_fts USING fts5(
  document_id UNINDEXED,
  title,
  original_filename,
  labels,                                   -- folder, category, tags, people and aliases
  tokenize = 'unicode61 remove_diacritics 2'
);

-- Page index over page.text, kept in sync by the triggers below.
CREATE VIRTUAL TABLE page_fts USING fts5(
  text,
  content = 'page',
  content_rowid = 'id',
  tokenize = 'unicode61 remove_diacritics 2'
);

CREATE TRIGGER page_fts_insert AFTER INSERT ON page BEGIN
  INSERT INTO page_fts(rowid, text) VALUES (NEW.id, NEW.text);
END;
CREATE TRIGGER page_fts_delete AFTER DELETE ON page BEGIN
  INSERT INTO page_fts(page_fts, rowid, text) VALUES ('delete', OLD.id, OLD.text);
END;
CREATE TRIGGER page_fts_update AFTER UPDATE OF text ON page BEGIN
  INSERT INTO page_fts(page_fts, rowid, text) VALUES ('delete', OLD.id, OLD.text);
  INSERT INTO page_fts(rowid, text) VALUES (NEW.id, NEW.text);
END;
