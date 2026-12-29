-- The orchestrator owns the four phase outputs. Keep its durable handle
-- through lease expiry and drop it with the queue row on completion.
ALTER TABLE job_queue ADD COLUMN grading_id uuid;
