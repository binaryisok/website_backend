-- Transactional outbox for notification hooks. Each row is written in the same
-- statement or transaction as the change it describes and is delivered at
-- least once by src/workers/notify.ts, then deleted. Rows hold only IDs.
-- account_id has no foreign key so account.deleted can outlive the account;
-- the account purge removes the account's other rows first.
CREATE TABLE notification_outbox (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 event text NOT NULL CHECK (event IN ('account.registered','account.deletion_requested','account.restored','account.deleted','job.succeeded','job.failed')),
 account_id uuid NOT NULL,
 job_id uuid,
 job_kind text CHECK (job_kind IN ('worksheet','evaluation','pdf')),
 CHECK ((event LIKE 'job.%') = (job_id IS NOT NULL AND job_kind IS NOT NULL)),
 CHECK (event LIKE 'job.%' OR (job_id IS NULL AND job_kind IS NULL)),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 available_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 attempts integer NOT NULL DEFAULT 0,
 lease_id uuid,
 dead_at timestamptz
);
CREATE INDEX notification_outbox_due ON notification_outbox(available_at,id) WHERE dead_at IS NULL;
CREATE INDEX notification_outbox_account ON notification_outbox(account_id);
CREATE INDEX notification_outbox_age ON notification_outbox(created_at);
