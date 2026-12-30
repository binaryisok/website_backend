import { on } from "node:events";
import WebSocket from "ws";
import {
	type Answer,
	type Turn,
	validAnswer,
	parse,
} from "../tutor/protocol.js";
import { sign, type Service } from "./services.js";
import { type Trace, traceHeaders } from "../trace-context.js";
export async function* ask(
	service: Service,
	owner: string,
	id: string,
	turn: Turn,
	signal: AbortSignal,
	request_id: string,
	trace?: Trace,
): AsyncGenerator<Answer> {
	signal.throwIfAborted();
	const path = "/internal/v2/tutor";
	const ws = new WebSocket(new URL(path, service.url), {
		maxPayload: 1100000,
		handshakeTimeout: 5000,
		headers: {
			...sign(service.secret, "GET", path, "", owner),
			"x-request-id": request_id,
			...traceHeaders(trace),
		},
	});
	const stop = () => ws.terminate();
	ws.on("error", stop);
	signal.addEventListener("abort", stop, { once: true });
	let timer = setTimeout(stop, 10000);
	ws.once("open", () =>
		ws.send(
			JSON.stringify({
				type: "auth",
				version: 2,
				conversation_id: `${id}:${turn.client_message_id}`,
			}),
		),
	);
	let ready = false;
	let remaining = 16000000;
	let last = 0;
	try {
		for await (const [raw, binary] of on(ws, "message", {
			close: ["close"],
			highWaterMark: 8,
			lowWaterMark: 2,
		})) {
			signal.throwIfAborted();
			remaining -= raw.length;
			if (binary || remaining < 0) throw Error();
			const frame = parse(raw.toString()) as Record<string, unknown>;
			if (frame.type === "ping") {
				ws.send(JSON.stringify({ type: "pong" }));
				continue;
			}
			clearTimeout(timer);
			timer = setTimeout(stop, 30000);
			if (!ready) {
				if (frame.type !== "ready" || frame.version !== 2) throw Error();
				ready = true;
				console.info(JSON.stringify({ request_id, event: "tutor.ready" }));
				ws.send(JSON.stringify(turn));
				continue;
			}
			if (
				frame.client_message_id !== turn.client_message_id ||
				typeof frame.event_id !== "number" ||
				!Number.isSafeInteger(frame.event_id) ||
				frame.event_id <= last
			)
				throw Error();
			last = frame.event_id;
			if (frame.type === "done") {
				yield { type: "done" };
				return;
			}
			const chunk = { type: frame.type, data: frame.data };
			if (!validAnswer(chunk)) throw Error();
			yield chunk;
		}
		throw Error("Disconnected");
	} finally {
		clearTimeout(timer);
		signal.removeEventListener("abort", stop);
		ws.terminate();
	}
}
