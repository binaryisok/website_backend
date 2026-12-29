import { Type as T } from "@sinclair/typebox";
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { fault } from "./errors.js";

// Public dependency summary. Each component reports one closed state and
// nothing else: no URLs, hosts, versions, timings or error text.
const oneOf = <V extends string>(values: readonly V[], description?: string) =>
	T.Unsafe<V>({ type: "string", enum: [...values], description });
const optional = oneOf(
	["ok", "down", "not_configured"] as const,
	"not_configured when this deployment does not use the dependency.",
);
export const statusSchema = T.Object(
	{
		status: oneOf(
			["ok", "degraded", "down"] as const,
			"down when the database is unavailable, degraded when a configured optional dependency is down, ok otherwise.",
		),
		checked_at: T.String({
			format: "date-time",
			description: "When the cached checks ran.",
		}),
		components: T.Object(
			{
				database: oneOf(["ok", "down"] as const),
				tutor: optional,
				renderer: optional,
			},
			{ additionalProperties: false },
		),
	},
	{ additionalProperties: false },
);
type Component = "ok" | "down" | "not_configured";
type Report = {
	status: "ok" | "degraded" | "down";
	checked_at: string;
	components: {
		database: "ok" | "down";
		tutor: Component;
		renderer: Component;
	};
};
export type StatusOptions = {
	pool: Pool;
	migrations: string[];
	llm?: { url: string };
	pdf?: { url: string };
	limit?: number;
	cacheMs?: number;
};

// Fixed one-minute window per client IP. The IP map is bounded.
export function statusBudget(limit: number) {
	const buckets = new Map<string, number>();
	let reset = 0;
	return (ip: string, now = Date.now()) => {
		if (now >= reset) {
			buckets.clear();
			reset = now + 60000;
		}
		const used = buckets.get(ip) ?? 0;
		const retry = Math.max(1, Math.ceil((reset - now) / 1000));
		if (used >= limit || (!used && buckets.size >= 10000))
			return { allowed: false, retry };
		buckets.set(ip, used + 1);
		return { allowed: true, retry };
	};
}

async function reachable(base: string, path: string): Promise<Component> {
	try {
		const response = await fetch(new URL(path, base), {
			signal: AbortSignal.timeout(2000),
			redirect: "error",
		});
		await response.body?.cancel();
		return response.ok ? "ok" : "down";
	} catch {
		return "down";
	}
}

export function statusRoute(app: FastifyInstance, options: StatusOptions) {
	const { pool, migrations, llm, pdf } = options;
	const allow = statusBudget(options.limit ?? 30);
	const cacheMs = options.cacheMs ?? 5000;
	async function database(): Promise<"ok" | "down"> {
		try {
			const query = {
				text: "SELECT name FROM migrations WHERE name = ANY($1::text[])",
				values: [migrations],
				query_timeout: 2000,
			};
			const result = await pool.query(query);
			return result.rowCount === migrations.length ? "ok" : "down";
		} catch {
			return "down";
		}
	}
	async function check(): Promise<Report> {
		const [db, tutor, renderer] = await Promise.all([
			database(),
			llm ? reachable(llm.url, "/v1/health") : "not_configured",
			pdf ? reachable(pdf.url, "/ready") : "not_configured",
		] as const);
		return {
			status:
				db === "down"
					? "down"
					: tutor === "down" || renderer === "down"
						? "degraded"
						: "ok",
			checked_at: new Date().toISOString(),
			components: { database: db, tutor, renderer },
		};
	}
	// One probe round per cache window, shared by concurrent callers, so the
	// public endpoint cannot multiply load on the dependencies.
	let cached: { at: number; report: Promise<Report> } | undefined;
	app.get(
		"/v1/status",
		{
			schema: {
				operationId: "getStatus",
				description:
					"Public dependency health for status pages. Results are cached for a few seconds. Limited to 30 requests per minute per client; excess requests get 429 with Retry-After.",
				response: { 200: statusSchema, 429: { $ref: "ApiError#" } },
			},
		},
		async (req, reply) => {
			const budget = allow(req.ip);
			if (!budget.allowed) {
				reply.header("Retry-After", String(budget.retry));
				throw fault(429, "CONFLICT", "Too many status requests");
			}
			const now = Date.now();
			if (!cached || now - cached.at >= cacheMs)
				cached = { at: now, report: check() };
			reply.header("Cache-Control", "no-cache");
			return cached.report;
		},
	);
}
