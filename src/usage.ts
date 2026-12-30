import { Type as T, type Static } from "@sinclair/typebox";
import { Ajv } from "ajv";
import type { FastifyInstance } from "fastify";
import { authenticate } from "./auth.js";
import { read, sign, type Service } from "./clients/services.js";
import { fault } from "./errors.js";
import { type Trace, traceHeaders } from "./trace-context.js";
import type { Options } from "./tutor/session.js";

export const dailyLimits = { free: 20, pro: 200 };
const count = T.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
const minute = T.Object({
	requests: count,
	tokens: count,
	request_limit: count,
	token_limit: count,
	resets_at: count,
});
const valid = new Ajv().compile<Static<typeof minute>>(minute);

export async function readUsage(
	service: Service | undefined,
	owner: string,
	requestId: string,
	trace?: Trace,
) {
	const path = "/internal/v1/usage";
	try {
		if (!service) throw Error();
		const bytes = await read(
			await fetch(new URL(path, service.url), {
				redirect: "error",
				signal: AbortSignal.timeout(3000),
				headers: {
					...sign(service.secret, "GET", path, "", owner),
					"x-request-id": requestId,
					...traceHeaders(trace),
				},
			}),
		);
		const value: unknown = JSON.parse(bytes.toString());
		if (valid(value)) return value;
	} catch {
		/* Never expose provider diagnostics. */
	}
	throw fault(503, "INTERNAL_ERROR", "Usage unavailable");
}

export async function hasBudget(
	service: Service,
	owner: string,
	requestId: string,
	trace?: Trace,
) {
	const usage = await readUsage(service, owner, requestId, trace);
	return (
		usage.requests < usage.request_limit && usage.tokens < usage.token_limit
	);
}

export function usageRoute(
	app: FastifyInstance,
	{ pool, llm, limits = dailyLimits }: Omit<Options, "access">,
) {
	app.get(
		"/v1/usage",
		{
			schema: {
				operationId: "getAccountUsage",
				security: [{ bearerAuth: [] }],
				description:
					"Signed-in account's current minute model calls and tokens including reservations. resets_at is the next minute boundary in Unix seconds. Tutor turns reset daily at midnight UTC. Free accounts require available request and token budgets before new tutor turns and grading submissions.",
				response: {
					401: { $ref: "ApiError#" },
					503: { $ref: "ApiError#" },
					200: T.Object({
						...minute.properties,
						tutor_turns: count,
						tutor_turn_limit: count,
					}),
				},
			},
		},
		async (req, res) => {
			const account = await authenticate(req);
			const usage = await readUsage(llm, account, req.id, req.trace);
			const {
				rows: [row],
			} = await pool.query(
				`SELECT plan,coalesce(turns,0) AS turns FROM accounts a LEFT JOIN tutor_usage u ON u.account_id=a.id AND day=(now() AT TIME ZONE 'UTC')::date WHERE a.id=$1`,
				[account],
			);
			res.header("Cache-Control", "private, no-store");
			return {
				...usage,
				tutor_turns: row.turns,
				tutor_turn_limit: row.plan === "pro" ? limits.pro : limits.free,
			};
		},
	);
}
