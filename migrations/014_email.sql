-- NOT-1: verification and password reset email. The outbox gains two
-- email events. src/workers/mail.ts sends them through the configured email
-- provider and never forwards them to the NOTIFY_URL receiver. Tokens are
-- created at send time; only their SHA-256 is stored. A token is single use
-- (consumed by DELETE ... RETURNING) and expires. email is the address the
-- token was sent to, so a verification proves that address and no later one.
ALTER TABLE accounts ADD COLUMN email_verified_at timestamptz;
CREATE TABLE email_tokens (
 token_hash bytea PRIMARY KEY CHECK (length(token_hash) = 32),
 account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
 purpose text NOT NULL CHECK (purpose IN ('verification','password_reset')),
 email text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(),
 expires_at timestamptz NOT NULL
);
CREATE INDEX email_tokens_account ON email_tokens(account_id);
CREATE INDEX email_tokens_expiry ON email_tokens(expires_at);
ALTER TABLE notification_outbox DROP CONSTRAINT notification_outbox_event_check,
 ADD CONSTRAINT notification_outbox_event_check CHECK (event IN ('account.registered','account.deletion_requested','account.restored','account.deleted','job.succeeded','job.failed','email.verification','email.password_reset'));
