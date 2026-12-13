-- Gmail intake (`mail/`): the connected mailbox, the user's filters, and a per-attachment
-- ledger that is also each imported document's provenance.

-- At most one connected mailbox per library; no row means off. The refresh token is never
-- stored here: it lives in the OS credential store under `credential_key`. A restore and
-- Disconnect delete this row. `history_id` is the Gmail sync cursor; `backfill_after`
-- (seconds since the epoch) asks the next check to also list mail received since then.
CREATE TABLE mail_account (
  library_id     TEXT PRIMARY KEY REFERENCES library(id),
  state          TEXT NOT NULL CHECK (state IN ('connected', 'needsReconnect')),
  client_id      TEXT NOT NULL,
  address        TEXT NOT NULL,
  credential_key TEXT NOT NULL,
  history_id     TEXT NOT NULL,
  backfill_after INTEGER,
  connected_at   INTEGER NOT NULL,
  last_check_at  INTEGER,
  last_error     TEXT,
  failures       INTEGER NOT NULL DEFAULT 0,
  retry_at       INTEGER
) STRICT;

-- Which attachments to take; kept across Disconnect. None of it turns sync on or redirects it.
CREATE TABLE mail_options (
  library_id     TEXT PRIMARY KEY REFERENCES library(id),
  include_images INTEGER NOT NULL DEFAULT 0,
  senders        TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(senders)),
  label          TEXT NOT NULL DEFAULT ''
) STRICT;

-- One row per attachment handled for good (imported, a duplicate, or failed) and one per
-- message whose parts were all looked at (`part_id` ''), so neither a restart nor a replayed
-- history imports anything twice. No foreign key on `document_id`: it may be purged.
CREATE TABLE mail_item (
  library_id  TEXT NOT NULL REFERENCES library(id),
  message_id  TEXT NOT NULL,
  part_id     TEXT NOT NULL,
  outcome     TEXT NOT NULL CHECK (outcome IN ('message', 'imported', 'duplicate', 'failed')),
  document_id TEXT,
  filename    TEXT,
  sender      TEXT,
  subject     TEXT,
  received_at INTEGER,
  reason      TEXT,
  handled_at  INTEGER NOT NULL,
  PRIMARY KEY (library_id, message_id, part_id)
) STRICT;
CREATE INDEX mail_item_document ON mail_item(document_id) WHERE document_id IS NOT NULL;
