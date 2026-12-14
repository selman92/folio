-- Cached structured receipt parse for any document (e.g. supermarket e-Arşiv Fatura PDFs
-- or receipts parsed on demand with AI), leaving the original file and page text untouched.
CREATE TABLE document_receipt (
  document_id TEXT PRIMARY KEY REFERENCES document(id) ON DELETE CASCADE,
  library_id  TEXT NOT NULL REFERENCES library(id),
  parsed_json TEXT NOT NULL CHECK (json_valid(parsed_json)),
  updated_at  INTEGER NOT NULL
) STRICT;
