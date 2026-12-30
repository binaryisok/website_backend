-- Stored account export snapshots. POST /v1/account/exports builds one
-- snapshot per (account, Idempotency-Key) and stores its exact bytes, so a
-- retried request returns the same export and a broken download resumes with
-- a byte Range against the same bytes. Rows expire after 24 hours; the
-- retention run deletes them and the account erasure removes them with the
-- account.
CREATE TABLE account_exports (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
 idempotency_key text NOT NULL,
 body bytea NOT NULL,
 sha256 bytea NOT NULL CHECK (octet_length(sha256) = 32),
 created_at timestamptz NOT NULL DEFAULT now(),
 expires_at timestamptz NOT NULL DEFAULT now() + interval '24 hours',
 UNIQUE (account_id, idempotency_key)
);
CREATE INDEX account_exports_expiry ON account_exports(expires_at);
