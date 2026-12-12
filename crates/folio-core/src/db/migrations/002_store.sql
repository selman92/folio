-- Track A: storage, import and jobs.

-- Retry backoff: a queued job is not claimable before this time (UTC ms).
ALTER TABLE job ADD COLUMN not_before INTEGER NOT NULL DEFAULT 0;

-- The receipt a finished batch returns again when retried with the same idempotency key.
ALTER TABLE import_batch ADD COLUMN receipt_json TEXT CHECK (receipt_json IS NULL OR json_valid(receipt_json));

-- Resuming an interrupted batch skips paths it already recorded.
CREATE INDEX import_source_batch ON import_source(batch_id, original_path);

-- Stale work is cancelled however a document gets trashed or replaced, and resumes on
-- restore. A worker finishing a cancelled job is fenced off by jobs::finish.
CREATE TRIGGER job_cancel_on_trash AFTER UPDATE OF trashed_at ON document
WHEN NEW.trashed_at IS NOT NULL AND OLD.trashed_at IS NULL
BEGIN
  UPDATE job SET state = 'cancelled', lease_expires_at = NULL, updated_at = NEW.trashed_at
  WHERE state IN ('queued', 'running')
    AND revision_id IN (SELECT id FROM revision WHERE document_id = NEW.id);
END;

CREATE TRIGGER job_resume_on_restore AFTER UPDATE OF trashed_at ON document
WHEN NEW.trashed_at IS NULL AND OLD.trashed_at IS NOT NULL
BEGIN
  UPDATE job SET state = 'queued', attempt = 0, not_before = 0, error_class = NULL, error_message = NULL
  WHERE state = 'cancelled' AND revision_id = NEW.current_revision_id;
END;

CREATE TRIGGER job_cancel_on_replace AFTER UPDATE OF current_revision_id ON document
WHEN NEW.current_revision_id <> OLD.current_revision_id
BEGIN
  UPDATE job SET state = 'cancelled', lease_expires_at = NULL
  WHERE state IN ('queued', 'running') AND revision_id = OLD.current_revision_id;
END;
