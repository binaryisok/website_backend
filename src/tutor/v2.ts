import { dailyLimits } from "../usage.js";
import { randomUUID } from "node:crypto";
import { WebSocketServer, WebSocket } from "ws";
import type { FastifyInstance } from "fastify";
import { requestId } from "../request-id.js";
import { traceContext } from "../trace-context.js";
import type { Options } from "./session.js";
import { parse, type Turn } from "./protocol.js";
import { reserve, history } from "./persistence.js";
import { findSession, createSession, setVoice } from "./v2-store.js";
import { AudioBuffer, validate } from "./v2-input.js";
import { streamTurn } from "./v2-turn.js";

export const protocol = "jee-tutor.v2";
export const path = "/v1/tutor/ws";
export const maxFrame = 262144;
export function frontend(app: FastifyInstance, options: Options) {
	const { pool, access, llm, limits = dailyLimits } = options;
	const wss = new WebSocketServer({
		noServer: true,
		maxPayload: maxFrame,
		handleProtocols: () => protocol,
	});
	const live = new Map<string, () => void>();
	const pending = new Map<string, Promise<void>>();
	let draining = false;
	const commandsInFlight = new Set<Promise<void>>();
	wss.on("headers", (headers, req) =>
		headers.push("x-request-id: " + req.headers["x-request-id"]),
	);
	app.addHook("preClose", async () => {
		draining = true;
		await Promise.allSettled(commandsInFlight);
		for (const ws of wss.clients) {
			ws.close(1012);
			setTimeout(() => ws.terminate(), 500).unref();
		}
	});
	app.server.on("upgrade", (req, socket, head) => {
		const started = performance.now();
		if (req.url !== path) return;
		const origin = req.headers.origin;
		const allowed = process.env.TUTOR_ORIGINS?.split(",").filter(Boolean) ?? [];
		if (
			draining ||
			!req.headers["sec-websocket-protocol"]?.split(/, */).includes(protocol) ||
			(origin &&
				!(
					allowed.includes(origin) ||
					(!allowed.length && origin === "https://" + req.headers.host)
				))
		) {
			socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
			return;
		}
		const request_id = requestId(req.headers["x-request-id"]);
		req.headers["x-request-id"] = request_id;
		const trace = traceContext(req.headers);
		wss.handleUpgrade(req, socket, head, (ws) => {
			console.info(
				JSON.stringify({
					request_id,
					trace_id: trace.trace_id,
					account_id: null,
					method: "GET",
					route: path,
					status: 101,
					duration_ms: performance.now() - started,
				}),
			);
			let id = "",
				token = "",
				nonce = "",
				queued = 0,
				bytes = new AudioBuffer();
			let chain = Promise.resolve();
			let interval = Date.now(),
				commands = 0,
				chunks = 0;
			const connection_id = randomUUID();
			function send(frame: object) {
				if (ws.readyState !== WebSocket.OPEN) return;
				const data = JSON.stringify(frame);
				if (
					ws.bufferedAmount > 4 * 1024 * 1024 ||
					Buffer.byteLength(data) > maxFrame
				)
					return ws.terminate();
				ws.send(data);
			}
			function error(
				code: string,
				status?: number,
				ws_code?: string,
				in_reply_to?: string,
			) {
				send({
					type: "error",
					fatal: !!status,
					ws_code,
					in_reply_to,
					error: { code, message: code, details: {}, request_id },
				});
				if (status) {
					ws.close(status);
					setTimeout(() => ws.terminate(), 500).unref();
				}
			}
			const replace = () => error("conflict", 4409, "replaced");
			const authTimer = setTimeout(
				() => error("unauthenticated", 4401, "auth_timeout"),
				options.authTimeout ?? 5000,
			);
			let heartbeat: NodeJS.Timeout, deadline: NodeJS.Timeout;
			ws.on("error", () => ws.terminate());
			ws.once("close", () => {
				clearTimeout(authTimer);
				clearInterval(heartbeat);
				clearTimeout(deadline);
				if (live.get(id) === replace) live.delete(id);
			});
			async function handle(raw: string) {
				let data: unknown;
				try {
					data = parse(raw);
				} catch {
					return error("bad_request", 4400, "malformed_frame");
				}
				if (
					!token &&
					(!data ||
						typeof data !== "object" ||
						!("type" in data) ||
						data.type !== "auth")
				)
					return error("unauthenticated", 4401, "auth_required");
				if (!validate(data)) {
					if (
						!token &&
						data &&
						typeof data === "object" &&
						"protocol_version" in data &&
						data.protocol_version !== 2
					)
						return error("bad_request", 4406, "unsupported_version");
					return error(
						"validation_failed",
						token ? undefined : 4400,
						"malformed_frame",
					);
				}
				const frame = data;
				if (Date.now() - interval >= 1000) {
					interval = Date.now();
					commands = 0;
					chunks = 0;
				}
				if (frame.type === "audio_utterance" ? ++chunks > 50 : ++commands > 10)
					return error("rate_limited", 4429);
				if (frame.type === "ping")
					return send({ type: "pong", nonce: frame.nonce });
				if (frame.type === "pong") {
					if (nonce === frame.nonce) clearTimeout(deadline);
					return;
				}
				const account = await access(
					frame.type === "auth" ? frame.token : token,
				).catch(() => null);
				if (!account) return error("unauthenticated", 4401, "auth_required");
				if (frame.type === "auth") {
					if (token && frame.session_id !== id)
						return error("bad_request", 4400, "malformed_frame");
					const session = frame.session_id
						? await findSession(pool, frame.session_id, account.id)
						: await createSession(pool, account.id);
					if (!session) return error("not_found", 4404);
					if (ws.readyState !== WebSocket.OPEN) return;
					clearTimeout(authTimer);
					token = frame.token;
					id = session.id;
					if (live.get(id) !== replace) live.get(id)?.();
					live.set(id, replace);
					clearInterval(heartbeat);
					clearTimeout(deadline);
					heartbeat = setInterval(async () => {
						if (!(await access(token).catch(() => null)))
							return error("unauthenticated", 4401);
						nonce = randomUUID();
						send({ type: "ping", nonce });
						deadline = setTimeout(
							() => error("unauthenticated", 4408, "heartbeat_timeout"),
							10000,
						);
					}, 20000);
					const last = session.last_event_id;
					let cursor = frame.last_event_id ?? last;
					const resumed =
						frame.last_event_id !== undefined &&
						cursor <= last &&
						last - cursor <= 2000;
					send({
						type: "auth_ok",
						connection_id,
						session_id: id,
						user_id: account.id,
						last_event_id: last,
						resumed,
						heartbeat_interval_ms: 20000,
						voice_mode: session.voice_mode ?? false,
					});
					if (!resumed && frame.last_event_id !== undefined) {
						error("bad_request", undefined, "resume_unavailable");
						cursor = last;
					}
					async function replay(end: number) {
						let count = 0;
						while (cursor < end && ws.readyState === WebSocket.OPEN) {
							const rows = await history(pool, id, cursor, end);
							if (!rows.length) break;
							for (const { response } of rows) {
								cursor = response.event_id;
								if (
									response.type === "failed" ||
									response.type === "audio_chunk"
								)
									continue;
								send(response);
								count++;
							}
						}
						cursor = end;
						return count;
					}
					if (resumed)
						send({
							type: "resume_complete",
							replayed: await replay(last),
							last_event_id: last,
						});
					// An interrupted transport does not cancel the accepted upstream request.
					await pending.get(id);
					const current = await findSession(pool, id, account.id);
					if (current) await replay(current.last_event_id);
					return;
				}
				if (live.get(id) !== replace) return;
				const key = frame.client_message_id;
				const ack = (status: string) =>
					send({ type: "ack", client_message_id: key, status });
				if (
					(frame.type === "audio_utterance" ||
						(frame.type === "voice_mode" && frame.enabled)) &&
					account.plan !== "pro"
				)
					return error("plan_required", undefined, undefined, key);
				if (frame.type === "voice_mode") {
					const result = await setVoice(
						pool,
						id,
						account.id,
						key,
						frame.enabled,
						frame.voice,
						frame.barge_in,
					);
					if (result === "conflict")
						return error("idempotency_key_reused", undefined, undefined, key);
					if (result === "duplicate") return ack("duplicate");
					ack("accepted");
					send(result);
					return;
				}
				if (!llm)
					return error("upstream_unavailable", undefined, undefined, key);
				let turn: Turn, utterance: string | undefined;
				if (frame.type === "audio_utterance") {
					try {
						const audio = bytes.push(frame);
						if (!audio) return;
						bytes = new AudioBuffer();
						turn = { type: "voice", client_message_id: key, audio };
						utterance = frame.utterance_id;
					} catch {
						bytes = new AudioBuffer();
						return error("validation_failed", undefined, undefined, key);
					}
				} else turn = frame;
				const result = await reserve(
					pool,
					id,
					account.id,
					turn,
					account.plan === "pro" ? limits.pro : limits.free,
					account.plan === "pro"
						? undefined
						: { service: llm, requestId: request_id, trace },
					{
						utterance,
						userMessage:
							turn.type === "text"
								? {
										id: randomUUID(),
										session_id: id,
										client_message_id: key,
										role: "user",
										parts: [{ type: "text", text: turn.text }],
										created_at: new Date().toISOString(),
									}
								: undefined,
					},
				);
				if (result === "UNAVAILABLE")
					return error("upstream_unavailable", undefined, undefined, key);
				if (typeof result === "object") return ack("duplicate");
				if (result !== "OK")
					return error(
						result === "CONFLICT"
							? "idempotency_key_reused"
							: result === "QUOTA"
								? "quota_exceeded"
								: "invalid_state",
						undefined,
						result === "BUSY" ? "session_busy" : undefined,
						key,
					);
				ack("accepted");
				const work = streamTurn(
					pool,
					llm,
					account.id,
					id,
					turn,
					utterance,
					request_id,
					AbortSignal.timeout(120000),
					send,
					trace,
				);
				pending.set(id, work);
				try {
					await work;
				} finally {
					pending.delete(id);
				}
			}
			ws.on("message", (data, binary) => {
				if (binary) return error("bad_request", 4400, "malformed_frame");
				if (++queued > 64) return error("rate_limited", 4429);
				const raw = data.toString();
				if (token && nonce) {
					try {
						const p = parse(raw);
						if (validate(p) && p.type === "pong" && p.nonce === nonce) {
							clearTimeout(deadline);
							queued--;
							return;
						}
					} catch {}
				}
				if (draining) return;
				const work: Promise<void> = chain
					.then(async () => {
						if (!draining && ws.readyState === WebSocket.OPEN)
							await handle(raw);
					})
					.catch(() => error("internal_error", 4500))
					.finally(() => {
						commandsInFlight.delete(work);
						queued--;
					});
				commandsInFlight.add(work);
				chain = work;
			});
		});
	});
}
