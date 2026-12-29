import type { FastifyReply, FastifyRequest } from "fastify";

// Structured audit lines for account deletion, account export and admin reads.
// Each line is one JSON object on stdout with "log":"audit", validated by
// contracts/audit/event.json. Lines carry UUIDs, route templates and query
// parameter names only: never emails, filter values, tokens or content.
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

export function audit(entry: AuditEvent) {
	const { event, outcome, ...rest } = entry;
	console.info(
		JSON.stringify({
			log: "audit",
			event,
			outcome,
			occurred_at: new Date().toISOString(),
			...rest,
		}),
	);
}

// The request's own account acting on itself.
export function auditSelf(
	request: FastifyRequest,
	event: AuditEvent["event"],
	outcome: AuditEvent["outcome"],
	details: Record<string, unknown> = {},
) {
	audit({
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
export async function auditAdminRead(
	request: FastifyRequest,
	reply: FastifyReply,
) {
	const params = (request.params ?? {}) as Record<string, unknown>;
	const query = (request.query ?? {}) as Record<string, unknown>;
	const target = params.id ?? query.account_id;
	const outcome = outcomeOf(reply.statusCode);
	audit({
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
}
