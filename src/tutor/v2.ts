import { dailyLimits } from "../usage.js";
import { randomUUID } from "node:crypto";
import { WebSocketServer, WebSocket } from "ws";
import type { FastifyInstance } from "fastify";
import { requestId } from "../request-id.js";
import { traceContext } from "../trace-context.js";
import type { Options } from "./session.js";
import { parse, type Turn } from "./protocol.js";
import { reserve } from "./persistence.js";
import { quotaReason, readQuota } from "../quota.js";
import { findSession, createSession, setVoice } from "./v2-store.js";
import { AudioBuffer, validate, type Input } from "./v2-input.js";
import { streamTurn } from "./v2-turn.js";
import { covered, Feed, replay, Sessions } from "./v2-replay.js";
import {
	after,
	expiryWarning,
	heartbeatInterval,
	pongTimeout,
	tokenExpiry,
	tutorIdleTimeout,
	unauthorized,
} from "./v2-liveness.js";

export const protocol = "jee-tutor.v2";
export const path = "/v1/tutor/ws";
export const maxFrame = 262144;
export function frontend(app: FastifyInstance, options: Options) {
	const { pool, access, llm, limits = dailyLimits } = options;
	const every = options.heartbeatInterval ?? heartbeatInterval;
	const pongWait = options.pongTimeout ?? pongTimeout;
	const idleWait = options.idleTimeout ?? tutorIdleTimeout();
	const wss = new WebSocketServer({
		noServer: true,
		maxPayload: maxFrame,
		handleProtocols: () => protocol,
	});
	const live = new Map<string, () => void>();
	const pending = new Map<string, Promise<void>>();
	// Turn events go to whichever socket holds the session now.
	const sessions = new Sessions();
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
			let detach = () => {};
			// The account whose access token was last accepted on this socket.
			let owner = "",
				closing = false;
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
				reason = ws_code ?? code,
			) {
				if (closing) return;
				send({
					type: "error",
					fatal: !!status,
					ws_code,
					in_reply_to,
					error: { code, message: code, details: {}, request_id },
				});
				if (status) end(status, reason);
			}
			// Once the token is accepted, the close reason carries the plan quota,
			// except on 4401, matching the X-Quota headers that 401 responses omit.
			function end(status: number, cause: string) {
				if (closing) return;
				closing = true;
				const close = (reason: string) => {
					ws.close(status, reason);
					setTimeout(() => ws.terminate(), 500).unref();
				};
				if (!owner || status === 4401 || ws.readyState !== WebSocket.OPEN)
					return close(cause);
				void readQuota(pool, owner, limits).then((quota) =>
					close(quotaReason(cause, quota)),
				);
			}
			const replace = () => error("conflict", 4409, "replaced");
			const authTimer = setTimeout(
				() => error("unauthenticated", 4401, "auth_timeout"),
				options.authTimeout ?? 5000,
			);
			let heartbeat: NodeJS.Timeout | undefined,
				deadline: NodeJS.Timeout | undefined,
				idle: NodeJS.Timeout | undefined,
				warning: NodeJS.Timeout | undefined,
				expiry: NodeJS.Timeout | undefined,
				waiting = false,
				busy = 0;
			// A live but unused socket closes normally; a running turn keeps it open.
			function arm() {
				clearTimeout(idle);
				if (ws.readyState !== WebSocket.OPEN) return;
				idle = setTimeout(
					() => (busy ? arm() : end(1000, "idle_timeout")),
					idleWait,
				);
			}
			// Warn about 60 s before the access token expires so the client can
			// send auth again on this socket, then close 4401 token_expired.
			function watchExpiry() {
				clearTimeout(warning);
				clearTimeout(expiry);
				const exp = tokenExpiry(token);
				if (exp === undefined) return;
				warning = after(
					() => error("token_expired"),
					exp - Date.now() - expiryWarning,
				);
				expiry = after(() => error("token_expired", 4401), exp - Date.now());
			}
			function answered() {
				clearTimeout(deadline);
				waiting = false;
			}
			function limited(frame: Input) {
				if (Date.now() - interval >= 1000) {
					interval = Date.now();
					commands = 0;
					chunks = 0;
				}
				return frame.type === "audio_utterance"
					? ++chunks > 50
					: ++commands > 10;
			}
			ws.on("error", () => ws.terminate());
			ws.once("close", () => {
				clearTimeout(authTimer);
				clearInterval(heartbeat);
				for (const timer of [deadline, idle, warning, expiry])
					clearTimeout(timer);
				if (live.get(id) === replace) live.delete(id);
				detach();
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
				if (limited(frame)) return error("rate_limited", 4429);
				if (frame.type === "ping")
					return send({ type: "pong", nonce: frame.nonce });
				if (frame.type === "pong") {
					if (nonce === frame.nonce) answered();
					return;
				}
				busy++;
				try {
					return await command(frame);
				} finally {
					busy--;
					if (token) arm();
				}
			}
			async function command(frame: Exclude<Input, { type: "ping" | "pong" }>) {
				const account = await access(
					frame.type === "auth" ? frame.token : token,
				).catch(() => null);
				if (!account) return error("unauthenticated", 4401, "auth_required");
				owner = account.id;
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
					// Armed after auth_ok below: a token close to expiry would
					// otherwise warn before the client is told it is signed in.
					clearTimeout(warning);
					clearTimeout(expiry);
					clearInterval(heartbeat);
					clearTimeout(deadline);
					waiting = false;
					heartbeat = setInterval(async () => {
						// An unanswered ping keeps its deadline; a new one does not reset it.
						if (!waiting) {
							waiting = true;
							nonce = randomUUID();
							send({ type: "ping", nonce });
							deadline = setTimeout(
								() => error("unauthenticated", 4408, "heartbeat_timeout"),
								pongWait,
							);
						}
						// Logout, password change or deletion ends the server session.
						// A database error is not a reason to drop the socket.
						const checked = token;
						const failure = await access(checked).then(
							() => undefined,
							(err: unknown) => err,
						);
						if (!unauthorized(failure) || checked !== token) return;
						if ((tokenExpiry(checked) ?? Infinity) <= Date.now())
							return error("token_expired", 4401);
						error(
							"unauthenticated",
							4401,
							undefined,
							undefined,
							"session_revoked",
						);
					}, every);
					// Hold live events from here, then read the position, so every
					// later event is either replayed or delivered, once.
					detach();
					const feed = new Feed(send);
					detach = sessions.attach(id, feed);
					const last =
						(await findSession(pool, id, account.id))?.last_event_id ??
						session.last_event_id;
					const requested = frame.last_event_id;
					const resumed =
						requested !== undefined &&
						(await covered(pool, id, requested, last));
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
					watchExpiry();
					if (!resumed && requested !== undefined)
						error("bad_request", undefined, "resume_unavailable");
					const replayed = await replay(
						pool,
						id,
						resumed ? requested : last,
						last,
						send,
						() => ws.readyState === WebSocket.OPEN,
					);
					if (resumed)
						send({ type: "resume_complete", replayed, last_event_id: last });
					feed.live(last);
					// An interrupted transport does not cancel the accepted upstream
					// request; its events reach this socket live. Later commands wait.
					await pending.get(id);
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
					sessions.publish(id, result);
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
				const session = id;
				const work = streamTurn(
					pool,
					llm,
					account.id,
					id,
					turn,
					utterance,
					request_id,
					AbortSignal.timeout(120000),
					(event) => sessions.publish(session, event),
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
				if (closing) return;
				if (binary) return error("bad_request", 4400, "malformed_frame");
				if (++queued > 64) return error("rate_limited", 4429);
				const raw = data.toString();
				// Heartbeats skip the turn queue, so a long turn cannot delay them.
				if (token) {
					let p: unknown;
					try {
						p = parse(raw);
					} catch {}
					if (validate(p) && (p.type === "ping" || p.type === "pong")) {
						queued--;
						if (p.type === "ping")
							return limited(p)
								? error("rate_limited", 4429)
								: send({ type: "pong", nonce: p.nonce });
						if (p.nonce === nonce) answered();
						return;
					}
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
