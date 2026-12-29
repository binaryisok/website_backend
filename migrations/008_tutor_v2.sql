ALTER TABLE tutor_conversations
 ADD COLUMN protocol smallint NOT NULL DEFAULT 1,
 ADD COLUMN voice_mode boolean NOT NULL DEFAULT false,
 ADD COLUMN created_at timestamptz NOT NULL DEFAULT now(),
 ADD COLUMN updated_at timestamptz NOT NULL DEFAULT now(),
 ADD COLUMN title text NOT NULL DEFAULT 'New chat',
 ADD COLUMN mode text NOT NULL DEFAULT 'chat';
ALTER TABLE tutor_events ADD COLUMN created_at timestamptz NOT NULL DEFAULT now();
ALTER TABLE tutor_turns ADD COLUMN user_message jsonb;
CREATE INDEX tutor_sessions_recent ON tutor_conversations(account_id,updated_at DESC,id DESC) WHERE protocol=2;
