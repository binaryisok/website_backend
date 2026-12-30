import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { Ajv2020 } from "ajv/dist/2020.js";
import { fullFormats } from "ajv-formats/dist/formats.js";
import { decodeJwt, SignJWT } from "jose";
import { Pool } from "pg";
import { WebSocket, WebSocketServer } from "ws";
import { parse } from "yaml";
import { buildApp } from "../src/app.js";
import { migrate } from "../src/db.js";
import {
	after,
	defaultIdleSeconds,
	tokenExpiry,
	tutorIdleTimeout,
} from "../src/tutor/v2-liveness.js";

test("TUTOR_IDLE_TIMEOUT_SECONDS accepts 60 to 86400 whole seconds", () => {
	assert.equal(tutorIdleTimeout(), defaultIdleSeconds * 1000);
	assert.equal(tutorIdleTimeout(""), 600000);
	assert.equal(tutorIdleTimeout("60"), 60000);
	assert.equal(tutorIdleTimeout("86400"), 86400000);
	for (const bad of ["59", "86401", "1.5", "-60", "10m", " 60"])
		assert.throws(() => tutorIdleTimeout(bad), RangeError, bad);
});

test("token expiry reads exp and timers clamp to the setTimeout range", async () => {
	const exp = Math.floor(Date.now() / 1000) + 30;
	const token = await new SignJWT({})
		.setProtectedHeader({ alg: "HS256" })
		.setExpirationTime(exp)
		.sign(randomBytes(32));
	assert.equal(tokenExpiry(token), exp * 1000);
	assert.equal(tokenExpiry("not a jwt"), undefined);
	let fired = 0;
	after(() => fired++, -5000);
	const far = after(() => fired++, 2 ** 40);
	await sleep(20);
	assert.equal(fired, 1);
	clearTimeout(far);
});

