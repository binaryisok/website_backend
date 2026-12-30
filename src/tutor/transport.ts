import { frontend, path } from "./v2.js";
import { requestId } from "../request-id.js";
import { traceContext } from "../trace-context.js";
import type { FastifyInstance } from "fastify";
import { WebSocketServer, WebSocket } from "ws";
import { session, type Options } from "./session.js";
import { Conversations } from "./resume.js";
export function gateway(app: FastifyInstance, options: Options) {
	frontend(app, options);
	const sockets = new WebSocketServer({ noServer: true, maxPayload: 2600000 });
	sockets.on("headers", (headers, req) => {
		const id = requestId(req.headers["x-request-id"]);
		req.headers["x-request-id"] = id;
		headers.push(`x-request-id: ${id}`);
	});
	const pending = new Set<Promise<void>>();
	let draining = false;
	// Turns outlive their socket; shutdown stops them after the drain grace.
	const conversations = new Conversations();
	const shutdown = new AbortController();
	app.get(
		"/v1/tutor",
		{
			schema: {
				description:
					"WebSocket upgrade. Send auth first. See contracts/tutor for JSON frames.",
				response: {
					426: { $ref: "ApiError#" },
					101: { description: "Switching Protocols", type: "null" },
				},
			},
		},
		async (_req, reply) =>
			reply.code(426).send({
				code: "BAD_REQUEST",
				message: "WebSocket required",
				details: {},
				request_id: _req.id,
			}),
	);
	app.server.on("upgrade", (req, socket, head) => {
		const started = performance.now();
		if (req.url === path) return;
		if (draining || req.url !== "/v1/tutor") return socket.destroy();
		sockets.handleUpgrade(req, socket, head, (ws) => {
			const request_id = requestId(req.headers["x-request-id"]);
			const trace = traceContext(req.headers);
			console.info(
				JSON.stringify({
					request_id,
					trace_id: trace.trace_id,
					account_id: null,
					method: "GET",
					route: "/v1/tutor",
					status: 101,
					duration_ms: performance.now() - started,
				}),
			);
			const controller = new AbortController();
			function close(code: number) {
				controller.abort();
				ws.close(code);
				setTimeout(() => ws.terminate(), 500).unref();
			}
			const timer = setTimeout(() => close(4401), options.authTimeout ?? 5000);
			ws.on("error", () => ws.terminate());
			ws.once("close", () => {
				clearTimeout(timer);
				controller.abort();
			});
			const handle = session(
				options,
				(frame) =>
					new Promise<void>((resolve, reject) => {
						if (ws.readyState !== WebSocket.OPEN || ws.bufferedAmount > 512000)
							return reject(Error());
						ws.send(JSON.stringify(frame), (err) =>
							err ? reject(err) : resolve(),
						);
					}),
				close,
				controller.signal,
				request_id,
				trace,
				{ conversations, shutdown: shutdown.signal },
			);
			let chain = Promise.resolve(),
				queued = 0;
			ws.on("message", (data, binary) => {
				if (draining || controller.signal.aborted) return;
				if (binary || ++queued > 8) return close(binary ? 4400 : 1013);
				const work = chain
					.then(async () => {
						if (!controller.signal.aborted)
							await handle(data.toString(), () => clearTimeout(timer));
					})
					.catch(() => close(1011))
					.finally(() => {
						queued--;
						pending.delete(work);
					});
				pending.add(work);
				chain = work;
			});
		});
	});
	app.addHook("preClose", async () => {
		draining = true;
		for (const ws of sockets.clients)
			ws.send(JSON.stringify({ type: "drain" }));
		const timer = setTimeout(() => {
			shutdown.abort();
			for (const ws of sockets.clients) ws.terminate();
		}, 3000);
		await Promise.all(pending);
		clearTimeout(timer);
		for (const ws of sockets.clients) {
			ws.close(1012);
			setTimeout(() => ws.terminate(), 500).unref();
		}
	});
}
export type { Options } from "./session.js";
