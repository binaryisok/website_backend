ALTER TABLE jobs ADD COLUMN result jsonb;
CREATE TABLE tutor_conversations (
 id uuid PRIMARY KEY,
 account_id uuid NOT NULL REFERENCES accounts(id),
 last_event_id integer NOT NULL DEFAULT 0
);
CREATE TABLE tutor_usage (
 account_id uuid NOT NULL REFERENCES accounts(id),
 day date NOT NULL,
 turns integer NOT NULL,
 PRIMARY KEY(account_id,day)
);
CREATE TABLE tutor_turns (
 conversation_id uuid NOT NULL REFERENCES tutor_conversations(id),
 client_message_id text NOT NULL,
 fingerprint text NOT NULL,
 started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 event_id integer,
 response jsonb,
 PRIMARY KEY(conversation_id,client_message_id),
 UNIQUE(conversation_id,event_id)
);
CREATE UNIQUE INDEX tutor_busy ON tutor_turns(conversation_id) WHERE event_id IS NULL;
CREATE TABLE tutor_events (
 conversation_id uuid NOT NULL REFERENCES tutor_conversations(id),
 event_id integer NOT NULL,
 response jsonb NOT NULL,
 PRIMARY KEY(conversation_id,event_id)
);
