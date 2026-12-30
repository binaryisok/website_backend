import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { Ajv2020 } from "ajv/dist/2020.js";
import { fullFormats } from "ajv-formats/dist/formats.js";
import { Pool } from "pg";
import { buildApp } from "../src/app.js";
import { migrate } from "../src/db.js";
import {
	checkpointGrading,
	claim,
	enqueue,
	fail,
	finish,
	type Work,
} from "../src/queue.js";

const spec = JSON.parse(readFileSync("openapi.json", "utf8"));
const ajv = new Ajv2020({ strict: false, formats: fullFormats });
ajv.addSchema(spec, "v1");
const line = ajv.compile(
	JSON.parse(readFileSync("contracts/audit/event.json", "utf8")),
);
const operations = {
	"get /v1/admin/jobs/{id}": "getAdminJob",
	"post /v1/admin/jobs/{id}/retry": "retryAdminJob",
	"post /v1/admin/jobs/{id}/cancel": "cancelAdminJob",
} as const;
type Operation = keyof typeof operations;

function published(operation: Operation, status: number) {
	const [method, path] = operation.split(" ");
	const check = ajv.getSchema(
		`v1#/paths/${path.replaceAll("/", "~1")}/${method}/responses/${status}/content/application~1json/schema`,
	);
	assert.ok(check, `${operation} ${status}`);
	return check;
}

test("job inspect, retry and cancel are published admin operations without payloads", () => {
	for (const [key, operationId] of Object.entries(operations)) {
		const [method, path] = key.split(" ");
		const operation = spec.paths[path][method];
		assert.equal(operation.operationId, operationId);
		assert.deepEqual(operation.tags, ["admin"]);
		assert.deepEqual(operation.security, [{ bearerAuth: [] }]);
		assert.match(operation.description, /^Admin only\./);
		assert.equal(operation.requestBody, undefined, key);
		const codes =
			method === "get" ? [400, 401, 403, 404] : [400, 401, 403, 404, 409];
		for (const code of ["200", ...codes.map(String)])
			assert.ok(operation.responses[code], `${key} ${code}`);
		const shape = JSON.stringify(operation.responses[200]);
		for (const field of ["idempotency_key", "request", "result", "topic"])
			assert.ok(!shape.includes(`"${field}"`), `${key} ${field}`);
		assert.ok(shape.includes('"cancelled"'), key);
	}
});

