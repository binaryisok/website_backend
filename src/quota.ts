import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { dailyLimits } from "./usage.js";

// Per-plan quota headers on every response to a bearer-authenticated operation,
// so clients can show remaining usage without polling GET /v1/usage.
type Header = {
	type: "string" | "integer";
	enum?: string[];
	minimum?: number;
	description: string;
};
export const quotaHeaders: Record<string, Header> = {
	"X-Quota-Plan": {
		type: "string",
		enum: ["free", "pro"],
		description:
			"Plan of the signed-in account, read from the accounts table. The X-Quota headers are sent on responses to bearer operations once the access token is accepted, and are absent on 401.",
	},
	"X-Quota-Tutor-Turns-Limit": {
		type: "integer",
		minimum: 0,
		description: "Daily tutor turn limit for the plan (text and voice).",
	},
	"X-Quota-Tutor-Turns-Remaining": {
		type: "integer",
		minimum: 0,
		description: "Tutor turns left today after this request, never below zero.",
	},
	"X-Quota-Tutor-Turns-Reset": {
		type: "integer",
		minimum: 0,
		description:
			"Next midnight UTC in Unix seconds, when the daily tutor turn count resets.",
	},
};

type Limits = { free: number; pro: number };
type Spec = {
	paths?: Record<string, Record<string, Operation>>;
	components?: { headers?: Record<string, unknown> };
};
type Operation = {
	security?: Record<string, unknown>[];
	responses?: Record<string, { headers?: Record<string, unknown> }>;
};

const bearer = (security: unknown) =>
	Array.isArray(security) &&
	security.some((entry) => entry && "bearerAuth" in entry);

export function quotaComponents() {
	return Object.fromEntries(
		Object.entries(quotaHeaders).map(([name, { description, ...schema }]) => [
			name,
			{ description, schema },
		]),
	);
}

// Reference the quota headers from every non-401 response of bearer operations.
export function documentQuota<T>(openapi: T): T {
	const spec = openapi as Spec;
	for (const path of Object.values(spec.paths ?? {}))
		for (const operation of Object.values(path)) {
			if (!bearer(operation.security)) continue;
			for (const [status, response] of Object.entries(
				operation.responses ?? {},
			)) {
				if (status === "401") continue;
				response.headers = {
					...response.headers,
					...Object.fromEntries(
						Object.keys(quotaHeaders).map((name) => [
							name,
							{ $ref: `#/components/headers/${name}` },
						]),
					),
				};
			}
		}
	return openapi;
}

export function quota(
	app: FastifyInstance,
	pool: Pool,
	limits: Limits = dailyLimits,
) {
	app.addHook("onSend", async (req, reply, payload) => {
		if (!req.accountId || !bearer(req.routeOptions.schema?.security))
			return payload;
		try {
			const query = {
				text: `SELECT a.plan,coalesce(u.turns,0) AS turns,
extract(epoch FROM (((now() AT TIME ZONE 'UTC')::date+1)::timestamp AT TIME ZONE 'UTC'))::bigint AS reset
FROM accounts a LEFT JOIN tutor_usage u ON u.account_id=a.id AND u.day=(now() AT TIME ZONE 'UTC')::date
WHERE a.id=$1`,
				values: [req.accountId],
				query_timeout: 1000,
			};
			const {
				rows: [row],
			} = await pool.query<{
				plan: "free" | "pro";
				turns: number;
				reset: string;
			}>(query);
			if (!row) return payload;
			const limit = row.plan === "pro" ? limits.pro : limits.free;
			reply.header("X-Quota-Plan", row.plan);
			reply.header("X-Quota-Tutor-Turns-Limit", String(limit));
			reply.header(
				"X-Quota-Tutor-Turns-Remaining",
				String(Math.max(0, limit - row.turns)),
			);
			reply.header("X-Quota-Tutor-Turns-Reset", row.reset);
		} catch {
			// Quota headers are advisory; never fail the response over them.
		}
		return payload;
	});
}
