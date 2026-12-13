-- Telegram bot intake (`telegram/`): the paired bot connection, processing options, and a
-- per-item ledger that is also each imported document's provenance.

-- At most one connected or pairing bot per library; no row means off. The bot token is never
-- stored here: it lives in the OS credential store under `credential_key`. A restore and
-- Disconnect delete this row.
CREATE TABLE telegram_account (
  library_id       TEXT PRIMARY KEY REFERENCES library(id),
  state            TEXT NOT NULL CHECK (state IN ('pairing', 'connected', 'needsReconnect')),
  bot_id           INTEGER NOT NULL,
  bot_username     TEXT NOT NULL,
  credential_key   TEXT NOT NULL,
  pair_code        TEXT,
  allowed_chat_id  INTEGER,
  allowed_user_id  INTEGER,
  allowed_username TEXT,
  next_update_id   INTEGER NOT NULL DEFAULT 0,
  connected_at     INTEGER NOT NULL,
  last_check_at    INTEGER,
  last_error       TEXT,
  failures         INTEGER NOT NULL DEFAULT 0,
  retry_at         INTEGER
) STRICT;

-- How incoming Telegram files are processed; kept across Disconnect and Restore.
CREATE TABLE telegram_options (
  library_id            TEXT PRIMARY KEY REFERENCES library(id),
  receipt_mode          TEXT NOT NULL DEFAULT 'auto' CHECK (receipt_mode IN ('auto', 'always', 'command')),
  reply_confirmations   INTEGER NOT NULL DEFAULT 1 CHECK (reply_confirmations IN (0, 1)),
  translate_receipts_to TEXT NOT NULL DEFAULT ''
) STRICT;

-- One row per Telegram item handled for good (imported, receipt, duplicate, failed, or ignored),
-- so restarts and replayed updates never import anything twice. No foreign key on `document_id`:
-- it may be purged.
CREATE TABLE telegram_item (
  library_id     TEXT NOT NULL REFERENCES library(id),
  update_id      INTEGER NOT NULL,
  file_unique_id TEXT NOT NULL,
  outcome        TEXT NOT NULL CHECK (outcome IN ('imported', 'receipt', 'duplicate', 'failed', 'ignored')),
  document_id    TEXT,
  filename       TEXT,
  sender         TEXT,
  caption        TEXT,
  received_at    INTEGER,
  reason         TEXT,
  handled_at     INTEGER NOT NULL,
  PRIMARY KEY (library_id, update_id, file_unique_id)
) STRICT;
CREATE INDEX telegram_item_document ON telegram_item(document_id) WHERE document_id IS NOT NULL;
