ALTER TABLE jobs ADD COLUMN created_at timestamptz NOT NULL DEFAULT now();
CREATE INDEX jobs_recent ON jobs(account_id,created_at);
CREATE INDEX jobs_active ON jobs(account_id,(request->>'kind')) WHERE status IN ('queued','running');

ALTER TABLE tutor_turns ADD COLUMN account_id uuid REFERENCES accounts(id);
UPDATE tutor_turns t SET account_id=c.account_id FROM tutor_conversations c WHERE c.id=t.conversation_id;
ALTER TABLE tutor_turns ALTER COLUMN account_id SET NOT NULL;
CREATE INDEX tutor_active ON tutor_turns(account_id,started_at) WHERE event_id IS NULL;
CREATE INDEX conversations_owner ON tutor_conversations(account_id);

-- Avoid walking the entire worksheet backlog when polling for other services.
ALTER TABLE job_queue ADD COLUMN kind text;
UPDATE job_queue q SET kind=j.request->>'kind' FROM jobs j WHERE j.id=q.job_id;
ALTER TABLE job_queue ALTER COLUMN kind SET NOT NULL;
CREATE INDEX queue_kind_available ON job_queue(kind,available_at,job_id);
