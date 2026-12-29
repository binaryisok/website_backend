ALTER TABLE jobs DROP CONSTRAINT jobs_account_id_fkey,
    ADD CONSTRAINT jobs_account_id_fkey FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE;
ALTER TABLE job_queue DROP CONSTRAINT job_queue_job_id_fkey,
    ADD CONSTRAINT job_queue_job_id_fkey FOREIGN KEY (job_id) REFERENCES jobs(id) ON DELETE CASCADE;
ALTER TABLE tutor_usage DROP CONSTRAINT tutor_usage_account_id_fkey,
    ADD CONSTRAINT tutor_usage_account_id_fkey FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE;
ALTER TABLE tutor_conversations DROP CONSTRAINT tutor_conversations_account_id_fkey,
    ADD CONSTRAINT tutor_conversations_account_id_fkey FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE;
ALTER TABLE tutor_turns DROP CONSTRAINT tutor_turns_account_id_fkey,
    ADD CONSTRAINT tutor_turns_account_id_fkey FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE;
ALTER TABLE tutor_turns DROP CONSTRAINT tutor_turns_conversation_id_fkey,
    ADD CONSTRAINT tutor_turns_conversation_id_fkey FOREIGN KEY (conversation_id) REFERENCES tutor_conversations(id) ON DELETE CASCADE;
ALTER TABLE tutor_events DROP CONSTRAINT tutor_events_conversation_id_fkey,
    ADD CONSTRAINT tutor_events_conversation_id_fkey FOREIGN KEY (conversation_id) REFERENCES tutor_conversations(id) ON DELETE CASCADE;

ALTER TABLE accounts ADD COLUMN deletion_requested_at timestamptz;
ALTER TABLE accounts ADD COLUMN pending_deletion boolean
    GENERATED ALWAYS AS (deletion_requested_at IS NOT NULL) STORED;
CREATE INDEX accounts_purge_due ON accounts(deletion_requested_at) WHERE pending_deletion;
CREATE TABLE deletion_audit (
    completed_at timestamptz NOT NULL DEFAULT now(),
    rows_removed bigint NOT NULL,
    objects_removed bigint NOT NULL
);
