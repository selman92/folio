-- Search (track C): Turkish-aware full-text indexes, kept metadata source text, vocabularies
-- for capped prefix expansion and identifier lookup, and the index generation that search
-- cursors are tied to.
--
-- unicode61 with remove_diacritics already folds case, accents and İ. Dotless ı is the one
-- Turkish letter it keeps apart from i, so indexed text maps ı to i before tokenizing.
-- search::fold applies the same folding (and more) to queries and highlights.

CREATE TABLE search_state (
  id         INTEGER PRIMARY KEY CHECK (id = 1),
  generation INTEGER NOT NULL          -- bumped by every change that can move search results
) STRICT;
INSERT INTO search_state (id, generation) VALUES (1, 0);

-- Page index ---------------------------------------------------------------------------

DROP TRIGGER page_fts_insert;
DROP TRIGGER page_fts_delete;
DROP TRIGGER page_fts_update;
DROP TABLE page_fts;

-- page.text stays the source; this view is what gets tokenized, so 'rebuild' works.
CREATE VIEW page_search AS SELECT id, replace(text, 'ı', 'i') AS text FROM page;

CREATE VIRTUAL TABLE page_fts USING fts5(
  text,
  content = 'page_search',
  content_rowid = 'id',
  tokenize = 'unicode61 remove_diacritics 2'
);
INSERT INTO page_fts(page_fts) VALUES ('rebuild');

-- Narrow page -> revision map. Matching pages are mapped to documents through this instead of
-- the wide page rows (which carry the text): 12 ms instead of 140 ms for a word on 90,000 pages.
CREATE TABLE page_ref (
  id          INTEGER PRIMARY KEY,   -- page.id = page_fts rowid
  revision_id TEXT NOT NULL,
  ordinal     INTEGER NOT NULL
) STRICT;
INSERT INTO page_ref (id, revision_id, ordinal) SELECT id, revision_id, ordinal FROM page;

CREATE TRIGGER page_fts_insert AFTER INSERT ON page BEGIN
  INSERT INTO page_fts(rowid, text) VALUES (NEW.id, replace(NEW.text, 'ı', 'i'));
  INSERT INTO page_ref (id, revision_id, ordinal) VALUES (NEW.id, NEW.revision_id, NEW.ordinal);
  UPDATE search_state SET generation = generation + 1;
END;
CREATE TRIGGER page_fts_delete AFTER DELETE ON page BEGIN
  INSERT INTO page_fts(page_fts, rowid, text) VALUES ('delete', OLD.id, replace(OLD.text, 'ı', 'i'));
  DELETE FROM page_ref WHERE id = OLD.id;
  UPDATE search_state SET generation = generation + 1;
END;
CREATE TRIGGER page_ref_update AFTER UPDATE OF revision_id, ordinal ON page BEGIN
  UPDATE page_ref SET revision_id = NEW.revision_id, ordinal = NEW.ordinal WHERE id = NEW.id;
  UPDATE search_state SET generation = generation + 1;
END;
CREATE TRIGGER page_fts_update AFTER UPDATE OF text ON page BEGIN
  INSERT INTO page_fts(page_fts, rowid, text) VALUES ('delete', OLD.id, replace(OLD.text, 'ı', 'i'));
  INSERT INTO page_fts(rowid, text) VALUES (NEW.id, replace(NEW.text, 'ı', 'i'));
  UPDATE search_state SET generation = generation + 1;
END;

-- Metadata index -----------------------------------------------------------------------

-- One row per document (trashed included, so the Trash scope stays searchable), written by
-- search::index_metadata in the same transaction as the catalog fields it is derived from.
-- Keyed by document_id so an update is an index seek, not a scan.
-- No library predates this migration; search::rebuild repopulates one if needed.
DROP TABLE document_fts;

CREATE TABLE document_search (
  id                INTEGER PRIMARY KEY,
  document_id       TEXT NOT NULL UNIQUE REFERENCES document(id) ON DELETE CASCADE,
  title             TEXT NOT NULL,
  original_filename TEXT NOT NULL,
  labels            TEXT NOT NULL      -- folder, category, tags, people and aliases
) STRICT;

CREATE VIRTUAL TABLE document_fts USING fts5(
  document_id UNINDEXED,
  title,
  original_filename,
  labels,
  content = 'document_search',
  content_rowid = 'id',
  tokenize = 'unicode61 remove_diacritics 2'
);

CREATE TRIGGER document_fts_insert AFTER INSERT ON document_search BEGIN
  INSERT INTO document_fts(rowid, document_id, title, original_filename, labels)
  VALUES (NEW.id, NEW.document_id, NEW.title, NEW.original_filename, NEW.labels);
  UPDATE search_state SET generation = generation + 1;
END;
CREATE TRIGGER document_fts_delete AFTER DELETE ON document_search BEGIN
  INSERT INTO document_fts(document_fts, rowid, document_id, title, original_filename, labels)
  VALUES ('delete', OLD.id, OLD.document_id, OLD.title, OLD.original_filename, OLD.labels);
  UPDATE search_state SET generation = generation + 1;
END;
CREATE TRIGGER document_fts_update AFTER UPDATE ON document_search BEGIN
  INSERT INTO document_fts(document_fts, rowid, document_id, title, original_filename, labels)
  VALUES ('delete', OLD.id, OLD.document_id, OLD.title, OLD.original_filename, OLD.labels);
  INSERT INTO document_fts(rowid, document_id, title, original_filename, labels)
  VALUES (NEW.id, NEW.document_id, NEW.title, NEW.original_filename, NEW.labels);
  UPDATE search_state SET generation = generation + 1;
END;

-- Scope, star, review state, folder, date and trash all live on document.
CREATE TRIGGER search_generation_document AFTER UPDATE ON document BEGIN
  UPDATE search_state SET generation = generation + 1;
END;

-- Term lists, for capped prefix expansion.
CREATE VIRTUAL TABLE page_vocab USING fts5vocab(page_fts, 'row');
CREATE VIRTUAL TABLE document_vocab USING fts5vocab(document_fts, 'row');
