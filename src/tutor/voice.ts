import { dailyLimits } from "../usage.js";
import type { FastifyInstance } from "fastify";
import { Type as T, type Static } from "@sinclair/typebox";
import { authenticate } from "../auth.js";
import { fault } from "../errors.js";
import type { Options } from "./session.js";
import { reserve } from "./persistence.js";
import { findSession } from "./v2-store.js";
import { streamTurn } from "./v2-turn.js";
const uuid = T.String({ format: "uuid" });
const params = T.Object({ session_id: uuid });
const playback = T.Object({ session_id: uuid, message_id: uuid });
const body = T.Object(
	{
		client_message_id: uuid,
		audio_b64: T.String({ minLength: 4, maxLength: 2560000 }),
	},
	{ additionalProperties: false },
);
const error = { $ref: "ApiError#" };
const security = [{ bearerAuth: [] }];
const path = "/v1/tutor/sessions/:session_id";
const missing = () => fault(404, "NOT_FOUND", "Recording unavailable");

function wav(pcm: Buffer) {
	const h = Buffer.alloc(44);
	h.write("RIFF");
	h.writeUInt32LE(36 + pcm.length, 4);
	h.write("WAVEfmt ", 8);
	h.writeUInt32LE(16, 16);
	h.writeUInt16LE(1, 20);
	h.writeUInt16LE(1, 22);
	h.writeUInt32LE(24000, 24);
	h.writeUInt32LE(48000, 28);
	h.writeUInt16LE(2, 32);
	h.writeUInt16LE(16, 34);
	h.write("data", 36);
	h.writeUInt32LE(pcm.length, 40);
	return Buffer.concat([h, pcm]);
}
export function voiceRoutes(
	app: FastifyInstance,
	{ pool, llm, limits }: Omit<Options, "access">,
) {
	app.post<{ Params: Static<typeof params>; Body: Static<typeof body> }>(
		path + "/voice",
		{
			bodyLimit: 2561024,
			preValidation: async (req) => {
				if (
					typeof req.body?.audio_b64 === "string" &&
					req.body.audio_b64.length > 2560000
				)
					throw fault(413, "PAYLOAD_TOO_LARGE", "Recording too long");
			},
			schema: {
				operationId: "submitRecordedTurn",
				security,
				params,
				body,
				description:
					"Pro recorded turn. Send up to 60 seconds of base64 mono signed little-endian PCM16 at 16 kHz. Retry with the same client_message_id. Transcript and reply appear in message history.",
				response: {
					200: T.Object({ message_id: uuid }),
					401: error,
					403: error,
					404: error,
					409: error,
					413: error,
					429: error,
					502: error,
					503: error,
				},
			},
		},
		async (req) => {
			const account = await authenticate(req);
			const id = req.params.session_id;
			if (!(await findSession(pool, id, account))) throw missing();
			if (
				(await pool.query("SELECT plan FROM accounts WHERE id=$1", [account]))
					.rows[0]?.plan !== "pro"
			)
				throw fault(403, "UNAUTHORIZED", "Pro required");
			if (!llm) throw fault(503, "INTERNAL_ERROR", "Voice unavailable");
			const { client_message_id: key, audio_b64: audio } = req.body;
			const pcm = Buffer.from(audio, "base64");
			if (pcm.length > 1920000)
				throw fault(413, "PAYLOAD_TOO_LARGE", "Recording too long");
			if (!pcm.length || pcm.length % 2 || pcm.toString("base64") !== audio)
				throw fault(400, "BAD_REQUEST", "Invalid PCM");
			const turn = { type: "voice" as const, client_message_id: key, audio };
			const result = await reserve(
				pool,
				id,
				account,
				turn,
				limits?.pro ?? dailyLimits.pro,
				undefined,
				{ utterance: key },
			);
			if (result === "OK")
				await streamTurn(
					pool,
					llm,
					account,
					id,
					turn,
					key,
					req.id,
					AbortSignal.timeout(120000),
					() => {},
					req.trace,
				);
			else if (typeof result === "string" || !result.event)
				throw fault(
					result === "QUOTA" ? 429 : 409,
					"CONFLICT",
					"Turn unavailable",
				);
			const {
				rows: [reply],
			} = await pool.query(
				`SELECT response->'message' AS message FROM tutor_events WHERE conversation_id=$1 AND response->>'type'='message_end' AND response->'message'->>'in_reply_to'=$2`,
				[id, key],
			);
			if (reply?.message.status !== "complete")
				throw fault(502, "INTERNAL_ERROR", "Voice failed");
			return { message_id: reply.message.id };
		},
	);
	app.get<{ Params: Static<typeof playback> }>(
		path + "/messages/:message_id/audio",
		{
			schema: {
				security,
				operationId: "playTutorAudio",
				params: playback,
				description:
					"Owner-only WAV playback for a completed assistant message while retained.",
				response: {
					401: error,
					404: error,
					200: {
						description: "Mono PCM16 at 24 kHz",
						content: {
							"audio/wav": { schema: { type: "string", format: "binary" } },
						},
					},
				},
			},
		},
		async (req, res) => {
			const { session_id, message_id } = req.params;
			const { rows } = await pool.query(
				`SELECT response FROM tutor_events e JOIN tutor_conversations c ON c.id=e.conversation_id WHERE c.account_id=$1 AND c.id=$2 AND c.protocol=2 AND response->>'type'='audio_chunk' AND response->>'message_id'=$3
 AND EXISTS (SELECT 1 FROM tutor_events WHERE conversation_id=c.id AND response->>'type'='message_end' AND response->'message'->>'id'=$3 AND response->'message'->>'status'='complete')
 ORDER BY e.event_id`,
				[await authenticate(req), session_id, message_id],
			);
			if (
				!rows.at(-1)?.response.final ||
				rows.some(({ response }, i) => response.seq !== i)
			)
				throw missing();
			return res
				.header("Cache-Control", "private, no-store")
				.type("audio/wav")
				.send(
					wav(
						Buffer.concat(
							rows.map(({ response }) =>
								Buffer.from(response.audio_b64, "base64"),
							),
						),
					),
				);
		},
	);
}
