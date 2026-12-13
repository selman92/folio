-- Document notes & contextual comments: timestamped per-document notes indexed in document_fts.

CREATE TABLE document_note (
  id          TEXT PRIMARY KEY,
  library_id  TEXT NOT NULL,
  document_id TEXT NOT NULL,
  body        TEXT NOT NULL CHECK (length(trim(body)) > 0),
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  UNIQUE (library_id, id),
  FOREIGN KEY (library_id, document_id) REFERENCES document(library_id, id) ON DELETE CASCADE
) STRICT;
CREATE INDEX document_note_by_doc ON document_note(document_id, created_at DESC, id DESC);

-- Extend document_search + document_fts with a `notes` column.
DROP TABLE document_vocab;
DROP TRIGGER document_fts_insert;
DROP TRIGGER document_fts_delete;
DROP TRIGGER document_fts_update;
DROP TABLE document_fts;

ALTER TABLE document_search ADD COLUMN notes TEXT NOT NULL DEFAULT '';

CREATE VIRTUAL TABLE document_fts USING fts5(
  document_id UNINDEXED,
  title,
  original_filename,
  labels,
  notes,
  content = 'document_search',
  content_rowid = 'id',
  tokenize = 'unicode61 remove_diacritics 2'
);

CREATE TRIGGER document_fts_insert AFTER INSERT ON document_search BEGIN
  INSERT INTO document_fts(rowid, document_id, title, original_filename, labels, notes)
  VALUES (NEW.id, NEW.document_id, NEW.title, NEW.original_filename, NEW.labels, NEW.notes);
  UPDATE search_state SET generation = generation + 1;
END;
CREATE TRIGGER document_fts_delete AFTER DELETE ON document_search BEGIN
  INSERT INTO document_fts(document_fts, rowid, document_id, title, original_filename, labels, notes)
  VALUES ('delete', OLD.id, OLD.document_id, OLD.title, OLD.original_filename, OLD.labels, OLD.notes);
  UPDATE search_state SET generation = generation + 1;
END;
CREATE TRIGGER document_fts_update AFTER UPDATE ON document_search BEGIN
  INSERT INTO document_fts(document_fts, rowid, document_id, title, original_filename, labels, notes)
  VALUES ('delete', OLD.id, OLD.document_id, OLD.title, OLD.original_filename, OLD.labels, OLD.notes);
  INSERT INTO document_fts(rowid, document_id, title, original_filename, labels, notes)
  VALUES (NEW.id, NEW.document_id, NEW.title, NEW.original_filename, NEW.labels, NEW.notes);
  UPDATE search_state SET generation = generation + 1;
END;

INSERT INTO document_fts(document_fts) VALUES ('rebuild');
CREATE VIRTUAL TABLE document_vocab USING fts5vocab(document_fts, 'row');
UPDATE search_state SET generation = generation + 1;
