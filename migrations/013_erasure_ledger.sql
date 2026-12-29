-- Pseudonymous record of completed account purges (BAK-1). Restoring a dump
-- taken before a purge brings the account back. The migrate step
-- (src/migrate.ts) replays this ledger after every run and erases any account
-- whose hash is listed. account_hash is sha256(account_id || ERASURE_PEPPER);
-- the table holds no account IDs, emails or content.
CREATE TABLE erasure_ledger (
 account_hash bytea PRIMARY KEY CHECK (length(account_hash) = 32),
 erased_at timestamptz NOT NULL
);
