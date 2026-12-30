import { purgeArtifacts } from "../src/workers/retention.js";
import assert from "node:assert/strict";
import { randomUUID, randomBytes } from "node:crypto";
import { on, once } from "node:events";
import { readFileSync } from "node:fs";
import test from "node:test";
import { Ajv2020 } from "ajv/dist/2020.js";
import { fullFormats } from "ajv-formats/dist/formats.js";
import { parse } from "yaml";
import { Pool } from "pg";
import { WebSocketServer, WebSocket } from "ws";
import { buildApp } from "../src/app.js";
import { migrate } from "../src/db.js";
import { AudioBuffer } from "../src/tutor/v2-input.js";

const chunk = {
	type: "audio_utterance",
	client_message_id: randomUUID(),
	utterance_id: randomUUID(),
	seq: 0,
	final: false,
	codec: "pcm16_16k",
	audio_b64: "AQI=",
} as const;
test("PCM assembly rejects missing, malformed, oversized and conflicting chunks", () => {
	for (const patch of [
		{ seq: 1 },
		{ audio_b64: "!xx=" },
		{ audio_b64: "AQ==" },
		{ audio_b64: Buffer.alloc(65538).toString("base64") },
	]) {
		assert.throws(() => new AudioBuffer().push({ ...chunk, ...patch }));
	}
	const audio = new AudioBuffer();
	audio.push(chunk);
	assert.throws(() => audio.push({ ...chunk, audio_b64: "AwQ=" }));
	assert.equal(
		audio.push({ ...chunk, seq: 1, final: true, audio_b64: "AwQ=" }),
		"AQIDBA==",
	);
});

