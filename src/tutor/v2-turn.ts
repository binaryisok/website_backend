import { randomUUID } from "node:crypto";
import { ask } from "../clients/tutor.js";
import type { Service } from "../clients/services.js";
import type { Trace } from "../trace-context.js";
import type { Pool } from "pg";
import type { Turn } from "./protocol.js";
import { append, type Event } from "./v2-store.js";

export async function streamTurn(
	pool: Pool,
	llm: Service,
	account: string,
	id: string,
	turn: Turn,
	utterance: string | undefined,
	requestId: string,
	signal: AbortSignal,
	deliver: (frame: object) => void,
	trace?: Trace,
) {
	const key = turn.client_message_id;
	const message_id = randomUUID();
	const emit = async (event: Event) =>
		deliver(await append(pool, id, key, event));
	let text = "",
		seq = 0,
		transcript = "",
		started = false,
		complete = false;
	let pending: string | undefined;
	async function start() {
		if (started) return;
		started = true;
		await emit({ type: "message_start", message_id, in_reply_to: key });
	}
	async function audio(final: boolean) {
		if (pending)
			await emit({
				type: "audio_chunk",
				message_id,
				codec: "pcm16_24k",
				seq: seq++,
				audio_b64: pending,
				final,
			});
	}
	try {
		if (utterance)
			await emit({ type: "voice_state", enabled: true, state: "thinking" });
		for await (const answer of ask(
			llm,
			account,
			id,
			turn,
			signal,
			requestId,
			trace,
		)) {
			if (answer.type === "transcript") {
				if (
					!utterance ||
					started ||
					transcript.length + answer.data.length > 20000
				)
					throw Error();
				transcript += answer.data;
				continue;
			}
			if (utterance && !started) {
				if (!transcript.trim()) throw Error();
				await emit({
					type: "transcript",
					utterance_id: utterance,
					text: transcript,
					final: true,
				});
			}
			await start();
			if (answer.type === "delta") {
				if (text.length + answer.data.length > 20000) throw Error();
				text += answer.data;
				await emit({ type: "message_delta", message_id, delta: answer.data });
			} else if (answer.type === "audio") {
				const data = Buffer.from(answer.data, "base64");
				if (
					!data.length ||
					data.length % 2 ||
					data.toString("base64") !== answer.data
				)
					throw Error();
				if (!pending)
					await emit({ type: "voice_state", enabled: true, state: "speaking" });
				for (let i = 0; i < data.length; i += 65536) {
					await audio(false);
					pending = data.subarray(i, i + 65536).toString("base64");
				}
			} else {
				await audio(true);
				complete = true;
			}
		}
	} catch {
		console.warn(
			JSON.stringify({ request_id: requestId, event: "tutor.upstream_failed" }),
		);
	}
	await start();
	if (utterance || pending)
		await emit({ type: "voice_state", enabled: true, state: "listening" });
	await emit({
		type: "message_end",
		message: {
			id: message_id,
			session_id: id,
			role: "assistant",
			in_reply_to: key,
			created_at: new Date().toISOString(),
			status: complete ? "complete" : "failed",
			parts: [{ type: "text", text }],
		},
	});
}
