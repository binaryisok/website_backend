CREATE TABLE jobs (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    account_id uuid NOT NULL REFERENCES accounts(id),
    idempotency_key text NOT NULL,
    request jsonb NOT NULL,
    status text NOT NULL DEFAULT 'queued'
        CHECK (status IN ('queued', 'running', 'succeeded', 'failed')),
    UNIQUE (account_id, idempotency_key)
);

-- A row is eligible when its initial delay or current lease has elapsed.
CREATE TABLE job_queue (
    job_id uuid PRIMARY KEY REFERENCES jobs(id),
    available_at timestamptz NOT NULL DEFAULT now(),
    lease_id uuid
);

CREATE INDEX job_queue_available ON job_queue (available_at, job_id);
