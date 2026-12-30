import type { FastifyReply, FastifyRequest } from "fastify";
import type { Pool } from "pg";

// Structured audit lines for account deletion, account export, admin reads
// and admin job actions.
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
	"admin.job_retried",
	"admin.job_cancelled",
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
		// Set by routes whose id path parameter is not an account.
		auditTarget?: string | null;
		auditJob?: AuditJob;
		// Jobs a bulk cancel ended, set by cancelAdminAccountJobs.
		auditJobs?: CancelledJob[];
	}
}

// One job a bulk cancel ended.
export type CancelledJob = Omit<AuditJob, "changed"> & { id: string };

// What an admin job action found and did, set by the route handler.
export type AuditJob = {
	account_id: string;
	kind: string;
	previous_status: string;
	previous_failure_reason: string | null;
	failures: number;
	changed: boolean;
};

const uuidPattern =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const asUuid = (value: unknown) =>
	typeof value === "string" && uuidPattern.test(value) ? value : null;

function outcomeOf(status: number): AuditEvent["outcome"] {
	if (status < 400) return "succeeded";
	if (status === 401) return "unauthenticated";
	if (status === 403) return "denied";
	if (status < 500) return "rejected";
	return "failed";
}

// Route-level onResponse hook for the admin read routes. It records every
// attempt, including 401 and 403, after the response is sent. With
// idIsAccount false the id path parameter names a job: the target is the
// job's account once found, and the job ID goes into the details.
export const auditAdminRead =
	(pool: Pool, idIsAccount = true) =>
	async (request: FastifyRequest, reply: FastifyReply) => {
		const params = (request.params ?? {}) as Record<string, unknown>;
		const query = (request.query ?? {}) as Record<string, unknown>;
		const target = idIsAccount
			? (params.id ?? query.account_id ?? query.target_account_id)
			: (request.auditTarget ?? null);
		const outcome = outcomeOf(reply.statusCode);
		await audit(pool, {
			event: "admin.read",
			outcome,
			request_id: request.id,
			actor_type: "account",
			actor_id: request.accountId,
			target_account_id: asUuid(target),
			method: request.method,
			route: request.routeOptions.url ?? null,
			details: {
				operation: request.routeOptions.schema?.operationId ?? null,
				status: reply.statusCode,
				parameters: Object.keys(query).sort(),
				items: outcome === "succeeded" ? (request.auditItems ?? null) : null,
				...(idIsAccount ? {} : { job_id: asUuid(params.id) }),
			},
		});
	};

// Route-level onResponse hook for the admin job actions. Every attempt writes
// one line, including 401, 403, 404 and 409. A repeated action that found
// nothing to do is "unchanged".
export const auditAdminJobAction =
	(pool: Pool, event: "admin.job_retried" | "admin.job_cancelled") =>
	async (request: FastifyRequest, reply: FastifyReply) => {
		const params = (request.params ?? {}) as Record<string, unknown>;
		const job = request.auditJob;
		let outcome = outcomeOf(reply.statusCode);
		if (outcome === "succeeded" && job && !job.changed) outcome = "unchanged";
		await audit(pool, {
			event,
			outcome,
			request_id: request.id,
			actor_type: "account",
			actor_id: request.accountId,
			target_account_id: job?.account_id ?? null,
			method: request.method,
			route: request.routeOptions.url ?? null,
			details: {
				operation: request.routeOptions.schema?.operationId ?? null,
				status: reply.statusCode,
				job_id: asUuid(params.id),
				kind: job?.kind ?? null,
				previous_status: job?.previous_status ?? null,
				previous_failure_reason: job?.previous_failure_reason ?? null,
				failures: job?.failures ?? null,
			},
		});
	};

// Route-level onResponse hook for the per-account bulk cancel. Each cancelled
// job writes its own admin.job_cancelled line, the same details as a single
// cancel. A request that cancelled nothing (200 with no jobs, or 400, 401,
// 403 and 404) writes one line with a null job_id, so every attempt is kept.
export const auditAdminAccountJobsCancel =
	(pool: Pool) => async (request: FastifyRequest, reply: FastifyReply) => {
		const jobs = reply.statusCode < 400 ? (request.auditJobs ?? []) : [];
		const entry = (
			outcome: AuditEvent["outcome"],
			target: string | null,
			job?: CancelledJob,
		): AuditEvent => ({
			event: "admin.job_cancelled",
			outcome,
			request_id: request.id,
			actor_type: "account",
			actor_id: request.accountId,
			target_account_id: target,
			method: request.method,
			route: request.routeOptions.url ?? null,
			details: {
				operation: request.routeOptions.schema?.operationId ?? null,
				status: reply.statusCode,
				job_id: asUuid(job?.id),
				kind: job?.kind ?? null,
				previous_status: job?.previous_status ?? null,
				previous_failure_reason: job?.previous_failure_reason ?? null,
				failures: job?.failures ?? null,
			},
		});
		for (const job of jobs)
			await audit(pool, entry("succeeded", job.account_id, job));
		if (jobs.length) return;
		let outcome = outcomeOf(reply.statusCode);
		if (outcome === "succeeded") outcome = "unchanged";
		await audit(pool, entry(outcome, request.auditTarget ?? null));
	};
