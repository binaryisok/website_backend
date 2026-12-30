import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { Ajv } from "ajv";
import { Pool } from "pg";
import { WebSocket, WebSocketServer } from "ws";
import { buildApp } from "../src/app.js";
import { migrate } from "../src/db.js";
import { Conversations } from "../src/tutor/resume.js";
import { Feed } from "../src/tutor/v2-replay.js";

const frame = (event_id: number) => ({ type: "delta", event_id });

test("every socket on a conversation gets its live events until it detaches", () => {
	const conversations = new Conversations();
	const first: number[] = [],
		second: number[] = [];
	const a = new Feed((f) => first.push((f as { event_id: number }).event_id));
	const b = new Feed((f) => second.push((f as { event_id: number }).event_id));
	const detachA = conversations.attach("c", a);
	const detachB = conversations.attach("c", b);
	a.live(0);
	conversations.publish("c", frame(1));
	conversations.publish("other", frame(9));
	// b is still replaying: held, then flushed above its replayed position.
	assert.deepEqual(second, []);
	b.live(1);
	conversations.publish("c", frame(2));
	detachA();
	conversations.publish("c", frame(3));
	assert.deepEqual(first, [1, 2]);
	assert.deepEqual(second, [2, 3]);
	detachB();
	detachB();
	assert.equal(conversations.size, 0);
});

test("/v1/tutor resume replays events missed while away and continues an in-flight turn live", {
	timeout: 30000,
}, async (t) => {
	const validate = new Ajv().compile(
		JSON.parse(readFileSync("contracts/tutor/server.json", "utf8")),
	);
	const pool = new Pool({ connectionString: process.env.DATABASE_URL });
	await migrate(pool);
	// A stand-in orchestrator: "hold" streams one delta, then waits for
	// step() to send each further frame.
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
	let closed = false;
	t.after(async () => {
		if (!closed) await app.close();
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
	const access_token = (
		await app.inject({ url: "/v1/auth/login", method: "POST", payload })
	).json().access_token;
	const owner = (
		await app.inject({
			url: "/v1/auth/me",
			headers: { authorization: "Bearer " + access_token },
		})
	).json().id;
	await pool.query("UPDATE accounts SET plan='pro' WHERE id=$1", [owner]);

	const conversation_id = randomUUID();
	const auth = { type: "auth", access_token, conversation_id };
	async function connect() {
		const ws = new WebSocket(new URL("/v1/tutor", base));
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
			assert(validate(f), JSON.stringify(validate.errors));
			return f;
		}
		// The next frame, or undefined if none arrives within ms.
		const quiet = (ms: number) => take(ms);
		return { ws, send, next, quiet };
	}
	async function stored(event_id: number) {
		for (let i = 0; i < 100; i++) {
			const { rowCount } = await pool.query(
				"SELECT 1 FROM tutor_events WHERE conversation_id=$1 AND event_id=$2",
				[conversation_id, event_id],
			);
			if (rowCount) return;
			await sleep(20);
		}
		assert.fail("event " + event_id + " was not stored");
	}

	// 1. A reply streaming when the socket drops keeps running. The event
	// produced while the client was away is replayed after ready, and the
	// rest of the reply arrives live, with contiguous IDs and no duplicates.
	const first = await connect();
	first.send(auth);
	await first.next("ready");
	first.send({ type: "text", client_message_id: "hold-1", text: "hold" });
	const seen = await first.next("delta");
	assert.equal(seen.data, "one ");
	first.ws.terminate();
	await once(first.ws, "close");
	steps.shift()!();
	await stored(seen.event_id + 1);
	const second = await connect();
	second.send({ ...auth, last_event_id: seen.event_id });
	await second.next("ready");
	const missed = await second.next("delta");
	assert.deepEqual(missed, {
		type: "delta",
		data: "two",
		event_id: seen.event_id + 1,
		client_message_id: "hold-1",
	});
	steps.shift()!();
	const done = await second.next("done");
	assert.equal(done.event_id, missed.event_id + 1);
	assert.equal(done.client_message_id, "hold-1");
	assert.equal(await second.quiet(200), undefined);

	// 2. A retry of the finished turn returns its terminal event, and a
	// fresh resume from the start replays the whole reply once, in order.
	second.send({ type: "text", client_message_id: "hold-1", text: "hold" });
	assert.deepEqual(await second.next("done"), done);
	const replayed = await connect();
	replayed.send({ ...auth, last_event_id: 0 });
	await replayed.next("ready");
	const history = [
		await replayed.next("delta"),
		await replayed.next("delta"),
		await replayed.next("done"),
	];
	assert.deepEqual(
		history.map((f) => f.event_id),
		[seen.event_id, seen.event_id + 1, done.event_id],
	);
	assert.equal(await replayed.quiet(200), undefined);

	// 3. Every open socket on the conversation sees a turn's events live.
	second.send({ type: "text", client_message_id: "hold-2", text: "hold" });
	for (const socket of [second, replayed]) {
		const live = await socket.next("delta");
		assert.equal(live.event_id, done.event_id + 1);
	}
	steps.shift()!();
	for (const socket of [second, replayed])
		assert.equal((await socket.next("delta")).data, "two");
	steps.shift()!();
	for (const socket of [second, replayed]) {
		assert.equal((await socket.next("done")).event_id, done.event_id + 3);
		assert.equal(await socket.quiet(100), undefined);
	}
	second.ws.close();
	replayed.ws.close();

	// 4. Shutdown still stops a turn whose socket is gone, after the drain
	// grace, and records it as failed.
	const last = await connect();
	last.send({ ...auth, last_event_id: done.event_id + 3 });
	await last.next("ready");
	last.send({ type: "text", client_message_id: "hold-3", text: "hold" });
	await last.next("delta");
	last.ws.terminate();
	await once(last.ws, "close");
	const started = Date.now();
	await app.close();
	closed = true;
	assert(Date.now() - started < 10000);
	const { rows } = await pool.query(
		"SELECT response FROM tutor_events WHERE conversation_id=$1 ORDER BY event_id DESC LIMIT 1",
		[conversation_id],
	);
	assert.equal(rows[0].response.type, "failed");
	assert.equal(rows[0].response.client_message_id, "hold-3");
});
