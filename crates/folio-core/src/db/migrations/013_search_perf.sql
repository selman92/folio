-- Search and browse performance (measured on 10,000 documents / 100,000 pages).

-- The page lane maps every matching revision to its document: one seek through this index
-- instead of revision -> document.
CREATE INDEX document_current_revision ON document(current_revision_id);

-- Sidebar counts per folder and category filter on the ID alone; the 001 indexes lead with
-- library_id, so every count scanned all documents (~40 ms per sidebar at 10k documents).
CREATE INDEX document_active_folder   ON document(folder_id)   WHERE trashed_at IS NULL;
CREATE INDEX document_active_category ON document(category_id) WHERE trashed_at IS NULL;
