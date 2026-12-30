import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { Ajv2020 } from "ajv/dist/2020.js";
import { fullFormats } from "ajv-formats/dist/formats.js";
import { Pool } from "pg";
import { WebSocket, WebSocketServer } from "ws";
import { parse } from "yaml";
import { buildApp } from "../src/app.js";
import { migrate } from "../src/db.js";
import { Feed, resumeWindow, Sessions } from "../src/tutor/v2-replay.js";

const frame = (event_id: number) => ({ type: "message_delta", event_id });

test("a feed holds live events during replay and drops the replayed ones", () => {
	const sent: number[] = [];
	const feed = new Feed((f) => sent.push((f as { event_id: number }).event_id));
	feed.deliver(frame(4));
	feed.deliver(frame(6));
	assert.deepEqual(sent, []);
	feed.live(5);
	assert.deepEqual(sent, [6]);
	feed.deliver(frame(5));
	feed.deliver(frame(7));
	assert.deepEqual(sent, [6, 7]);
});

test("session events reach the socket that holds the session now", () => {
	const sessions = new Sessions();
	const first: number[] = [],
		second: number[] = [];
	const old = new Feed((f) => first.push((f as { event_id: number }).event_id));
	old.live(0);
	const detachOld = sessions.attach("s", old);
	sessions.publish("s", frame(1));
	const next = new Feed((f) =>
		second.push((f as { event_id: number }).event_id),
	);
	next.live(1);
	sessions.attach("s", next);
	// The replaced socket closing later must not detach its successor.
	detachOld();
	sessions.publish("s", frame(2));
	sessions.publish("other", frame(3));
	assert.deepEqual(first, [1]);
	assert.deepEqual(second, [2]);
	assert.equal(resumeWindow, 600000);
});

