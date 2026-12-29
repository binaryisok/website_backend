import type { FastifyReply, FastifyRequest } from "fastify";
import type { Pool } from "pg";

// Structured audit lines for account deletion, account export and admin reads.
// Each line is one JSON object on stdout with "log":"audit", validated by
// contracts/audit/event.json, and the same fields as one audit_log row
// (migrations/015_audit_log.sql) read by GET /v1/admin/audit. Lines carry
// UUIDs, route templates and query parameter names only: never emails,
// filter values, tokens or content.
export const auditEvents = [
	"account.export",
	"account.deletion_requested",
	"account.restored",
	"account.purged",
	"admin.read",
] as const;
export const auditOutcomes = [
	"succeeded",
	"unchanged",
	"failed",
	"rejected",
	"denied",
	"unauthenticated",
] as const;

export type AuditEvent = {
	event: (typeof auditEvents)[number];
	outcome: (typeof auditOutcomes)[number];
	request_id: string;
	// "system" for workers. An account actor is null when unauthenticated.
	actor_type: "account" | "system";
	actor_id: string | null;
	target_account_id: string | null;
	method: string | null;
	route: string | null;
	details: Record<string, unknown>;
};

// The stdout line is written first and synchronously. The row insert never
// throws: the audited action has already happened, so a failed insert is
// reported on stderr with the request ID and the line stays the record.
export async function audit(pool: Pool, entry: AuditEvent) {
	const { event, outcome, ...rest } = entry;
	const occurred_at = new Date().toISOString();
	console.info(
		JSON.stringify({ log: "audit", event, outcome, occurred_at, ...rest }),
	);
	try {
		await pool.query(
			`INSERT INTO audit_log(occurred_at,event,outcome,request_id,actor_type,actor_id,target_account_id,method,route,details)
 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
			[
				occurred_at,
				event,
				outcome,
				rest.request_id,
				rest.actor_type,
				rest.actor_id,
				rest.target_account_id,
				rest.method,
				rest.route,
				rest.details,
			],
		);
	} catch {
		console.error(
			JSON.stringify({
				log: "audit_write_failed",
				event,
				request_id: rest.request_id,
			}),
		);
	}
}

// The request's own account acting on itself.
export function auditSelf(
	pool: Pool,
	request: FastifyRequest,
	event: AuditEvent["event"],
	outcome: AuditEvent["outcome"],
	details: Record<string, unknown> = {},
) {
	return audit(pool, {
		event,
		outcome,
		request_id: request.id,
		actor_type: "account",
		actor_id: request.accountId,
		target_account_id: request.accountId,
		method: request.method,
		route: request.routeOptions.url ?? null,
		details,
	});
}

declare module "fastify" {
	interface FastifyRequest {
		auditItems?: number;
	}
}

function outcomeOf(status: number): AuditEvent["outcome"] {
	if (status < 400) return "succeeded";
	if (status === 401) return "unauthenticated";
	if (status === 403) return "denied";
	if (status < 500) return "rejected";
	return "failed";
}

// Route-level onResponse hook for the admin read routes. It records every
// attempt, including 401 and 403, after the response is sent.
export const auditAdminRead =
	(pool: Pool) => async (request: FastifyRequest, reply: FastifyReply) => {
		const params = (request.params ?? {}) as Record<string, unknown>;
		const query = (request.query ?? {}) as Record<string, unknown>;
		const target = params.id ?? query.account_id ?? query.target_account_id;
		const outcome = outcomeOf(reply.statusCode);
		await audit(pool, {
			event: "admin.read",
			outcome,
			request_id: request.id,
			actor_type: "account",
			actor_id: request.accountId,
			target_account_id:
				typeof target === "string" &&
				/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(
					target,
				)
					? target
					: null,
			method: request.method,
			route: request.routeOptions.url ?? null,
			details: {
				operation: request.routeOptions.schema?.operationId ?? null,
				status: reply.statusCode,
				parameters: Object.keys(query).sort(),
				items: outcome === "succeeded" ? (request.auditItems ?? null) : null,
			},
		});
	};
