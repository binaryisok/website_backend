-- Legacy event rows had no timestamp. Use their turn's last recorded activity
-- where available, keeping the migration timestamp for untraceable events.
UPDATE tutor_events e SET created_at=t.started_at
FROM tutor_turns t JOIN tutor_conversations c ON c.id=t.conversation_id
WHERE c.protocol=1 AND t.conversation_id=e.conversation_id
  AND t.client_message_id=e.response->>'client_message_id'
  AND e.response->>'type' IN ('audio','transcript');

CREATE INDEX tutor_artifact_age ON tutor_events(created_at)
 WHERE response->>'type' IN ('audio','audio_chunk','transcript');
CREATE INDEX job_artifact_age ON jobs(created_at);
CREATE TABLE retention_audit (
  completed_at timestamptz NOT NULL DEFAULT now(),
  retention_days integer NOT NULL CHECK (retention_days>0),
  counts jsonb NOT NULL
);
CREATE INDEX retention_recent ON retention_audit(completed_at);
