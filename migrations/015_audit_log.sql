-- Durable, append-only copy of the audit lines in contracts/audit/event.json
-- (ADM-1). src/audit.ts inserts one row per line; GET /v1/admin/audit reads
-- them. Rows hold UUIDs, route templates and content-free details only.
-- Actor and target have no foreign key: rows outlive the account and are
-- neither exported nor purged. Updates, deletes and truncation are refused.
CREATE TABLE audit_log (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 occurred_at timestamptz NOT NULL,
 event text NOT NULL CHECK (event IN ('account.export','account.deletion_requested','account.restored','account.purged','admin.read')),
 outcome text NOT NULL CHECK (outcome IN ('succeeded','unchanged','failed','rejected','denied','unauthenticated')),
 request_id uuid NOT NULL,
 actor_type text NOT NULL CHECK (actor_type IN ('account','system')),
 actor_id uuid,
 target_account_id uuid,
 method text,
 route text,
 details jsonb NOT NULL CHECK (jsonb_typeof(details) = 'object'),
 CHECK (actor_type = 'account' OR actor_id IS NULL)
);
CREATE INDEX audit_log_recent ON audit_log(occurred_at DESC,id DESC);
CREATE INDEX audit_log_actor ON audit_log(actor_id,occurred_at DESC,id DESC) WHERE actor_id IS NOT NULL;
CREATE INDEX audit_log_target ON audit_log(target_account_id,occurred_at DESC,id DESC) WHERE target_account_id IS NOT NULL;
CREATE INDEX audit_log_request ON audit_log(request_id);

CREATE FUNCTION audit_log_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 RAISE EXCEPTION 'audit_log is append-only' USING ERRCODE = 'insufficient_privilege';
END $$;
CREATE TRIGGER audit_log_no_change BEFORE UPDATE OR DELETE ON audit_log
 FOR EACH ROW EXECUTE FUNCTION audit_log_append_only();
CREATE TRIGGER audit_log_no_truncate BEFORE TRUNCATE ON audit_log
 FOR EACH STATEMENT EXECUTE FUNCTION audit_log_append_only();
