import { Type as T, type Static } from "@sinclair/typebox";
import type { FastifyInstance, FastifyReply } from "fastify";
import type { Pool } from "pg";
import { auditAdminRead, auditEvents, auditOutcomes } from "./audit.js";
import { requireAdmin } from "./auth.js";
import { fault } from "./errors.js";
import { jobFailureReasons } from "./queue.js";
import {
	cursor,
	decodeKeyset,
	encodeKeyset,
	limit,
	page,
	pageSize,
	paginate,
} from "./pagination.js";

// Read-only operator views. Every route resolves the caller's role from
// PostgreSQL and returns 403 to non-admins. Responses carry no tutor text,
// job payloads, results, password material or refresh token IDs. Every
// attempt, allowed or not, writes one admin.read audit line (src/audit.ts).
const tags = ["admin"];
const security = [{ bearerAuth: [] }];
const uuid = T.String({ format: "uuid" });
const nullableTime = T.Union([T.String({ format: "date-time" }), T.Null()]);
const errors = (...codes: number[]) =>
	Object.fromEntries(codes.map((code) => [code, { $ref: "ApiError#" }]));

const account = T.Object({
	id: uuid,
	email: T.String(),
	role: T.Union([T.Literal("student"), T.Literal("admin")]),
	plan: T.Union([T.Literal("free"), T.Literal("pro")]),
	client_surface: T.Union([T.Literal("web"), T.Literal("android"), T.Null()]),
	age_attested_at: nullableTime,
	deletion_requested_at: nullableTime,
	active_sessions: T.Integer({ minimum: 0 }),
});
const accountQuery = T.Object(
	{
		cursor,
		limit,
		email: T.Optional(
			T.String({
				maxLength: 254,
				description: "Exact email match, case-insensitive.",
			}),
		),
		role: T.Optional(account.properties.role),
		plan: T.Optional(account.properties.plan),
	},
	{ additionalProperties: false },
);
const accountColumns = `a.id,a.email,a.role,a.plan,a.client_surface,a.age_attested_at,a.deletion_requested_at,
 (SELECT count(*) FROM sessions s WHERE s.account_id=a.id AND s.expires_at>now())::int AS active_sessions`;

const jobKinds = ["worksheet", "evaluation", "pdf"] as const;
const jobStatuses = ["queued", "running", "succeeded", "failed"] as const;
export const literals = <V extends string>(values: readonly V[]) =>
	T.Unsafe<V>({ type: "string", enum: [...values] });
export const job = T.Object({
	id: uuid,
	account_id: uuid,
	kind: literals(jobKinds),
	status: literals(jobStatuses),
	created_at: T.String({ format: "date-time" }),
	available_at: T.Union([T.String({ format: "date-time" }), T.Null()], {
		description:
			"Next time a worker may claim the job, or null when it has left the queue.",
	}),
	leased: T.Boolean({
		description: "A worker has claimed the job at least once.",
	}),
	failures: T.Integer({
		minimum: 0,
		description:
			"Failed attempts: retryable worker failures plus expired leases.",
	}),
	failure_reason: T.Union([literals(jobFailureReasons), T.Null()], {
		description:
			"Why the worker gave up on a failed job, cancelled for an admin cancel, or null otherwise.",
	}),
});
// The job fields above, read from jobs j LEFT JOIN job_queue q.
export const jobColumns = `j.id,j.account_id,j.request->>'kind' AS kind,j.status,j.created_at,
 q.available_at,coalesce(q.lease_id IS NOT NULL,false) AS leased,
 coalesce(q.failures,j.failures) AS failures,j.failure_reason`;
const jobQuery = T.Object(
	{
		cursor,
		limit,
		status: T.Optional(literals(jobStatuses)),
		kind: T.Optional(literals(jobKinds)),
		account_id: T.Optional(uuid),
	},
	{ additionalProperties: false },
);

