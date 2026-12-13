-- Mail over IMAP with an app password (`mail/imap.rs`), next to the Gmail API. The password
-- lives in the OS credential store under `credential_key`, like the refresh token; never here.
-- `server` is the IMAP host (port 993); `folder`, `uid_validity` and `uid_next` are the IMAP
-- sync cursor: the folder it belongs to, its UIDVALIDITY, and the first UID not yet seen.
-- IMAP rows leave `client_id` and `history_id` empty.
ALTER TABLE mail_account ADD COLUMN method TEXT NOT NULL DEFAULT 'google' CHECK (method IN ('google', 'password'));
ALTER TABLE mail_account ADD COLUMN server TEXT;
ALTER TABLE mail_account ADD COLUMN folder TEXT;
ALTER TABLE mail_account ADD COLUMN uid_validity INTEGER;
ALTER TABLE mail_account ADD COLUMN uid_next INTEGER;