test("v2 socket liveness: ping and pong, idle timeout and expired sessions", {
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
	// A stand-in orchestrator that holds a "hold" turn until release().
	const service = new WebSocketServer({
		host: "127.0.0.1",
		port: 0,
		path: "/internal/v2/tutor",
	});
	await once(service, "listening");
	const address = service.address();
	assert(address && typeof address !== "string");
	const held: (() => void)[] = [];
	service.on("connection", (ws) =>
		ws.on("message", (raw) => {
			const f = JSON.parse(raw.toString());
			if (f.type === "auth")
				return ws.send(JSON.stringify({ type: "ready", version: 2 }));
			const emit = (type: string, event_id: number) =>
				ws.send(
					JSON.stringify({
						type,
						data: type === "delta" ? "ok" : "",
						client_message_id: f.client_message_id,
						event_id,
					}),
				);
			emit("delta", 1);
			held.push(() => emit("done", 2));
		}),
	);
	const secret = randomBytes(32).toString("hex");
	const app = buildApp({
		pool,
		secret,
		llm: {
			url: "http://127.0.0.1:" + address.port,
			secret: randomBytes(32).toString("hex"),
		},
		heartbeatInterval: 150,
		pongTimeout: 300,
		idleTimeout: 900,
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
	const login = async (): Promise<string> =>
		(
			await app.inject({ url: "/v1/auth/login", method: "POST", payload })
		).json().access_token;
	await pool.query("UPDATE accounts SET plan='pro' WHERE email=$1", [
		payload.email,
	]);

	type Frame = Record<string, any>;
	function connect(pong = true) {
		const ws = new WebSocket(new URL("/v1/tutor/ws", base), "jee-tutor.v2");
		const frames: Frame[] = [];
		const waiting: (() => void)[] = [];
		let pings = 0;
		ws.on("message", (raw) => {
			const frame = JSON.parse(raw.toString());
			assert(released(frame), schemas.errorsText(released.errors));
			assert(draft(frame), schemas.errorsText(draft.errors));
			if (frame.type === "ping") {
				pings++;
				if (pong) ws.send(JSON.stringify({ type: "pong", nonce: frame.nonce }));
				return;
			}
			frames.push(frame);
			waiting.shift()?.();
		});
		// Quota parameters after the cause are covered by tutor-close-quota.test.ts.
		const closed = once(ws, "close").then(([code, reason]) => ({
			code: code as number,
			reason: String(reason).split(";")[0],
		}));
		return {
			ws,
			closed,
			pings: () => pings,
			opened: once(ws, "open"),
			send: (frame: object) => ws.send(JSON.stringify(frame)),
			async next(type: string) {
				while (!frames.length)
					await new Promise<void>((resolve) => waiting.push(resolve));
				const frame = frames.shift()!;
				assert.equal(frame.type, type, JSON.stringify(frame));
				return frame;
			},
			drain: () => frames.splice(0),
			// Send a command every 200 ms so the idle timeout cannot close the socket.
			keepActive() {
				const timer = setInterval(
					() =>
						ws.send(
							JSON.stringify({
								type: "voice_mode",
								client_message_id: randomUUID(),
								enabled: false,
							}),
						),
					200,
				);
				return () => clearInterval(timer);
			},
			async until(type: string) {
				for (;;) {
					while (!frames.length)
						await new Promise<void>((resolve) => waiting.push(resolve));
					const frame = frames.shift()!;
					if (frame.type === type) return frame;
				}
			},
			async auth(token: string) {
				await this.opened;
				this.send({
					type: "auth",
					token,
					protocol_version: 2,
					client: { platform: "web", app_version: "1" },
				});
				return this.next("auth_ok");
			},
		};
	}

	await t.test("an answered heartbeat keeps the socket open", async () => {
		const token = await login();
		const live = connect();
		await live.auth(token);
		await sleep(700);
		assert(live.pings() >= 3, "server pings every heartbeat interval");
		assert.equal(live.ws.readyState, WebSocket.OPEN);
		live.ws.close();
	});

	await t.test("an unanswered ping closes 4408 heartbeat_timeout", async () => {
		const silent = connect(false);
		await silent.auth(await login());
		const error = await silent.next("error");
		assert.equal(error.ws_code, "heartbeat_timeout");
		assert.equal(error.fatal, true);
		assert.deepEqual(await silent.closed, {
			code: 4408,
			reason: "heartbeat_timeout",
		});
	});

	await t.test("client pings get a pong while a turn is running", async () => {
		const busy = connect();
		await busy.auth(await login());
		busy.send({ type: "text", client_message_id: randomUUID(), text: "hold" });
		await busy.next("ack");
		await busy.next("message_start");
		await busy.next("message_delta");
		const nonce = randomUUID();
		busy.send({ type: "ping", nonce });
		assert.deepEqual(await busy.next("pong"), { type: "pong", nonce });
		// Idle time does not run out while the turn streams.
		await sleep(1200);
		assert.equal(busy.ws.readyState, WebSocket.OPEN);
		held.shift()!();
		assert.equal((await busy.next("message_end")).message.status, "complete");
		const started = Date.now();
		assert.deepEqual(await busy.closed, { code: 1000, reason: "idle_timeout" });
		assert(Date.now() - started >= 800, "idle restarts after the turn");
	});

	await t.test(
		"a live socket with no commands closes 1000 idle_timeout",
		async () => {
			const quiet = connect();
			const opened = Date.now();
			await quiet.auth(await login());
			assert.deepEqual(await quiet.closed, {
				code: 1000,
				reason: "idle_timeout",
			});
			assert(Date.now() - opened >= 850);
			assert(quiet.pings() >= 3, "pongs do not count as activity");
		},
	);

	// Same claims as a login token, expiring within two seconds.
	async function shortLived() {
		const claims = decodeJwt(await login());
		return new SignJWT({ sid: claims.sid })
			.setProtectedHeader({ alg: "HS256" })
			.setIssuedAt()
			.setIssuer("website_backend")
			.setAudience("access")
			.setSubject(claims.sub!)
			.setExpirationTime(Math.floor(Date.now() / 1000) + 2)
			.sign(Buffer.from(secret));
	}

	await t.test(
		"an expiring token warns, then closes 4401 token_expired",
		async () => {
			const expiring = connect();
			await expiring.auth(await shortLived());
			const warning = await expiring.next("error");
			assert.equal(warning.fatal, false);
			assert.equal(warning.error.code, "token_expired");
			const stop = expiring.keepActive();
			try {
				const fatal = await expiring.until("error");
				assert.equal(fatal.fatal, true);
				assert.equal(fatal.error.code, "token_expired");
				assert.deepEqual(await expiring.closed, {
					code: 4401,
					reason: "token_expired",
				});
			} finally {
				stop();
			}
		},
	);

	await t.test(
		"auth with a fresh token on the same socket keeps it open",
		async () => {
			const session = connect();
			const first = await session.auth(await shortLived());
			await session.next("error");
			session.send({
				type: "auth",
				token: await login(),
				protocol_version: 2,
				session_id: first.session_id,
				client: { platform: "web", app_version: "1" },
			});
			const again = await session.next("auth_ok");
			assert.equal(again.session_id, first.session_id);
			assert.equal(again.resumed, false);
			const stop = session.keepActive();
			await sleep(2500);
			stop();
			assert.equal(session.ws.readyState, WebSocket.OPEN);
			assert(!session.drain().some((frame) => frame.type === "error"));
			const nonce = randomUUID();
			session.send({ type: "ping", nonce });
			assert.equal((await session.until("pong")).nonce, nonce);
			session.ws.close();
		},
	);

	await t.test("logout closes the socket 4401 session_revoked", async () => {
		const token = await login();
		const revoked = connect();
		await revoked.auth(token);
		const out = await app.inject({
			url: "/v1/auth/logout",
			method: "POST",
			headers: { authorization: "Bearer " + token },
		});
		assert.equal(out.statusCode, 204);
		const error = await revoked.next("error");
		assert.equal(error.fatal, true);
		assert.equal(error.error.code, "unauthenticated");
		assert.deepEqual(await revoked.closed, {
			code: 4401,
			reason: "session_revoked",
		});
	});
});