const date = T.String({ pattern: "^[0-9]{4}-[0-9]{2}-[0-9]{2}$" });
const count = T.Integer({ minimum: 0 });
const usageQuery = T.Object(
	{
		from: T.Optional(
			T.String({
				...date,
				description: "First UTC day. Defaults to 6 days before to.",
			}),
		),
		to: T.Optional(
			T.String({ ...date, description: "Last UTC day. Defaults to today." }),
		),
		account_id: T.Optional(uuid),
	},
	{ additionalProperties: false },
);
const usage = T.Object({
	from: date,
	to: date,
	account_id: T.Union([uuid, T.Null()]),
	days: T.Array(
		T.Object({
			day: date,
			tutor_turns: count,
			tutor_accounts: count,
			worksheet_jobs: count,
			evaluation_jobs: count,
			pdf_jobs: count,
			failed_jobs: count,
		}),
	),
});
const auditEntry = T.Object({
	id: uuid,
	occurred_at: T.String({ format: "date-time" }),
	event: literals(auditEvents),
	outcome: literals(auditOutcomes),
	request_id: uuid,
	actor_type: T.Union([T.Literal("account"), T.Literal("system")]),
	actor_id: T.Union([uuid, T.Null()], {
		description:
			"The signed-in account. Null for the system and for unauthenticated attempts.",
	}),
	target_account_id: T.Union([uuid, T.Null()]),
	method: T.Union([T.String(), T.Null()]),
	route: T.Union([T.String(), T.Null()], {
		description: 'Route template, or "purge" for the purge worker.',
	}),
	details: T.Object(
		{},
		{
			additionalProperties: true,
			description:
				"Per-event details from contracts/audit/event.json. Never content, filter values or credentials.",
		},
	),
});
const time = T.String({ format: "date-time" });
const auditQuery = T.Object(
	{
		cursor,
		limit,
		event: T.Optional(literals(auditEvents)),
		outcome: T.Optional(literals(auditOutcomes)),
		actor_id: T.Optional(uuid),
		target_account_id: T.Optional(uuid),
		request_id: T.Optional(uuid),
		since: T.Optional({ ...time, description: "Inclusive lower bound." }),
		until: T.Optional({ ...time, description: "Exclusive upper bound." }),
	},
	{ additionalProperties: false },
);

export const maxUsageDays = 31;
const DAY = 86_400_000;

function day(value: string) {
	const time = Date.parse(`${value}T00:00:00Z`);
	if (Number.isNaN(time) || new Date(time).toISOString().slice(0, 10) !== value)
		throw fault(400, "BAD_REQUEST", "Invalid date");
	return time;
}

// Accounts have no creation time, so their pages are ordered by ID.
const idCursor = (id: string) => Buffer.from(id).toString("base64url");
function decodeId(value: string) {
	const id = Buffer.from(value, "base64url").toString("utf8");
	if (
		!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(
			id,
		) ||
		idCursor(id) !== value
	)
		throw fault(400, "BAD_REQUEST", "Invalid cursor");
	return id;
}

const noStore = (reply: FastifyReply) =>
	reply.header("Cache-Control", "private, no-store");

