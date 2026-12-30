import { dailyLimits } from "../usage.js";
import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { ask } from "../clients/tutor.js";
import type { Service } from "../clients/services.js";
import type { Trace } from "../trace-context.js";
import { openConversation, history, reserve, record } from "./persistence.js";
import { validClient, parse, type Server } from "./protocol.js";
export type Options = {
	pool: Pool;
	access: (token: string) => Promise<{ id: string; plan: string }>;
	llm?: Service;
	authTimeout?: number;
	// jee-tutor.v2 liveness; tests shorten them, idleTimeout comes from the environment.
	heartbeatInterval?: number;
	pongTimeout?: number;
	idleTimeout?: number;
	limits?: { free: number; pro: number };
};
export function session(
	options: Options,
	send: (frame: Server) => Promise<void>,
	close: (code: number) => void,
	signal: AbortSignal,
	request_id: string = randomUUID(),
	trace?: Trace,
) {
	const { pool, access, llm, limits = dailyLimits } = options;
	let token = "",
		id = "";
	async function error(
		code: Extract<Server, { type: "error" }>["code"],
		status?: number,
	) {
		await send({
			type: "error",
			code,
			message: code,
			details: {},
			request_id,
		});
		if (status) close(status);
	}
	return async (raw: string, authenticated: () => void) => {
		let frame: unknown;
		try {
			frame = parse(raw);
		} catch {
			return error("BAD_REQUEST", 4400);
		}
		if (!validClient(frame)) return error("BAD_REQUEST", 4400);
		if (!token && frame.type !== "auth") return error("UNAUTHORIZED", 4401);
		if (token && frame.type === "auth") return error("BAD_REQUEST", 4400);
		if (frame.type === "auth") token = frame.access_token;
		const account = await access(token).catch(() => null);
		if (!account) return error("UNAUTHORIZED", 4401);
		signal.throwIfAborted();
		if (frame.type === "auth") {
			id = frame.conversation_id;
			let cursor = frame.last_event_id ?? 0;
			const last = await openConversation(pool, id, account.id, cursor);
			if (last === undefined) return error("UNAUTHORIZED", 4401);
			authenticated();
			await send({ type: "ready", conversation_id: id });
			while (cursor < last) {
				const rows = await history(pool, id, cursor, last);
				if (!rows.length) break;
				for (const { response } of rows) {
					await send(response);
					cursor = response.event_id;
				}
			}
			return;
		}
		if (!llm) return error("INTERNAL_ERROR", 1011);
		const result = await reserve(
			pool,
			id,
			account.id,
			frame,
			account.plan === "pro" ? limits.pro : limits.free,
			account.plan === "pro"
				? undefined
				: { service: llm, requestId: request_id, trace },
		);
		if (result === "UNAVAILABLE") return error("INTERNAL_ERROR");
		if (typeof result === "object") return send(result.event);
		if (result !== "OK") return error(result);
		try {
			for await (const answer of ask(
				llm,
				account.id,
				id,
				frame,
				signal,
				request_id,
				trace,
			)) {
				await send(await record(pool, id, frame.client_message_id, answer));
			}
		} catch {
			await send(
				await record(pool, id, frame.client_message_id, { type: "failed" }),
			);
		}
	};
}
