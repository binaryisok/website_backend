-- Content-free product events per account. Rows hold a closed event name,
-- the job or tutor session they refer to and an optional job outcome.
-- They cascade with the account and expire with RETENTION_DAYS.
CREATE TABLE analytics_events (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
 name text NOT NULL CHECK (name IN ('tutor.turn','voice.turn','worksheet.requested','worksheet.finished','grading.requested','grading.finished')),
 subject_id uuid NOT NULL,
 outcome text CHECK (outcome IN ('succeeded','failed')),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX analytics_events_recent ON analytics_events(account_id,created_at DESC,id DESC);
CREATE INDEX analytics_events_age ON analytics_events(created_at);
