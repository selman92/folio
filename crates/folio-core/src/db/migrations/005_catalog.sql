-- Catalog (track D): idempotent mutations. A retried request with the same mutation_id
-- returns the stored response instead of applying again; group_id is the undo ID it
-- produced (possibly with no change rows when the request changed nothing).
CREATE TABLE mutation (
  library_id    TEXT NOT NULL REFERENCES library(id),
  mutation_id   TEXT NOT NULL,
  request_json  TEXT NOT NULL CHECK (json_valid(request_json)),
  response_json TEXT NOT NULL CHECK (json_valid(response_json)),
  group_id      TEXT NOT NULL,
  created_at    INTEGER NOT NULL,
  PRIMARY KEY (library_id, mutation_id)
) STRICT;
CREATE INDEX mutation_group ON mutation(group_id);
CREATE INDEX mutation_age ON mutation(created_at);
