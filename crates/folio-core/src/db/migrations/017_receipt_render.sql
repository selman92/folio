-- Pending generated receipt PNG renders for receipts imported headlessly (e.g. via Telegram):
-- the desktop webview renders the archival SVG/PNG receipt and calls `finalizeReceiptRender`
-- to promote it to the current revision while keeping the original photo as predecessor.
CREATE TABLE pending_receipt_render (
  document_id TEXT PRIMARY KEY REFERENCES document(id) ON DELETE CASCADE,
  library_id  TEXT NOT NULL REFERENCES library(id),
  parsed_json TEXT NOT NULL CHECK (json_valid(parsed_json)),
  created_at  INTEGER NOT NULL
) STRICT;
