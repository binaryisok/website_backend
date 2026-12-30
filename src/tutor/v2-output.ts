import { Type as T, type TProperties } from "@sinclair/typebox";
const uuid = T.String({ format: "uuid" });
const text = T.String();
const count = T.Integer({ minimum: 0 });
const event_id = T.Integer({ minimum: 1 });
const message_id = uuid;
const oneOf = (...values: string[]) => T.String({ enum: values });
const frame = (name: string, properties: TProperties) =>
	T.Object(
		{ type: T.Literal(name), ...properties },
		{ additionalProperties: false },
	);
export const tutorMessage = T.Object({
	id: uuid,
	session_id: uuid,
	role: oneOf("user", "assistant"),
	client_message_id: T.Optional(uuid),
	in_reply_to: T.Optional(uuid),
	parts: T.Array(
		T.Object({
			type: oneOf("text", "audio"),
			text: T.Optional(text),
			transcript: T.Optional(text),
		}),
	),
	event_id,
	created_at: T.String({ format: "date-time" }),
	status: T.Optional(oneOf("complete", "failed")),
});
export const output = T.Union([
	frame("auth_ok", {
		connection_id: uuid,
		session_id: uuid,
		user_id: uuid,
		last_event_id: count,
		resumed: T.Boolean(),
		heartbeat_interval_ms: T.Literal(20000),
		voice_mode: T.Boolean(),
	}),
	frame("ack", {
		client_message_id: uuid,
		status: oneOf("accepted", "duplicate"),
	}),
	frame("resume_complete", { replayed: count, last_event_id: count }),
	frame("ping", { nonce: text }),
	frame("pong", { nonce: text }),
	frame("error", {
		fatal: T.Boolean(),
		in_reply_to: T.Optional(uuid),
		ws_code: T.Optional(
			oneOf(
				"auth_required",
				"auth_timeout",
				"unsupported_version",
				"malformed_frame",
				"resume_unavailable",
				"heartbeat_timeout",
				"session_busy",
				"replaced",
			),
		),
		error: T.Object({
			code: oneOf(
				"bad_request",
				"unauthenticated",
				"token_expired",
				"plan_required",
				"not_found",
				"conflict",
				"invalid_state",
				"idempotency_key_reused",
				"validation_failed",
				"quota_exceeded",
				"rate_limited",
				"internal_error",
				"upstream_unavailable",
			),
			message: text,
			request_id: uuid,
			details: T.Object({}),
		}),
	}),
	frame("voice_state", {
		event_id,
		enabled: T.Boolean(),
		state: oneOf("idle", "listening", "thinking", "speaking"),
	}),
	frame("transcript", {
		event_id,
		utterance_id: uuid,
		text,
		final: T.Literal(true),
	}),
	frame("message_start", { event_id, message_id, in_reply_to: uuid }),
	frame("message_delta", { event_id, message_id, delta: text }),
	frame("message_end", { event_id, message: tutorMessage }),
	frame("audio_chunk", {
		event_id,
		message_id,
		seq: count,
		final: T.Boolean(),
		codec: T.Literal("pcm16_24k"),
		audio_b64: T.String({ maxLength: 87384 }),
	}),
]);
