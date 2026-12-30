-- Admin job operations (ADM-2). An admin cancel ends a queued or running job
-- as failed with failure_reason 'cancelled', and the retry and cancel actions
-- write their own audit_log events. Both lists stay closed.
ALTER TABLE jobs DROP CONSTRAINT jobs_failure_reason_check,
 ADD CONSTRAINT jobs_failure_reason_check CHECK (failure_reason IN ('upstream_unavailable','upstream_failed','invalid_output','internal_error','lease_expired','cancelled'));
ALTER TABLE audit_log DROP CONSTRAINT audit_log_event_check,
 ADD CONSTRAINT audit_log_event_check CHECK (event IN ('account.export','account.deletion_requested','account.restored','account.purged','admin.read','admin.job_retried','admin.job_cancelled'));