test("admins inspect, cancel and requeue jobs, and every attempt is audited", async (t) => {
	const connectionString = process.env.DATABASE_URL;
	assert.ok(connectionString);
	const schema = `admin_jobs_${randomBytes(8).toString("hex")}`;
	const pool = new Pool({
		connectionString,
		options: `-c search_path=${schema}`,
	});
	const app = buildApp({ pool, secret: randomBytes(32).toString("hex") });
	t.after(async () => {
		await app.close();
		try {
			await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
		} finally {
			await pool.end();
		}
	});
	await pool.query(`CREATE SCHEMA ${schema}`);
	await migrate(pool);
	await app.ready();
	t.mock.method(console, "info", () => {});

	async function register() {
		const payload = {
			email: `${randomUUID()}@example.org`,
			password: randomUUID(),
		};
		await app.inject({
			method: "POST",
			url: "/v1/auth/register",
			payload: { ...payload, age_attested: true, client_surface: "web" },
		});
		const login = await app.inject({
			method: "POST",
			url: "/v1/auth/login",
			payload,
		});
		const token = login.json().access_token as string;
		const me = await app.inject({
			url: "/v1/auth/me",
			headers: { authorization: `Bearer ${token}` },
		});
		return { token, id: me.json().id as string };
	}
	const admin = await register();
	const student = await register();
	await pool.query("UPDATE accounts SET role='admin' WHERE id=$1", [admin.id]);

	// One audit row per request, read back once the onResponse hook has run.
	type Row = Record<string, unknown> & { details: Record<string, unknown> };
	async function audited(requestId: string): Promise<Row> {
		for (let i = 0; i < 100; i++) {
			const { rows } = await pool.query(
				`SELECT event,outcome,occurred_at,request_id,actor_type,actor_id,target_account_id,method,route,details
 FROM audit_log WHERE request_id=$1`,
				[requestId],
			);
			if (rows.length) {
				assert.equal(rows.length, 1, requestId);
				const entry = {
					log: "audit",
					...rows[0],
					occurred_at: rows[0].occurred_at.toISOString(),
				};
				assert.ok(line(entry), ajv.errorsText(line.errors));
				return rows[0];
			}
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
		assert.fail(`no audit row for ${requestId}`);
	}
	async function call(
		operation: Operation,
		id: string,
		token: string | null = admin.token,
	) {
		const [method, path] = operation.split(" ");
		const requestId = randomUUID();
		const response = await app.inject({
			method: method.toUpperCase() as "GET" | "POST",
			url: path.replace("{id}", id),
			headers: {
				"x-request-id": requestId,
				...(token ? { authorization: `Bearer ${token}` } : {}),
			},
		});
		const check = published(operation, response.statusCode);
		const body = response.json();
		assert.ok(check(body), `${operation} ${ajv.errorsText(check.errors)}`);
		if (response.statusCode === 200)
			assert.equal(response.headers["cache-control"], "private, no-store");
		return {
			status: response.statusCode,
			body,
			audit: await audited(requestId),
		};
	}
	const job = (kind: Work["kind"] = "worksheet"): Work =>
		kind === "worksheet"
			? { kind, topic: "Secret topic", question_count: 3 }
			: kind === "evaluation"
				? { kind, script: "private" }
				: { kind, html: "<p>private</p>" };
	async function create(
		account = student.id,
		kind: Work["kind"] = "worksheet",
	) {
		const created = await enqueue(pool, account, randomUUID(), job(kind));
		assert.ok(created);
		return created.id;
	}
	const state = async (id: string) =>
		(
			await pool.query(
				`SELECT j.status,j.failures,j.failure_reason,q.job_id IS NOT NULL AS queued,q.failures AS queue_failures,q.request_id
 FROM jobs j LEFT JOIN job_queue q ON q.job_id=j.id WHERE j.id=$1`,
				[id],
			)
		).rows[0];

	const first = await create();

	// 401 and 403 before any lookup, audited without a target.
	for (const operation of Object.keys(operations) as Operation[]) {
		const anonymous = await call(operation, first, null);
		assert.equal(anonymous.status, 401);
		assert.equal(anonymous.audit.outcome, "unauthenticated");
		assert.equal(anonymous.audit.actor_id, null);
		const denied = await call(operation, first, student.token);
		assert.equal(denied.status, 403);
		assert.equal(denied.body.code, "UNAUTHORIZED");
		assert.equal(denied.audit.outcome, "denied");
		assert.equal(denied.audit.actor_id, student.id);
		for (const entry of [anonymous.audit, denied.audit]) {
			assert.equal(entry.target_account_id, null);
			assert.equal(entry.details.job_id, first);
			assert.equal(entry.details.operation, operations[operation]);
		}
		const malformed = await call(operation, "not-a-uuid");
		assert.equal(malformed.status, 400);
		assert.equal(malformed.audit.outcome, "rejected");
		assert.equal(malformed.audit.details.job_id, null);
		const missing = await call(operation, randomUUID());
		assert.equal(missing.status, 404);
		assert.equal(missing.body.code, "NOT_FOUND");
		assert.equal(missing.audit.outcome, "rejected");
		assert.equal(missing.audit.target_account_id, null);
	}
	assert.equal((await state(first)).status, "queued");

	// Inspect: the admin job fields, audited as admin.read on the owner.
	const inspected = await call("get /v1/admin/jobs/{id}", first);
	assert.equal(inspected.status, 200);
	assert.deepEqual(
		{ ...inspected.body, created_at: null, available_at: null },
		{
			id: first,
			account_id: student.id,
			kind: "worksheet",
			status: "queued",
			created_at: null,
			available_at: null,
			leased: false,
			failures: 0,
			failure_reason: null,
		},
	);
	assert.ok(!JSON.stringify(inspected.body).includes("Secret topic"));
	assert.equal(inspected.audit.event, "admin.read");
	assert.equal(inspected.audit.outcome, "succeeded");
	assert.equal(inspected.audit.target_account_id, student.id);
	assert.deepEqual(inspected.audit.details, {
		operation: "getAdminJob",
		status: 200,
		parameters: [],
		items: 1,
		job_id: first,
	});

	// Cancel a queued job: it frees the free plan's single worksheet slot.
	await assert.rejects(create(), { statusCode: 429 });
	const cancelled = await call("post /v1/admin/jobs/{id}/cancel", first);
	assert.equal(cancelled.status, 200);
	assert.equal(cancelled.body.status, "failed");
	assert.equal(cancelled.body.failure_reason, "cancelled");
	assert.equal(cancelled.body.available_at, null);
	assert.equal(cancelled.audit.event, "admin.job_cancelled");
	assert.equal(cancelled.audit.outcome, "succeeded");
	assert.equal(cancelled.audit.actor_id, admin.id);
	assert.equal(cancelled.audit.target_account_id, student.id);
	assert.equal(cancelled.audit.method, "POST");
	assert.equal(cancelled.audit.route, "/v1/admin/jobs/:id/cancel");
	assert.deepEqual(cancelled.audit.details, {
		operation: "cancelAdminJob",
		status: 200,
		job_id: first,
		kind: "worksheet",
		previous_status: "queued",
		previous_failure_reason: null,
		failures: 0,
	});
	const active = await pool.query(
		"SELECT count(*)::int AS n FROM jobs WHERE account_id=$1 AND status IN ('queued','running')",
		[student.id],
	);
	assert.equal(active.rows[0].n, 0);
	const second = await create();
	// The owner sees the released shape: failed, nothing more.
	const owner = await app.inject({
		url: `/v1/jobs/${first}`,
		headers: { authorization: `Bearer ${student.token}` },
	});
	assert.equal(owner.json().status, "failed");
	assert.equal(owner.json().failure_reason, undefined);

	// Cancelling again changes nothing and is audited as unchanged.
	const again = await call("post /v1/admin/jobs/{id}/cancel", first);
	assert.equal(again.status, 200);
	assert.deepEqual(again.body, cancelled.body);
	assert.equal(again.audit.outcome, "unchanged");
	assert.equal(again.audit.details.previous_status, "failed");
	assert.equal(again.audit.details.previous_failure_reason, "cancelled");

	// Cancel a running job: the stale worker can no longer complete it.
	const lease = await claim(pool, 60, ["worksheet"]);
	assert.equal(lease?.id, second);
	assert.ok(lease);
	const running = await call("post /v1/admin/jobs/{id}/cancel", second);
	assert.equal(running.status, 200);
	assert.equal(running.audit.details.previous_status, "running");
	assert.equal(
		await finish(pool, lease, "succeeded", { questions: [] }),
		false,
	);
	assert.equal(await fail(pool, lease, "internal_error"), false);
	assert.equal(await claim(pool, 60, ["worksheet"]), undefined);
	assert.deepEqual(await state(second), {
		status: "failed",
		failures: 0,
		failure_reason: "cancelled",
		queued: false,
		queue_failures: null,
		request_id: null,
	});
	// A cancelled grading job refuses its checkpoint too.
	const grading = await create(student.id, "evaluation");
	const gradingLease = await claim(pool, 60, ["evaluation"]);
	assert.equal(gradingLease?.id, grading);
	assert.ok(gradingLease);
	assert.equal(
		(await call("post /v1/admin/jobs/{id}/cancel", grading)).status,
		200,
	);
	await assert.rejects(
		checkpointGrading(pool, gradingLease, randomUUID()),
		/Lost grading lease/,
	);
	// One terminal analytics event and notification per cancelled job.
	const settled = await pool.query(
		`SELECT (SELECT count(*)::int FROM analytics_events WHERE subject_id=ANY($1) AND name LIKE '%.finished' AND outcome='failed') AS events,
 (SELECT count(*)::int FROM notification_outbox WHERE job_id=ANY($1) AND event='job.failed') AS notices`,
		[[first, second, grading]],
	);
	assert.deepEqual(settled.rows[0], { events: 3, notices: 3 });

	// Retry the cancelled job: same ID, queued again with a fresh budget.
	const retried = await call("post /v1/admin/jobs/{id}/retry", first);
	assert.equal(retried.status, 200);
	assert.equal(retried.body.id, first);
	assert.equal(retried.body.status, "queued");
	assert.equal(retried.body.failure_reason, null);
	assert.equal(retried.body.failures, 0);
	assert.equal(retried.audit.event, "admin.job_retried");
	assert.equal(retried.audit.outcome, "succeeded");
	assert.equal(retried.audit.target_account_id, student.id);
	assert.deepEqual(retried.audit.details, {
		operation: "retryAdminJob",
		status: 200,
		job_id: first,
		kind: "worksheet",
		previous_status: "failed",
		previous_failure_reason: "cancelled",
		failures: 0,
	});
	// The worker picks it up under the same ID and the retry's request ID.
	assert.equal((await state(first)).request_id, retried.audit.request_id);
	const relaunched = await claim(pool, 60, ["worksheet"]);
	assert.equal(relaunched?.id, first);
	assert.ok(relaunched);
	// Retrying a running or queued job is idempotent.
	const repeat = await call("post /v1/admin/jobs/{id}/retry", first);
	assert.equal(repeat.status, 200);
	assert.equal(repeat.body.status, "running");
	assert.equal(repeat.audit.outcome, "unchanged");
	assert.equal(
		await finish(pool, relaunched, "succeeded", { questions: [] }),
		true,
	);

	// A succeeded job can be neither retried nor cancelled.
	for (const operation of [
		"post /v1/admin/jobs/{id}/retry",
		"post /v1/admin/jobs/{id}/cancel",
	] as const) {
		const refused = await call(operation, first);
		assert.equal(refused.status, 409);
		assert.equal(refused.body.code, "CONFLICT");
		assert.equal(refused.audit.outcome, "rejected");
		assert.equal(refused.audit.target_account_id, student.id);
		assert.equal(refused.audit.details.previous_status, "succeeded");
	}
	assert.equal((await state(first)).status, "succeeded");

	// A dead-lettered job: concurrent retries requeue it exactly once.
	const other = await register();
	const dead = await create(other.id, "pdf");
	const pdfLease = await claim(pool, 60, ["pdf"]);
	assert.equal(pdfLease?.id, dead);
	assert.ok(pdfLease);
	assert.equal(await fail(pool, pdfLease, "upstream_failed"), "failed");
	const burst = await Promise.all(
		Array.from({ length: 8 }, () =>
			call("post /v1/admin/jobs/{id}/retry", dead),
		),
	);
	assert.deepEqual(
		burst.map((result) => result.status),
		Array(8).fill(200),
	);
	const outcomes = burst.map((result) => result.audit.outcome).sort();
	assert.deepEqual(outcomes, ["succeeded", ...Array(7).fill("unchanged")]);
	const winner = burst.find((result) => result.audit.outcome === "succeeded");
	assert.equal(
		winner?.audit.details.previous_failure_reason,
		"upstream_failed",
	);
	assert.equal(winner?.audit.details.failures, 1);
	assert.deepEqual(await state(dead), {
		status: "queued",
		failures: 0,
		failure_reason: null,
		queued: true,
		queue_failures: 0,
		request_id: winner?.audit.request_id,
	});
	const queueRows = await pool.query(
		"SELECT count(*)::int AS n FROM job_queue WHERE job_id=$1",
		[dead],
	);
	assert.equal(queueRows.rows[0].n, 1);

	// Every action above is in the log, and none of it carries content.
	const log = await pool.query(
		"SELECT event,count(*)::int AS n FROM audit_log WHERE event LIKE 'admin.job_%' GROUP BY event ORDER BY event",
	);
	assert.deepEqual(log.rows, [
		{ event: "admin.job_cancelled", n: 9 },
		{ event: "admin.job_retried", n: 15 },
	]);
	const text = JSON.stringify(
		(await pool.query("SELECT details FROM audit_log")).rows,
	);
	for (const secret of ["Secret topic", "private", admin.token])
		assert.ok(!text.includes(secret), secret);
});
