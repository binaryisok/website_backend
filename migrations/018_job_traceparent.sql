-- W3C traceparent of the request that created the job. The worker sends it on
-- its internal calls (pdf_katex renders, llm_orchestration grading), so their
-- spans and logs join the creating trace. Correlation data only, never trusted.
ALTER TABLE job_queue ADD COLUMN traceparent text
  CONSTRAINT job_queue_traceparent_check CHECK (traceparent ~ '^00-[0-9a-f]{32}-[0-9a-f]{16}-0[01]$');