test("v2 frontend voice and text over signed orchestration, transcript history and replay", {
	timeout: 20000,
}, async (t) => {
	const schemas = new Ajv2020({ strict: false, formats: fullFormats });
	schemas.addSchema(
		parse(readFileSync("contracts/openapi.contract.yaml", "utf8")),
		"draft",
	);
	const check = schemas.getSchema(
		"draft#/components/schemas/TutorServerFrame",
	)!;
	schemas.addSchema(JSON.parse(readFileSync("openapi.json", "utf8")), "v1");
	const released = schemas.getSchema(
		"v1#/components/schemas/TutorServerFrame",
	)!;
	const client = schemas.getSchema("v1#/components/schemas/TutorClientFrame")!;
	const pool = new Pool({ connectionString: process.env.DATABASE_URL });
	await migrate(pool);
	const service = new WebSocketServer({
		host: "127.0.0.1",
		port: 0,
		path: "/internal/v2/tutor",
	});
	await once(service, "listening");
	const address = service.address();
	assert(address && typeof address !== "string");
	const secret = () => randomBytes(32).toString("hex");
	const app = buildApp({
		pool,
		secret: secret(),
		llm: { url: "http://127.0.0.1:" + address.port, secret: secret() },
	});
	const base = await app.listen({ host: "127.0.0.1", port: 0 });
	t.after(async () => {
		await app.close();
		service.close();
		await pool.end();
	});
	async function register() {
		const payload = {
			email: randomUUID() + "@example.org",
			password: randomUUID(),
		};
		await app.inject({
			url: "/v1/auth/register",
			method: "POST",
			payload: { ...payload, age_attested: true, client_surface: "android" },
		});
		return (
			await app.inject({ url: "/v1/auth/login", method: "POST", payload })
		).json().access_token;
	}
	const token = await register(),
		other = await register();
	const headers = { authorization: "Bearer " + token };
	const owner = (await app.inject({ url: "/v1/auth/me", headers })).json().id;
	let calls = 0;
	let finish!: () => void;
	const rid = randomUUID();
	const traceId = randomBytes(16).toString("hex");
	const traceparent = `00-${traceId}-${randomBytes(8).toString("hex")}-01`;
	service.on("connection", (ws, req) => {
		assert.equal(req.headers["x-user-id"], owner);
		assert(req.headers["x-signature"]);
		assert.equal(req.headers["x-request-id"], rid);
		assert.equal(req.headers.traceparent?.slice(3, 35), traceId);
		ws.on("message", (raw) => {
			const f = JSON.parse(raw.toString());
			if (f.type === "auth")
				return ws.send(JSON.stringify({ type: "ready", version: 2 }));
			calls++;
			let event_id = 0;
			function emit(type: string, data = "") {
				ws.send(
					JSON.stringify({
						type,
						data,
						client_message_id: f.client_message_id,
						event_id: ++event_id,
					}),
				);
			}
			if (f.type === "voice") {
				assert.equal(f.audio, "AQIDBA==");
				emit("transcript", "What is ");
				emit("transcript", "force?");
				emit("audio", "AQIDBA==");
			}
			emit("delta", "Mass times acceleration");
			if (f.text === "hold") {
				finish = () => emit("done");
				return;
			}
			emit("done");
		});
	});
	const url = new URL("/v1/tutor/ws", base);
	const auth = {
		type: "auth",
		token,
		protocol_version: 2,
		client: { platform: "android", app_version: "1" },
	};
	async function connect() {
		const ws = new WebSocket(url, "jee-tutor.v2", {
			headers: { "x-request-id": rid, traceparent },
		});
		const incoming = on(ws, "message");
		await once(ws, "open");
		function send(frame: object) {
			assert(client(frame), schemas.errorsText(client.errors));
			ws.send(JSON.stringify(frame));
		}
		async function next(type: string) {
			const frame = JSON.parse((await incoming.next()).value[0].toString());
			assert.equal(frame.type, type, JSON.stringify(frame));
			assert(released(frame), schemas.errorsText(released.errors));
			assert(check(frame), schemas.errorsText(check.errors));
			return frame as Record<string, any>;
		}
		return { ws, send, next };
	}
	const first = await connect();
	first.send(auth);
	const { session_id } = await first.next("auth_ok");
	const mode = {
		type: "voice_mode",
		client_message_id: randomUUID(),
		enabled: true,
	};
	first.send(mode);
	assert.equal((await first.next("error")).error.code, "plan_required");
	await pool.query("UPDATE accounts SET plan='pro' WHERE id=$1", [owner]);
	first.send(mode);
	await first.next("ack");
	const state = await first.next("voice_state");
	first.send(chunk);
	first.send(chunk);
	const last = { ...chunk, seq: 1, final: true, audio_b64: "AwQ=" };
	first.send(last);
	assert.equal((await first.next("ack")).status, "accepted");
	await first.next("voice_state");
	const transcript = await first.next("transcript");
	assert.equal(transcript.text, "What is force?");
	await first.next("message_start");
	await first.next("voice_state");
	await first.next("message_delta");
	assert.equal((await first.next("audio_chunk")).audio_b64, "AQIDBA==");
	await first.next("voice_state");
	const end = await first.next("message_end");
	first.ws.close();
	const foreign = await connect();
	foreign.send({ ...auth, token: other, session_id });
	assert.equal((await foreign.next("error")).error.code, "not_found");
	const second = await connect();
	second.send({ ...auth, session_id, last_event_id: state.event_id });
	assert.equal((await second.next("auth_ok")).resumed, true);
	await second.next("voice_state");
	assert.deepEqual(await second.next("transcript"), transcript);
	for (const type of [
		"message_start",
		"voice_state",
		"message_delta",
		"voice_state",
	])
		await second.next(type);
	assert.deepEqual(await second.next("message_end"), end);
	assert.equal((await second.next("resume_complete")).replayed, 7);
	second.send(chunk);
	second.send(last);
	assert.equal((await second.next("ack")).status, "duplicate");
	const text = {
		type: "text",
		client_message_id: randomUUID(),
		text: "Explain",
	};
	second.send(text);
	for (const type of ["ack", "message_start", "message_delta", "message_end"])
		await second.next(type);
	second.send({ ...text, text: "changed" });
	assert.equal(
		(await second.next("error")).error.code,
		"idempotency_key_reused",
	);
	assert.equal(calls, 2);
	const history = "/v1/tutor/sessions/" + session_id + "/messages";
	const result = await app.inject({ url: history, headers });
	assert.equal(result.statusCode, 200);
	const page = result.json();
	assert(
		schemas.getSchema("draft#/components/schemas/TutorMessagePage")!(page),
	);
	assert.equal(page.items.length, 4);
	assert.equal(page.items[0].parts[0].transcript, transcript.text);
	assert.equal(page.items[2].parts[0].text, text.text);
	assert.equal(
		(
			await app.inject({
				url: history + "?after_event_id=" + end.event_id,
				headers,
			})
		).json().items.length,
		2,
	);
	second.send({ ...text, text: "hold", client_message_id: randomUUID() });
	await second.next("ack");
	await second.next("message_start");
	const delta = await second.next("message_delta");
	second.ws.terminate();
	const third = await connect();
	third.send({ ...auth, session_id, last_event_id: delta.event_id });
	await third.next("auth_ok");
	assert.equal((await third.next("resume_complete")).replayed, 0);
	finish();
	assert.equal((await third.next("message_end")).message.status, "complete");
	assert.equal(calls, 3);
	third.ws.close();
	const upload = {
		method: "POST" as const,
		url: "/v1/tutor/sessions/" + session_id + "/voice",
		headers: { ...headers, "x-request-id": rid, traceparent },
		payload: { client_message_id: randomUUID(), audio_b64: "AQIDBA==" },
	};
	assert.equal(
		(
			await app.inject({
				...upload,
				payload: { ...upload.payload, audio_b64: "A".repeat(2562000) },
			})
		).statusCode,
		413,
	);
	const contract = JSON.parse(readFileSync("openapi.json", "utf8")).paths;
	const basePath = "/v1/tutor/sessions/{session_id}";
	const recording = contract[basePath + "/voice"].post;
	assert.equal(recording.operationId, "submitRecordedTurn");
	const checkBody = schemas.compile(
		recording.requestBody.content["application/json"].schema,
	);
	assert(checkBody(upload.payload));
	const over = {
		...upload.payload,
		audio_b64: Buffer.alloc(1920002).toString("base64"),
	};
	assert(!checkBody(over));
	const rejection = await app.inject({ ...upload, payload: over });
	assert.equal(rejection.statusCode, 413);
	assert.equal(rejection.json().code, "PAYLOAD_TOO_LARGE");
	const recorded = await app.inject(upload);
	assert(
		schemas.validate(
			recording.responses[200].content["application/json"].schema,
			recorded.json(),
		),
	);
	assert.equal(recorded.statusCode, 200);
	assert.deepEqual((await app.inject(upload)).json(), recorded.json());
	assert.equal(calls, 4);
	for (const id of [end.message.id, recorded.json().message_id]) {
		const url = history + "/" + id + "/audio";
		const play = await app.inject({ url, headers });
		assert.equal(play.statusCode, 200);
		const playback = contract[basePath + "/messages/{message_id}/audio"].get;
		assert.equal(playback.operationId, "playTutorAudio");
		assert.equal(play.headers["content-type"], "audio/wav");
		assert.equal(
			playback.responses[200].content["audio/wav"].schema.format,
			"binary",
		);
		assert.equal(play.rawPayload.toString("ascii", 0, 4), "RIFF");
		assert.equal(play.rawPayload.subarray(44).toString("base64"), "AQIDBA==");
		assert.equal((await app.inject({ url })).statusCode, 401);
		assert.equal(
			(await app.inject({ url, headers: { authorization: "Bearer " + other } }))
				.statusCode,
			404,
		);
	}

	const messages = async () =>
		(await app.inject({ url: history, headers })).json().items as {
			id: string;
		}[];
	assert(
		(await messages()).some(
			(item) => item.id === upload.payload.client_message_id,
		),
	);
	await pool.query(
		"UPDATE tutor_events SET created_at=now()-interval '91 days' WHERE conversation_id=$1",
		[session_id],
	);
	await purgeArtifacts(pool, 90);
	assert(
		!(await messages()).some(
			(item) => item.id === upload.payload.client_message_id,
		),
	);
	assert.equal(
		(
			await app.inject({
				url: history + "/" + recorded.json().message_id + "/audio",
				headers,
			})
		).statusCode,
		404,
	);
});
