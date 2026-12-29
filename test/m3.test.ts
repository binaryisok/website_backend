import { decodeJwt } from "jose";

import assert from "node:assert/strict";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import { on, once } from "node:events";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { Ajv } from "ajv";
import { Pool } from "pg";
import WebSocket, { WebSocketServer } from "ws";
import { buildApp } from "../src/app.js";
import { migrate } from "../src/db.js";
import { client, server, validClient } from "../src/tutor/protocol.js";
import { processOne } from "../src/workers/jobs.js";

const key = () => randomBytes(32).toString("hex");
test("published tutor contracts match runtime", () => {
	for (const [name, value] of Object.entries({ client, server })) {
		assert.deepEqual(
			JSON.parse(readFileSync(`contracts/tutor/${name}.json`, "utf8")),
			JSON.parse(JSON.stringify(value)),
		);
	}
	assert(!validClient({ type: "voice", client_message_id: "a", audio: "!" }));
	assert(
		!validClient({
			type: "text",
			client_message_id: "a",
			text: "x",
			plan: "pro",
		}),
	);
});
test("M3 gateway and jobs with signed fake services", {
	timeout: 20000,
}, async (t) => {
	const pool = new Pool({ connectionString: process.env.DATABASE_URL });
	await migrate(pool);
	const secret = key(),
		pdfSecret = key(),
		bearer = key(),
		renderId = randomUUID();
	function verify(req: IncomingMessage, body = "") {
		const h = req.headers;
		const expected = createHmac(
			"sha256",
			req.url?.startsWith("/v1/renders") ? pdfSecret : secret,
		)
			.update(
				[
					req.method,
					req.url,
					h["x-timestamp"],
					h["x-nonce"],
					...(req.url?.startsWith("/internal/") ? [h["x-user-id"]] : []),
					body,
				].join("\n"),
			)
			.digest("hex");
		assert.equal(h["x-signature"], expected);
	}
	const meter = {
		requests: 1,
		tokens: 7,
		request_limit: 60,
		token_limit: 1000,
		resets_at: Math.ceil(Date.now() / 60000) * 60,
	};
	const upstream = createServer(async (req, res) => {
		let body = "";
		for await (const chunk of req) body += chunk;
		verify(req, body);
		if (req.url === "/internal/v1/usage") {
			assert.equal(req.method, "GET");
			assert.equal(req.headers.authorization, undefined);
			const owner = req.headers["x-user-id"] === decodeJwt(token).sub;
			if (!owner) assert.equal(req.headers["x-user-id"], decodeJwt(other).sub);
			res.end(
				JSON.stringify(owner ? meter : { ...meter, tokens: 0, requests: 0 }),
			);
			return;
		}
		if (req.url?.startsWith("/v1/renders")) {
			assert.equal(req.headers.authorization, `Bearer ${bearer}`);
			if (req.method === "POST") {
				assert.equal(req.url, "/v1/renders");
				assert.deepEqual(JSON.parse(body), { html: "<p>x</p>" });
				assert.ok(req.headers["idempotency-key"]);
				res
					.writeHead(202)
					.end(
						JSON.stringify({ id: renderId, kind: "render", status: "queued" }),
					);
			} else {
				assert.equal(req.url, `/v1/renders/${renderId}`);
				res.end(
					req.headers.accept === "application/pdf"
						? "%PDF-1.7"
						: JSON.stringify({
								id: renderId,
								kind: "render",
								status: "succeeded",
							}),
				);
			}
		} else {
			assert.equal(req.headers.authorization, undefined);
			assert.equal(req.headers["x-user-id"], decodeJwt(token).sub);
			if (req.method === "POST") {
				assert.equal(req.url, "/internal/v1/grading");
				assert.ok(req.headers["idempotency-key"]);
				const data = JSON.parse(body);
				if (data.script === "fail") {
					res.writeHead(503).end();
					return;
				}
				assert.equal(data.script, "1+1=2");
				res
					.writeHead(202)
					.end(
						JSON.stringify({ id: renderId, kind: "grading", status: "queued" }),
					);
			} else {
				assert.equal(req.url, `/internal/v1/grading/${renderId}`);
				res.end(
					JSON.stringify({
						id: renderId,
						kind: "grading",
						status: "succeeded",
						result: "correct",
					}),
				);
			}
		}
	});
	const fake = new WebSocketServer({
		server: upstream,
		path: "/internal/v2/tutor",
	});
	let calls = 0;
	const identities = new Map<string, string>();
	let upgrades = 0;
	let hold!: (ws: WebSocket) => void;
	const held = new Promise<WebSocket>((resolve) => {
		hold = resolve;
	});
	fake.on("connection", (ws, req) => {
		verify(req);
		upgrades++;
		let upstreamId = "";
		let ready = false;
		ws.on("message", async (raw) => {
			const data = JSON.parse(raw.toString());
			if (!ready) {
				assert.equal(data.type, "auth");
				assert.equal(data.version, 2);
				upstreamId = data.conversation_id;
				const owner = identities.get(upstreamId.split(":")[0]);
				assert(owner);
				assert.equal(req.headers.authorization, undefined);
				assert.equal(req.headers["x-user-id"], decodeJwt(owner).sub);
				assert(!("token" in data));
				ready = true;
				ws.send(
					JSON.stringify({ type: "ready", version: 2, heartbeat_seconds: 20 }),
				);
				return;
			}
			assert.equal(upstreamId.split(":")[1], data.client_message_id);
			calls++;
			if (data.text === "disconnect") return ws.terminate();
			if (data.text === "hold") return hold(ws);
			const client_message_id = data.client_message_id;
			ws.send(
				JSON.stringify({
					client_message_id,
					event_id: 1,
					...(data.type === "voice"
						? { type: "audio", data: data.audio }
						: { type: "delta", data: "reply" }),
				}),
			);
			ws.send(
				JSON.stringify({
					client_message_id,
					event_id: 2,
					type: "done",
					data: "",
				}),
			);
		});
	});
	upstream.listen(0, "127.0.0.1");
	await once(upstream, "listening");
	const addr = upstream.address();
	assert(addr && typeof addr !== "string");
	const url = `http://127.0.0.1:${addr.port}`;
	const jwt = key();
	const llm = { url, secret },
		pdf = { url, secret: pdfSecret, bearer };
	const app = buildApp({
		pool,
		secret: jwt,
		llm,
		limits: { free: 3, pro: 5 },
		authTimeout: 500,
	});
	t.after(async () => {
		await app.close();
		fake.close();
		upstream.close();
		await pool.end();
	});
	const base = await app.listen({ port: 0, host: "127.0.0.1" });
	async function register() {
		const payload = {
			email: `${randomUUID()}@example.org`,
			password: randomUUID(),
		};
		assert.equal(
			(
				await app.inject({
					method: "POST",
					url: "/v1/auth/register",
					payload: { ...payload, age_attested: true, client_surface: "web" },
				})
			).statusCode,
			201,
		);
		const token = (
			await app.inject({ method: "POST", url: "/v1/auth/login", payload })
		).json().access_token as string;
		return token;
	}
	const token = await register(),
		other = await register();
	const auth = {
		type: "auth",
		conversation_id: randomUUID(),
		access_token: token,
	};
	identities.set(auth.conversation_id, token);
	const turn = { type: "text", text: "hi", client_message_id: "a" };
	const validate = new Ajv().compile(server);
	async function connect() {
		const rid = randomUUID();
		const ws = new WebSocket(new URL("/v1/tutor", base), {
			headers: { "x-request-id": rid },
		});
		ws.once("upgrade", (res) => assert.equal(res.headers["x-request-id"], rid));
		const incoming = on(ws, "message");
		const closed = once(ws, "close");
		await once(ws, "open");
		async function next() {
			const { value } = await incoming.next();
			const frame = JSON.parse(value[0].toString());
			assert(validate(frame));
			return frame as Record<string, unknown>;
		}
		function send(value: object) {
			ws.send(JSON.stringify(value));
		}
		return {
			ws,
			next,
			send,
			closed,
			async exchange(value: object) {
				send(value);
				return next();
			},
		};
	}
	await t.test(
		"auth first, timeout, invalid token and malformed JSON",
		async () => {
			const idle = await connect();
			assert.equal((await idle.closed)[0], 4401);
			for (const value of [turn, { ...auth, access_token: key() }]) {
				const c = await connect();
				assert.equal((await c.exchange(value)).code, "UNAUTHORIZED");
				assert.equal((await c.closed)[0], 4401);
			}
			const c = await connect();
			c.ws.send("{");
			assert.equal((await c.next()).code, "BAD_REQUEST");
			assert.equal((await c.closed)[0], 4400);
			assert.equal(upgrades, 0);
		},
	);
	await t.test(
		"ordered replay, ownership, dedupe, disconnect and account quota",
		async () => {
			const c = await connect();
			assert.equal((await c.exchange(auth)).type, "ready");
			const stranger = await connect();
			assert.equal(
				(await stranger.exchange({ ...auth, access_token: other })).code,
				"UNAUTHORIZED",
			);
			const usage = async (access: string) =>
				app.inject({
					url: "/v1/usage",
					headers: { authorization: "Bearer " + access },
				});
			const snapshot = await usage(token);
			assert.equal(snapshot.statusCode, 200);
			const usageContract = JSON.parse(readFileSync("openapi.json", "utf8"))
				.paths["/v1/usage"].get;
			assert.equal(usageContract.operationId, "getAccountUsage");
			assert(
				new Ajv().validate(
					usageContract.responses[200].content["application/json"].schema,
					snapshot.json(),
				),
			);
			assert.match(snapshot.headers["cache-control"] as string, /no-store/);
			assert.deepEqual(snapshot.json(), {
				...meter,
				tutor_turns: 0,
				tutor_turn_limit: 3,
			});
			assert.equal((await usage(other)).json().tokens, 0);
			meter.tokens = meter.token_limit;
			assert.equal((await c.exchange(turn)).code, "QUOTA");
			assert.equal(
				(
					await app.inject({
						method: "POST",
						url: "/v1/evaluations",
						headers: {
							authorization: "Bearer " + token,
							"idempotency-key": randomUUID(),
						},
						payload: { script: "x" },
					})
				).statusCode,
				429,
			);
			meter.tokens = 7;
			meter.requests = meter.request_limit;
			assert.equal((await c.exchange(turn)).code, "QUOTA");
			assert.equal((await usage(token)).json().tutor_turns, 0);
			assert.equal(calls, 0);
			meter.requests = 1;
			c.send(turn);
			c.send(turn);
			const first = await c.next();
			assert.equal(first.event_id, 1);
			const done = await c.next();
			assert.equal(done.type, "done");
			const attacker = await connect();
			assert.equal(
				(
					await attacker.exchange({
						...auth,
						access_token: other,
						last_event_id: 1,
					})
				).code,
				"UNAUTHORIZED",
			);
			assert.equal((await attacker.closed)[0], 4401);
			assert.deepEqual(await c.next(), done);
			assert.equal(calls, 1);
			assert.equal(
				(await c.exchange({ ...turn, text: "changed" })).code,
				"CONFLICT",
			);
			const second = await c.exchange({
				type: "voice",
				client_message_id: "b",
				audio: "YWJj",
			});
			assert.equal(second.type, "audio");
			// Resume reads committed history. Wait for the terminal event before closing.
			const voiceDone = await c.next();
			assert.equal(voiceDone.type, "done");
			c.ws.close();
			const r = await connect();
			await r.exchange({ ...auth, last_event_id: 2 });
			assert.deepEqual(await r.next(), second);
			assert.deepEqual(await r.next(), voiceDone);
			assert.equal(
				(
					await r.exchange({
						...turn,
						text: "disconnect",
						client_message_id: "c",
					})
				).type,
				"failed",
			);
			meter.requests = meter.request_limit;
			assert.deepEqual(await r.exchange(turn), done);
			meter.requests = 1;
			assert.equal((await usage(token)).json().tutor_turns, 3);
			assert.equal(
				(await r.exchange({ ...turn, client_message_id: "d" })).code,
				"QUOTA",
			);
			const fresh = await connect();
			assert.equal(
				(await fresh.exchange({ ...auth, conversation_id: randomUUID() })).type,
				"ready",
			);
			assert.equal((await fresh.exchange(turn)).code, "QUOTA");
			fresh.ws.close();
			assert.equal(upgrades, 3);
			assert.equal(calls, 3);
			const headers = { authorization: `Bearer ${token}` };
			const me = await app.inject({ url: "/v1/auth/me", headers });
			await pool.query("UPDATE accounts SET plan='pro' WHERE id=$1", [
				me.json().id,
			]);
			assert.equal(
				(await r.exchange({ ...turn, client_message_id: "d" })).type,
				"delta",
			);
			assert.equal((await r.next()).type, "done");
			r.ws.close();
		},
	);
	await t.test(
		"conversation authorization matrix for open and resume",
		async () => {
			for (const [owner, intruder] of [
				[token, other],
				[other, token],
			]) {
				const login = {
					...auth,
					access_token: owner,
					conversation_id: randomUUID(),
				};
				const first = await connect();
				assert.equal((await first.exchange(login)).type, "ready");
				first.ws.close();
				for (const access_token of [intruder, owner]) {
					const socket = await connect();
					const result = await socket.exchange({
						...login,
						access_token,
						last_event_id: 0,
					});
					if (access_token === owner) {
						assert.equal(result.type, "ready");
						socket.ws.close();
					} else {
						assert.equal(result.code, "UNAUTHORIZED");
						assert.equal((await socket.closed)[0], 4401);
					}
				}
			}
		},
	);
	await t.test(
		"idempotent evaluation and PDF submission, results and failure",
		async () => {
			for (const [path, payload] of [
				["/v1/evaluations", { script: "1+1=2" }],
				["/v1/pdfs", { html: "<p>x</p>" }],
				["/v1/evaluations", { script: "fail" }],
			] as const) {
				const idempotency = randomUUID();
				function submit(headers: Record<string, string> = {}) {
					return app.inject({
						method: "POST",
						url: path,
						payload,
						headers: { authorization: `Bearer ${token}`, ...headers },
					});
				}
				assert.equal((await submit()).statusCode, 400);
				const headers = { "idempotency-key": idempotency };
				const a = await submit(headers);
				assert.equal(a.statusCode, 202);
				assert.deepEqual((await submit(headers)).json(), a.json());
				async function matrix() {
					for (const resource of [
						"/v1/jobs",
						"/v1/evaluations",
						"/v1/pdfs",
						"/v1/scripts",
					]) {
						for (const who of [other, token]) {
							const res = await app.inject({
								url: `${resource}/${a.json().id}`,
								headers: { authorization: `Bearer ${who}` },
							});
							assert.equal(
								res.statusCode,
								who === token && resource === path ? 200 : 404,
							);
							assert(!res.body.includes('"script"'));
							if (who === other)
								assert(!/feedback|pdf_base64|1\+1=2/.test(res.body));
						}
					}
				}
				await matrix();
				assert(await processOne(pool, { llm, pdf }));
				await matrix();
				const failing = "script" in payload && payload.script === "fail";
				// An unavailable grader is retried until the default three attempts fail.
				for (let attempt = 2; failing && attempt <= 3; attempt++) {
					await pool.query(
						"UPDATE job_queue SET available_at=now() WHERE job_id=$1",
						[a.json().id],
					);
					assert(await processOne(pool, { llm, pdf }));
				}
				assert.equal(await processOne(pool, { llm, pdf }), false);
				const read = (access: string) =>
					app.inject({
						url: `${path}/${a.json().id}`,
						headers: { authorization: `Bearer ${access}` },
					});
				assert.equal((await read(other)).statusCode, 404);
				const row = (await read(token)).json();
				if (failing) {
					assert.equal(row.status, "failed");
					const { rows } = await pool.query(
						"SELECT failures,failure_reason FROM jobs WHERE id=$1",
						[a.json().id],
					);
					assert.deepEqual(rows, [
						{ failures: 3, failure_reason: "upstream_unavailable" },
					]);
				} else
					assert.deepEqual(
						row.result,
						"html" in payload
							? { pdf_base64: Buffer.from("%PDF-1.7").toString("base64") }
							: { feedback: "correct" },
					);
			}
		},
	);
	await t.test(
		"drain completes the accepted turn and prevents concurrent duplication",
		async () => {
			const c = await connect(),
				r = await connect();
			const login = {
				...auth,
				access_token: other,
				conversation_id: randomUUID(),
			};
			identities.set(login.conversation_id, other);
			await c.exchange(login);
			await r.exchange(login);
			const message = { ...turn, text: "hold" };
			c.send(message);
			const socket = await held;
			assert.equal((await r.exchange(message)).code, "BUSY");
			const parallel = await connect();
			await parallel.exchange({ ...login, conversation_id: randomUUID() });
			assert.equal((await parallel.exchange(turn)).code, "BUSY");
			const closing = app.close();
			assert.equal((await c.next()).type, "drain");
			socket.send(
				JSON.stringify({
					type: "done",
					event_id: 1,
					client_message_id: "a",
					data: "",
				}),
			);
			assert.equal((await c.next()).type, "done");
			assert.equal((await c.closed)[0], 1012);
			await closing;
			assert.equal(upgrades, 5);
			assert.equal(calls, 5);
		},
	);
});
