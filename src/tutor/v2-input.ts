import { Type as T, type Static, type TProperties } from "@sinclair/typebox";
import { Ajv } from "ajv";
const obj = <P extends TProperties>(fields: P) =>
	T.Object(fields, { additionalProperties: false });
const uuid = T.String({
	pattern: "^[a-fA-F0-9]{8}(-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}$",
});
const client_message_id = uuid;
const nonce = T.String({ maxLength: 128 });
export const input = T.Union([
	obj({
		type: T.Literal("auth"),
		token: T.String({ minLength: 1, maxLength: 4096 }),
		protocol_version: T.Literal(2),
		session_id: T.Optional(uuid),
		last_event_id: T.Optional(T.Integer({ minimum: 0, maximum: 2147483647 })),
		client: obj({
			platform: T.Union(["web", "android", "ios"].map((x) => T.Literal(x))),
			app_version: T.String({ maxLength: 32 }),
		}),
	}),
	obj({ type: T.Literal("ping"), nonce }),
	obj({ type: T.Literal("pong"), nonce }),
	obj({
		type: T.Literal("text"),
		client_message_id,
		text: T.String({ pattern: "\\S", maxLength: 6000 }),
	}),
	obj({
		type: T.Literal("voice_mode"),
		client_message_id,
		enabled: T.Boolean(),
		voice: T.Optional(T.String({ maxLength: 32 })),
		barge_in: T.Optional(T.Boolean()),
	}),
	obj({
		type: T.Literal("audio_utterance"),
		client_message_id,
		utterance_id: uuid,
		seq: T.Integer({ minimum: 0, maximum: 2047 }),
		final: T.Boolean(),
		codec: T.Literal("pcm16_16k"),
		audio_b64: T.String({ minLength: 4, maxLength: 87384 }),
	}),
]);
export type Input = Static<typeof input>;
export const validate = new Ajv().compile<Input>(input);

export class AudioBuffer {
	private parts: Buffer[] = [];
	private size = 0;
	private key = "";
	push(frame: Extract<Input, { type: "audio_utterance" }>) {
		const key = frame.client_message_id + ":" + frame.utterance_id;
		const part = Buffer.from(frame.audio_b64, "base64");
		if (
			part.length % 2 ||
			part.length > 65536 ||
			part.toString("base64") !== frame.audio_b64
		)
			throw Error();
		if (!this.parts.length) this.key = key;
		if (key !== this.key || frame.seq > this.parts.length) throw Error();
		if (frame.seq < this.parts.length) {
			if (!part.equals(this.parts[frame.seq]) || frame.final) throw Error();
			return;
		}
		this.size += part.length;
		if (this.size > 1920000) throw Error();
		this.parts.push(part);
		if (frame.final) return Buffer.concat(this.parts).toString("base64");
	}
}
