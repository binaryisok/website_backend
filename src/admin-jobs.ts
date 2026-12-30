import { Type as T } from "@sinclair/typebox";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Pool } from "pg";
import { job, jobColumns } from "./admin.js";
import {
	auditAdminAccountJobsCancel,
	auditAdminJobAction,
	auditAdminRead,
} from "./audit.js";
import { requireAdmin } from "./auth.js";
import { fault } from "./errors.js";
import { cancel, cancelAccount, requeue } from "./queue.js";

// Admin job operations (ADM-2): inspect one job, requeue a failed job under
// the same ID, and cancel a queued or running job. Each route checks the role
// in PostgreSQL. Inspecting writes admin.read; retry and cancel write
// admin.job_retried and admin.job_cancelled for every attempt (src/audit.ts).
// Responses carry the admin job fields only, never payloads or results.
const tags = ["admin"];
const security = [{ bearerAuth: [] }];
const params = T.Object({ id: T.String({ format: "uuid" }) });
const errors = (...codes: number[]) =>
	Object.fromEntries(codes.map((code) => [code, { $ref: "ApiError#" }]));

type Params = { Params: { id: string } };

async function read(pool: Pool, id: string) {
	const {
		rows: [row],
	} = await pool.query(
		`SELECT ${jobColumns} FROM jobs j LEFT JOIN job_queue q ON q.job_id=j.id WHERE j.id=$1`,
		[id],
	);
	return row;
}

export function adminJobRoutes(app: FastifyInstance, pool: Pool) {
	app.get<Params>(
		"/v1/admin/jobs/:id",
		{
			onResponse: auditAdminRead(pool, false),
			schema: {
				operationId: "getAdminJob",
				tags,
				security,
				params,
				description:
					"Admin only. One job across accounts with its queue, lease and failure state, without the request payload or result.",
				response: { 200: job, ...errors(400, 401, 403, 404) },
			},
		},
		async (req, reply) => {
			await requireAdmin(req);
			const row = await read(pool, req.params.id);
			if (!row) throw fault(404, "NOT_FOUND", "Job not found");
			req.auditTarget = row.account_id;
			req.auditItems = 1;
			reply.header("Cache-Control", "private, no-store");
			return row;
		},
	);

	// Shared handler: run the action, and when it changed nothing tell an
	// idempotent repeat (200, unchanged) from a job in the wrong state (409).
	const action =
		(
			run: (req: FastifyRequest<Params>) => ReturnType<typeof cancel>,
			done: (row: { status: string; failure_reason: string | null }) => boolean,
			conflict: string,
		) =>
		async (req: FastifyRequest<Params>, reply: FastifyReply) => {
			await requireAdmin(req);
			const changed = await run(req);
			const row = await read(pool, req.params.id);
			if (!row) throw fault(404, "NOT_FOUND", "Job not found");
			req.auditJob = changed
				? { ...changed, changed: true }
				: {
						account_id: row.account_id,
						kind: row.kind,
						previous_status: row.status,
						previous_failure_reason: row.failure_reason,
						failures: row.failures,
						changed: false,
					};
			if (!changed && !done(row)) throw fault(409, "CONFLICT", conflict);
			reply.header("Cache-Control", "private, no-store");
			return row;
		};

	app.post<Params>(
		"/v1/admin/jobs/:id/retry",
		{
			onResponse: auditAdminJobAction(pool, "admin.job_retried"),
			schema: {
				operationId: "retryAdminJob",
				tags,
				security,
				params,
				description:
					"Admin only. Requeues a failed job under the same job ID with a fresh attempt budget, so downstream calls keep their idempotency key. A job that is already queued or running is returned unchanged. A succeeded job returns 409. The owner's admission limit is not checked. Writes an admin.job_retried audit entry.",
				response: { 200: job, ...errors(400, 401, 403, 404, 409) },
			},
		},
		action(
			(req) => requeue(pool, req.params.id, req.id, req.trace.traceparent),
			(row) => row.status === "queued" || row.status === "running",
			"Only a failed job can be retried",
		),
	);

	app.post<Params>(
		"/v1/admin/jobs/:id/cancel",
		{
			onResponse: auditAdminJobAction(pool, "admin.job_cancelled"),
			schema: {
				operationId: "cancelAdminJob",
				tags,
				security,
				params,
				description:
					"Admin only. Cancels a queued or running job. The job leaves the queue as failed with failure_reason cancelled, frees the owner's admission slot, and a worker still holding its lease can no longer complete it. A job already cancelled is returned unchanged. Any other finished job returns 409. Writes an admin.job_cancelled audit entry.",
				response: { 200: job, ...errors(400, 401, 403, 404, 409) },
			},
		},
		action(
			(req) => cancel(pool, req.params.id),
			(row) => row.status === "failed" && row.failure_reason === "cancelled",
			"Only a queued or running job can be cancelled",
		),
	);

	app.post<Params>(
		"/v1/admin/accounts/:id/jobs/cancel",
		{
			onResponse: auditAdminAccountJobsCancel(pool),
			schema: {
				operationId: "cancelAdminAccountJobs",
				tags,
				security,
				params,
				description:
					"Admin only. Cancels every queued or running job of one account, as cancelAdminJob does for one job, and returns the jobs this request cancelled, newest first. Finished jobs are left as they are, so a repeat returns an empty list. New jobs are not admitted for the account while the cancel runs. Writes one admin.job_cancelled audit entry per cancelled job, or a single entry when none was cancelled.",
				response: {
					200: T.Object({
						account_id: params.properties.id,
						items: T.Array(job),
					}),
					...errors(400, 401, 403, 404),
				},
			},
		},
		async (req, reply) => {
			await requireAdmin(req);
			const account = req.params.id;
			const ended = await cancelAccount(pool, account);
			if (!ended) throw fault(404, "NOT_FOUND", "Account not found");
			req.auditTarget = account;
			req.auditJobs = ended;
			const { rows } = await pool.query(
				`SELECT ${jobColumns} FROM jobs j LEFT JOIN job_queue q ON q.job_id=j.id
 WHERE j.id=ANY($1::uuid[]) ORDER BY j.created_at DESC,j.id DESC`,
				[ended.map((row) => row.id)],
			);
			reply.header("Cache-Control", "private, no-store");
			return { account_id: account, items: rows };
		},
	);
}
