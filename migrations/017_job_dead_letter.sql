-- Job dead-letter path. job_queue.failures counts failed attempts of a queued
-- job: a retryable failure reported by the worker, or a lease that expired
-- before the worker finished. src/queue.ts retries until JOB_MAX_ATTEMPTS
-- attempts have failed, then removes the queue row and marks the job failed
-- with a closed failure_reason. jobs.failures keeps the final count once the
-- job has left the queue. Grading checkpoints that release a lease to keep
-- polling do not count.
ALTER TABLE job_queue ADD COLUMN failures integer NOT NULL DEFAULT 0
 CONSTRAINT job_queue_failures_check CHECK (failures >= 0);
ALTER TABLE jobs ADD COLUMN failures integer NOT NULL DEFAULT 0
  CONSTRAINT jobs_failures_check CHECK (failures >= 0),
 ADD COLUMN failure_reason text
  CONSTRAINT jobs_failure_reason_check CHECK (failure_reason IN ('upstream_unavailable','upstream_failed','invalid_output','internal_error','lease_expired')),
 ADD CONSTRAINT jobs_failure_reason_status CHECK (failure_reason IS NULL OR status = 'failed');