test("v2 resume replays missed turns, continues an in-flight turn live and enforces the window", {
	timeout: 30000,
}, async (t) => {
	const schemas = new Ajv2020({ strict: false, formats: fullFormats });
	schemas.addSchema(JSON.parse(readFileSync("openapi.json", "utf8")), "v1");
	schemas.addSchema(
		parse(readFileSync("contracts/openapi.contract.yaml", "utf8")),
		"draft",
	);
	const released = schemas.getSchema(
		"v1#/components/schemas/TutorServerFrame",
	)!;
	const draft = schemas.getSchema(
		"draft#/components/schemas/TutorServerFrame",
	)!;
	const pool = new Pool({ connectionString: process.env.DATABASE_URL });
	await migrate(pool);
	// A stand-in orchestrator: "hold" streams one delta, then a second delta
	// and done when step() is called twice.
	const service = new WebSocketServer({
		host: "127.0.0.1",
		port: 0,
		path: "/internal/v2/tutor",
	});
	await once(service, "listening");
	const address = service.address();
	assert(address && typeof address !== "string");
	const steps: (() => void)[] = [];
	service.on("connection", (ws) =>
		ws.on("message", (raw) => {
			const f = JSON.parse(raw.toString());
			if (f.type === "auth")
				return ws.send(JSON.stringify({ type: "ready", version: 2 }));
			let event_id = 0;
			const emit = (type: string, data = "") =>
				ws.send(
					JSON.stringify({
						type,
						data,
						client_message_id: f.client_message_id,
						event_id: ++event_id,
					}),
				);
			emit("delta", "one ");
			if (f.text !== "hold") return emit("done");
			steps.push(
				() => emit("delta", "two"),
				() => emit("done"),
			);
		}),
	);
	const app = buildApp({
		pool,
		secret: randomBytes(32).toString("hex"),
		llm: {
			url: "http://127.0.0.1:" + address.port,
			secret: randomBytes(32).toString("hex"),
		},
	});
	const base = await app.listen({ host: "127.0.0.1", port: 0 });
	t.after(async () => {
		await app.close();
		service.close();
		await pool.end();
	});
	const payload = {
		email: randomUUID() + "@example.org",
		password: randomUUID(),
	};
	await app.inject({
		url: "/v1/auth/register",
		method: "POST",
		payload: { ...payload, age_attested: true, client_surface: "web" },
	});
	const token = (
		await app.inject({ url: "/v1/auth/login", method: "POST", payload })
	).json().access_token;
	const headers = { authorization: "Bearer " + token };
	const owner = (await app.inject({ url: "/v1/auth/me", headers })).json().id;
	await pool.query("UPDATE accounts SET plan='pro' WHERE id=$1", [owner]);
	const connection = (
		await app.inject({ url: "/v1/tutor/connection", headers })
	).json();
	assert.equal(connection.resume_window_ms, resumeWindow);

	const url = new URL("/v1/tutor/ws", base);
	const auth = {
		type: "auth",
		token,
		protocol_version: 2,
		client: { platform: "web", app_version: "1" },
	};
	async function connect() {
		const ws = new WebSocket(url, "jee-tutor.v2");
		const queue: Record<string, any>[] = [];
		let wake = () => {};
		ws.on("message", (raw) => {
			queue.push(JSON.parse(raw.toString()));
			wake();
		});
		await once(ws, "open");
		const send = (f: object) => ws.send(JSON.stringify(f));
		async function take(ms: number) {
			const deadline = Date.now() + ms;
			while (!queue.length && Date.now() < deadline)
				await Promise.race([
					new Promise<void>((resolve) => {
						wake = resolve;
					}),
					sleep(deadline - Date.now()),
				]);
			return queue.shift();
		}
		async function next(type: string) {
			const f = await take(5000);
			assert(f, "no " + type + " frame");
			assert.equal(f.type, type, JSON.stringify(f));
			assert(released(f), schemas.errorsText(released.errors));
			assert(draft(f), schemas.errorsText(draft.errors));
			return f;
		}
		// The next frame, or undefined if none arrives within ms.
		const quiet = (ms: number) => take(ms);
		return { ws, send, next, quiet };
	}
	const text = (value: string) => ({
		type: "text",
		client_message_id: randomUUID(),
		text: value,
	});
	async function settled(session_id: string) {
		for (let i = 0; i < 100; i++) {
			const { rowCount } = await pool.query(
				"SELECT 1 FROM tutor_turns WHERE conversation_id=$1 AND event_id IS NULL",
				[session_id],
			);
			if (!rowCount) return;
			await sleep(20);
		}
		assert.fail("turn did not finish");
	}

	// 1. A turn that finishes while the client is away is replayed in order.
	const first = await connect();
	first.send(auth);
	const { session_id } = await first.next("auth_ok");
	first.send(text("Explain"));
	await first.next("ack");
	const seen = (await first.next("message_start")).event_id;
	first.ws.terminate();
	await settled(session_id);
	const second = await connect();
	second.send({ ...auth, session_id, last_event_id: seen });
	const resumed = await second.next("auth_ok");
	assert.equal(resumed.resumed, true);
	const delta = await second.next("message_delta");
	const end = await second.next("message_end");
	assert(delta.event_id > seen && end.event_id > delta.event_id);
	assert.equal(end.message.status, "complete");
	assert.equal(end.message.parts[0].text, "one ");
	const complete = await second.next("resume_complete");
	assert.deepEqual(complete, {
		type: "resume_complete",
		replayed: 2,
		last_event_id: resumed.last_event_id,
	});
	assert.equal(resumed.last_event_id, end.event_id);

	// 2. A reply still streaming when the socket drops continues live on the
	// new socket, before the turn ends, with no duplicates or gaps.
	second.send(text("hold"));
	await second.next("ack");
	await second.next("message_start");
	const held = await second.next("message_delta");
	second.ws.terminate();
	const third = await connect();
	third.send({ ...auth, session_id, last_event_id: held.event_id });
	assert.equal((await third.next("auth_ok")).resumed, true);
	assert.equal((await third.next("resume_complete")).replayed, 0);
	steps.shift()!();
	const live = await third.next("message_delta");
	assert.equal(live.delta, "two");
	assert.equal(live.event_id, held.event_id + 1);
	steps.shift()!();
	const finished = await third.next("message_end");
	assert.equal(finished.event_id, live.event_id + 1);
	assert.equal(finished.message.parts[0].text, "one two");
	assert.equal(await third.quiet(200), undefined);

	// 3. A replaced socket stops receiving; its successor gets the next turn.
	const fourth = await connect();
	fourth.send({ ...auth, session_id, last_event_id: finished.event_id });
	assert.equal((await fourth.next("auth_ok")).resumed, true);
	assert.equal((await fourth.next("resume_complete")).replayed, 0);
	assert.equal((await third.next("error")).ws_code, "replaced");
	fourth.send(text("Again"));
	await fourth.next("ack");
	await fourth.next("message_start");
	await fourth.next("message_delta");
	const again = await fourth.next("message_end");
	fourth.ws.close();

	// 4. A gap whose first missed event is older than the window, or a cursor
	// in the future, is not replayed; the client backfills over REST.
	await pool.query(
		"UPDATE tutor_events SET created_at=now()-make_interval(secs => $2::float8 / 1000 + 1) WHERE conversation_id=$1 AND event_id>$3",
		[session_id, resumeWindow, seen],
	);
	for (const last_event_id of [seen, again.event_id + 1]) {
		const late = await connect();
		late.send({ ...auth, session_id, last_event_id });
		const ok = await late.next("auth_ok");
		assert.equal(ok.resumed, false);
		assert.equal(ok.last_event_id, again.event_id);
		const unavailable = await late.next("error");
		assert.equal(unavailable.ws_code, "resume_unavailable");
		assert.equal(unavailable.fatal, false);
		assert.equal(await late.quiet(200), undefined);
		late.ws.close();
	}
	const backfill = await app.inject({
		url: `/v1/tutor/sessions/${session_id}/messages?after_event_id=${seen}`,
		headers,
	});
	assert.equal(backfill.statusCode, 200);
	assert(
		backfill
			.json()
			.items.some((m: { event_id: number }) => m.event_id === again.event_id),
	);
	// Without the old events in the gap, the same cursor resumes again.
	await pool.query(
		"UPDATE tutor_events SET created_at=now() WHERE conversation_id=$1",
		[session_id],
	);
	const fresh = await connect();
	fresh.send({ ...auth, session_id, last_event_id: seen });
	assert.equal((await fresh.next("auth_ok")).resumed, true);
	fresh.ws.close();
});
