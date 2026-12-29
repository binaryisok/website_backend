-- Account self-service: change the email address with verification. The new
-- address waits in accounts.pending_email until a token sent to it is
-- confirmed; a later request replaces it. src/workers/mail.ts sends the
-- email.change event to the pending address. The daily retention run clears
-- requests older than the 24-hour link lifetime.
ALTER TABLE accounts ADD COLUMN pending_email text,
 ADD COLUMN pending_email_requested_at timestamptz,
 ADD CONSTRAINT accounts_pending_email_check
  CHECK ((pending_email IS NULL) = (pending_email_requested_at IS NULL));
ALTER TABLE email_tokens DROP CONSTRAINT email_tokens_purpose_check,
 ADD CONSTRAINT email_tokens_purpose_check CHECK (purpose IN ('verification','password_reset','email_change'));
ALTER TABLE notification_outbox DROP CONSTRAINT notification_outbox_event_check,
 ADD CONSTRAINT notification_outbox_event_check CHECK (event IN ('account.registered','account.deletion_requested','account.restored','account.deleted','job.succeeded','job.failed','email.verification','email.password_reset','email.change'));