export function adminRoutes(app: FastifyInstance, pool: Pool) {
	const auditRead = auditAdminRead(pool);
	app.get<{ Querystring: Static<typeof accountQuery> }>(
		"/v1/admin/accounts",
		{
			onResponse: auditRead,
			schema: {
				operationId: "listAdminAccounts",
				tags,
				security,
				querystring: accountQuery,
				description:
					"Admin only. Accounts ordered by ID, including those pending deletion. Purged accounts are absent. Returns no content.",
				response: {
					200: T.Object({ items: T.Array(account), page }),
					...errors(400, 401, 403),
				},
			},
		},
		async (req, reply) => {
			await requireAdmin(req);
			const size = pageSize(req.query.limit);
			const after =
				req.query.cursor === undefined ? null : decodeId(req.query.cursor);
			const { rows } = await pool.query(
				`SELECT ${accountColumns} FROM accounts a
 WHERE ($1::text IS NULL OR a.email=lower($1)) AND ($2::text IS NULL OR a.role=$2)
 AND ($3::text IS NULL OR a.plan=$3) AND ($4::uuid IS NULL OR a.id>$4)
 ORDER BY a.id LIMIT $5`,
				[req.query.email, req.query.role, req.query.plan, after, size + 1],
			);
			noStore(reply);
			req.auditItems = Math.min(rows.length, size);
			return paginate(
				rows,
				size,
				(row) => row,
				(last) => idCursor(last.id),
			);
		},
	);

	app.get<{ Params: { id: string } }>(
		"/v1/admin/accounts/:id",
		{
			onResponse: auditRead,
			schema: {
				operationId: "getAdminAccount",
				tags,
				security,
				params: T.Object({ id: uuid }),
				description: "Admin only. One account without content.",
				response: { 200: account, ...errors(400, 401, 403, 404) },
			},
		},
		async (req, reply) => {
			await requireAdmin(req);
			const {
				rows: [row],
			} = await pool.query(
				`SELECT ${accountColumns} FROM accounts a WHERE a.id=$1`,
				[req.params.id],
			);
			if (!row) throw fault(404, "NOT_FOUND", "Account not found");
			noStore(reply);
			req.auditItems = 1;
			return row;
		},
	);

	app.get<{ Querystring: Static<typeof jobQuery> }>(
		"/v1/admin/jobs",
		{
			onResponse: auditRead,
			schema: {
				operationId: "listAdminJobs",
				tags,
				security,
				querystring: jobQuery,
				description:
					"Admin only. Jobs across accounts, newest first, without request payloads or results. Jobs expire after the retention period.",
				response: {
					200: T.Object({ items: T.Array(job), page }),
					...errors(400, 401, 403),
				},
			},
		},
		async (req, reply) => {
			await requireAdmin(req);
			const size = pageSize(req.query.limit);
			const after =
				req.query.cursor === undefined ? null : decodeKeyset(req.query.cursor);
			const { rows } = await pool.query(
				`SELECT ${jobColumns},
 (extract(epoch FROM j.created_at)*1000000)::bigint::text AS position
 FROM jobs j LEFT JOIN job_queue q ON q.job_id=j.id
 WHERE ($1::text IS NULL OR j.status=$1) AND ($2::text IS NULL OR j.request->>'kind'=$2)
 AND ($3::uuid IS NULL OR j.account_id=$3)
 AND ($5::bigint IS NULL OR (j.created_at,j.id)<(timestamptz 'epoch'+$5::bigint*interval '1 microsecond',$6::uuid))
 ORDER BY j.created_at DESC,j.id DESC LIMIT $4`,
				[
					req.query.status,
					req.query.kind,
					req.query.account_id,
					size + 1,
					after?.micros,
					after?.id,
				],
			);
			noStore(reply);
			req.auditItems = Math.min(rows.length, size);
			return paginate(
				rows,
				size,
				({ position, ...row }) => row,
				(last) => encodeKeyset(last.position, last.id),
			);
		},
	);

	app.get<{ Querystring: Static<typeof usageQuery> }>(
		"/v1/admin/usage",
		{
			onResponse: auditRead,
			schema: {
				operationId: "getAdminUsage",
				tags,
				security,
				querystring: usageQuery,
				description: `Admin only. Daily UTC totals across accounts, or for one account_id, for up to ${maxUsageDays} days. tutor_turns are admitted tutor turns. Job counts are jobs created that day by kind, and failed_jobs counts those of them that have failed. Rows of purged accounts and expired jobs are not counted.`,
				response: { 200: usage, ...errors(400, 401, 403, 404) },
			},
		},
		async (req, reply) => {
			await requireAdmin(req);
			const to =
				req.query.to === undefined
					? Date.parse(new Date().toISOString().slice(0, 10))
					: day(req.query.to);
			const from =
				req.query.from === undefined ? to - 6 * DAY : day(req.query.from);
			if (from > to || (to - from) / DAY >= maxUsageDays)
				throw fault(400, "BAD_REQUEST", "Invalid date range");
			const account = req.query.account_id ?? null;
			if (
				account &&
				!(await pool.query("SELECT 1 FROM accounts WHERE id=$1", [account]))
					.rowCount
			)
				throw fault(404, "NOT_FOUND", "Account not found");
			const range = [from, to].map((time) =>
				new Date(time).toISOString().slice(0, 10),
			);
			const { rows } = await pool.query(
				`SELECT d::date::text AS day,
 coalesce(u.turns,0)::int AS tutor_turns,coalesce(u.accounts,0)::int AS tutor_accounts,
 coalesce(j.worksheet,0)::int AS worksheet_jobs,coalesce(j.evaluation,0)::int AS evaluation_jobs,
 coalesce(j.pdf,0)::int AS pdf_jobs,coalesce(j.failed,0)::int AS failed_jobs
 FROM generate_series($1::date::timestamp,$2::date::timestamp,interval '1 day') d
 LEFT JOIN (SELECT day,sum(turns) AS turns,count(*) FILTER (WHERE turns>0) AS accounts FROM tutor_usage
  WHERE day BETWEEN $1::date AND $2::date AND ($3::uuid IS NULL OR account_id=$3) GROUP BY day) u ON u.day=d::date
 LEFT JOIN (SELECT (created_at AT TIME ZONE 'UTC')::date AS day,
  count(*) FILTER (WHERE request->>'kind'='worksheet') AS worksheet,
  count(*) FILTER (WHERE request->>'kind'='evaluation') AS evaluation,
  count(*) FILTER (WHERE request->>'kind'='pdf') AS pdf,
  count(*) FILTER (WHERE status='failed') AS failed
  FROM jobs WHERE created_at>=$1::date::timestamp AT TIME ZONE 'UTC'
  AND created_at<($2::date+1)::timestamp AT TIME ZONE 'UTC'
  AND ($3::uuid IS NULL OR account_id=$3) GROUP BY 1) j ON j.day=d::date
 ORDER BY d`,
				[...range, account],
			);
			noStore(reply);
			req.auditItems = rows.length;
			return { from: range[0], to: range[1], account_id: account, days: rows };
		},
	);

	app.get<{ Querystring: Static<typeof auditQuery> }>(
		"/v1/admin/audit",
		{
			onResponse: auditRead,
			schema: {
				operationId: "listAdminAuditEvents",
				tags,
				security,
				querystring: auditQuery,
				description:
					"Admin only. The append-only audit log, newest first, filtered by event, outcome, actor, target account, request ID and an occurred_at range. Entries outlive purged accounts and are not part of the account export. Reading the log writes an admin.read entry.",
				response: {
					200: T.Object({ items: T.Array(auditEntry), page }),
					...errors(400, 401, 403),
				},
			},
		},
		async (req, reply) => {
			await requireAdmin(req);
			const size = pageSize(req.query.limit);
			const after =
				req.query.cursor === undefined ? null : decodeKeyset(req.query.cursor);
			const q = req.query;
			const { rows } = await pool.query(
				`SELECT id,occurred_at,event,outcome,request_id,actor_type,actor_id,target_account_id,method,route,details,
 (extract(epoch FROM occurred_at)*1000000)::bigint::text AS position
 FROM audit_log
 WHERE ($1::text IS NULL OR event=$1) AND ($2::text IS NULL OR outcome=$2)
 AND ($3::uuid IS NULL OR actor_id=$3) AND ($4::uuid IS NULL OR target_account_id=$4)
 AND ($5::uuid IS NULL OR request_id=$5)
 AND ($6::timestamptz IS NULL OR occurred_at>=$6) AND ($7::timestamptz IS NULL OR occurred_at<$7)
 AND ($9::bigint IS NULL OR (occurred_at,id)<(timestamptz 'epoch'+$9::bigint*interval '1 microsecond',$10::uuid))
 ORDER BY occurred_at DESC,id DESC LIMIT $8`,
				[
					q.event,
					q.outcome,
					q.actor_id,
					q.target_account_id,
					q.request_id,
					q.since,
					q.until,
					size + 1,
					after?.micros,
					after?.id,
				],
			);
			noStore(reply);
			req.auditItems = Math.min(rows.length, size);
			return paginate(
				rows,
				size,
				({ position, ...row }) => row,
				(last) => encodeKeyset(last.position, last.id),
			);
		},
	);
}
