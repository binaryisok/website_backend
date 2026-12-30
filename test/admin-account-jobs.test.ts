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
	cancelAccount,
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
const path = "/v1/admin/accounts/{id}/jobs/cancel";

function published(status: number) {
	const check = ajv.getSchema(
		`v1#/paths/${path.replaceAll("/", "~1")}/post/responses/${status}/content/application~1json/schema`,
	);
	assert.ok(check, `${path} ${status}`);
	return check;
}

test("the per-account bulk cancel is a published admin operation without payloads", () => {
	const operation = spec.paths[path].post;
	assert.equal(operation.operationId, "cancelAdminAccountJobs");
	assert.deepEqual(operation.tags, ["admin"]);
	assert.deepEqual(operation.security, [{ bearerAuth: [] }]);
	assert.match(operation.description, /^Admin only\./);
	assert.equal(operation.requestBody, undefined);
	for (const code of ["200", "400", "401", "403", "404"])
		assert.ok(operation.responses[code], code);
	const shape = JSON.stringify(operation.responses[200]);
	for (const field of ["idempotency_key", "request", "result", "topic"])
		assert.ok(!shape.includes(`"${field}"`), field);
	assert.ok(shape.includes('"cancelled"'));
});

test("admins cancel every active job of one account, each cancelled job audited", async (t) => {
	const connectionString = process.env.DATABASE_URL;
	assert.ok(connectionString);
	const schema = `admin_account_jobs_${randomBytes(8).toString("hex")}`;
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
	const other = await register();
	await pool.query("UPDATE accounts SET role='admin' WHERE id=$1", [admin.id]);

	type Row = Record<string, unknown> & { details: Record<string, unknown> };
	// The audit rows of one request, each checked against the contract.
	async function audited(requestId: string, count: number): Promise<Row[]> {
		for (let i = 0; i < 100; i++) {
			const { rows } = await pool.query(
				`SELECT event,outcome,occurred_at,request_id,actor_type,actor_id,target_account_id,method,route,details
 FROM audit_log WHERE request_id=$1 ORDER BY details->>'job_id'`,
				[requestId],
			);
			if (rows.length >= count) {
				await new Promise((resolve) => setTimeout(resolve, 20));
				const settled = await pool.query(
					"SELECT count(*)::int AS n FROM audit_log WHERE request_id=$1",
					[requestId],
				);
				assert.equal(settled.rows[0].n, count, requestId);
				for (const row of rows) {
					const entry = {
						log: "audit",
						...row,
						occurred_at: row.occurred_at.toISOString(),
					};
					assert.ok(line(entry), ajv.errorsText(line.errors));
					assert.equal(row.event, "admin.job_cancelled");
					assert.equal(row.route, "/v1/admin/accounts/:id/jobs/cancel");
					assert.equal(row.details.operation, "cancelAdminAccountJobs");
				}
				return rows;
			}
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
		assert.fail(`expected ${count} audit rows for ${requestId}`);
	}
	async function call(id: string, entries = 1, token = admin.token) {
		const requestId = randomUUID();
		const response = await app.inject({
			method: "POST",
			url: path.replace("{id}", id),
			headers: {
				"x-request-id": requestId,
				...(token ? { authorization: `Bearer ${token}` } : {}),
			},
		});
		const check = published(response.statusCode);
		const body = response.json();
		assert.ok(check(body), ajv.errorsText(check.errors));
		if (response.statusCode === 200)
			assert.equal(response.headers["cache-control"], "private, no-store");
		return {
			status: response.statusCode,
			body,
			audit: await audited(requestId, entries),
		};
	}
	const work = (kind: Work["kind"]): Work =>
		kind === "worksheet"
			? { kind, topic: "Secret topic", question_count: 3 }
			: kind === "evaluation"
				? { kind, script: "private" }
				: { kind, html: "<p>private</p>" };
	async function create(account: string, kind: Work["kind"]) {
		const created = await enqueue(pool, account, randomUUID(), work(kind));
		assert.ok(created);
		return created.id;
	}
	const state = async (id: string) =>
		(
			await pool.query(
				"SELECT j.status,j.failure_reason,q.job_id IS NOT NULL AS queued FROM jobs j LEFT JOIN job_queue q ON q.job_id=j.id WHERE j.id=$1",
				[id],
			)
		).rows[0];
	const noJob = {
		job_id: null,
		kind: null,
		previous_status: null,
		previous_failure_reason: null,
		failures: null,
	};

	// The student holds a succeeded and a dead-lettered pdf, a running
	// evaluation and a queued worksheet; another account has a queued job.
	const done = await create(student.id, "pdf");
	const doneLease = await claim(pool, 60, ["pdf"]);
	assert.equal(doneLease?.id, done);
	assert.ok(doneLease);
	assert.equal(await finish(pool, doneLease, "succeeded", { url: "x" }), true);
	const dead = await create(student.id, "pdf");
	const deadLease = await claim(pool, 60, ["pdf"]);
	assert.equal(deadLease?.id, dead);
	assert.ok(deadLease);
	assert.equal(await fail(pool, deadLease, "upstream_failed"), "failed");
	const grading = await create(student.id, "evaluation");
	const gradingLease = await claim(pool, 60, ["evaluation"]);
	assert.equal(gradingLease?.id, grading);
	assert.ok(gradingLease);
	const queued = await create(student.id, "worksheet");
	const bystander = await create(other.id, "worksheet");

	// 401, 403, 400 and 404 change nothing and write one entry each.
	const anonymous = await call(student.id, 1, "");
	assert.equal(anonymous.status, 401);
	assert.equal(anonymous.audit[0].outcome, "unauthenticated");
	assert.equal(anonymous.audit[0].actor_id, null);
	const denied = await call(student.id, 1, student.token);
	assert.equal(denied.status, 403);
	assert.equal(denied.body.code, "UNAUTHORIZED");
	assert.equal(denied.audit[0].outcome, "denied");
	assert.equal(denied.audit[0].actor_id, student.id);
	const malformed = await call("not-a-uuid");
	assert.equal(malformed.status, 400);
	assert.equal(malformed.audit[0].outcome, "rejected");
	const missing = await call(randomUUID());
	assert.equal(missing.status, 404);
	assert.equal(missing.body.code, "NOT_FOUND");
	assert.equal(missing.audit[0].outcome, "rejected");
	for (const result of [anonymous, denied, malformed, missing]) {
		assert.equal(result.audit[0].target_account_id, null);
		assert.deepEqual(
			{ ...result.audit[0].details, operation: null, status: null },
			{ operation: null, status: null, ...noJob },
		);
	}
	assert.equal((await state(queued)).status, "queued");
	assert.equal((await state(grading)).status, "running");

	// The admin cancels the student's active jobs, newest first.
	const cancelled = await call(student.id, 2);
	assert.equal(cancelled.status, 200);
	assert.equal(cancelled.body.account_id, student.id);
	assert.deepEqual(
		cancelled.body.items.map((item: Record<string, unknown>) => [
			item.id,
			item.account_id,
			item.status,
			item.failure_reason,
			item.available_at,
		]),
		[
			[queued, student.id, "failed", "cancelled", null],
			[grading, student.id, "failed", "cancelled", null],
		],
	);
	assert.ok(!JSON.stringify(cancelled.body).includes("Secret topic"));
	const byJob = Object.fromEntries(
		cancelled.audit.map((row) => [row.details.job_id, row]),
	);
	assert.deepEqual(Object.keys(byJob).sort(), [queued, grading].sort());
	for (const row of cancelled.audit) {
		assert.equal(row.outcome, "succeeded");
		assert.equal(row.actor_id, admin.id);
		assert.equal(row.target_account_id, student.id);
		assert.equal(row.method, "POST");
	}
	assert.deepEqual(byJob[queued].details, {
		operation: "cancelAdminAccountJobs",
		status: 200,
		job_id: queued,
		kind: "worksheet",
		previous_status: "queued",
		previous_failure_reason: null,
		failures: 0,
	});
	assert.equal(byJob[grading].details.kind, "evaluation");
	assert.equal(byJob[grading].details.previous_status, "running");

	// Finished jobs and other accounts are untouched.
	assert.deepEqual(await state(done), {
		status: "succeeded",
		failure_reason: null,
		queued: false,
	});
	assert.deepEqual(await state(dead), {
		status: "failed",
		failure_reason: "upstream_failed",
		queued: false,
	});
	assert.deepEqual(await state(bystander), {
		status: "queued",
		failure_reason: null,
		queued: true,
	});
	// The running job's worker can no longer complete or checkpoint it.
	assert.equal(await finish(pool, gradingLease, "succeeded", {}), false);
	assert.equal(await fail(pool, gradingLease, "internal_error"), false);
	await assert.rejects(
		checkpointGrading(pool, gradingLease, randomUUID()),
		/Lost grading lease/,
	);
	assert.equal(await claim(pool, 60, ["evaluation"]), undefined);
	// One terminal event and notification per cancelled job, and the
	// admission slots are free again.
	const settled = await pool.query(
		`SELECT (SELECT count(*)::int FROM analytics_events WHERE subject_id=ANY($1) AND name LIKE '%.finished' AND outcome='failed') AS events,
 (SELECT count(*)::int FROM notification_outbox WHERE job_id=ANY($1) AND event='job.failed') AS notices`,
		[[queued, grading]],
	);
	assert.deepEqual(settled.rows[0], { events: 2, notices: 2 });
	const again = await create(student.id, "worksheet");
	await create(student.id, "evaluation");

	// The other account's job goes next; a repeat finds nothing active and
	// writes one unchanged entry.
	const single = await call(other.id, 1);
	assert.equal(single.status, 200);
	assert.equal(single.body.items.length, 1);
	assert.equal(single.body.items[0].id, bystander);
	assert.equal(single.audit[0].outcome, "succeeded");
	assert.equal(single.audit[0].details.job_id, bystander);
	const repeat = await call(other.id, 1);
	assert.equal(repeat.status, 200);
	assert.deepEqual(repeat.body, { account_id: other.id, items: [] });
	assert.equal(repeat.audit[0].outcome, "unchanged");
	assert.equal(repeat.audit[0].target_account_id, other.id);
	assert.deepEqual(repeat.audit[0].details, {
		operation: "cancelAdminAccountJobs",
		status: 200,
		...noJob,
	});

	// A bulk cancel racing single cancels ends each job exactly once.
	const raced = await Promise.all([
		cancelAccount(pool, student.id),
		app.inject({
			method: "POST",
			url: `/v1/admin/jobs/${again}/cancel`,
			headers: { authorization: `Bearer ${admin.token}` },
		}),
		cancelAccount(pool, student.id),
	]);
	assert.equal(raced[1].statusCode, 200);
	const bulk = [...(raced[0] ?? []), ...(raced[2] ?? [])];
	assert.ok(bulk.length === 1 || bulk.length === 2, String(bulk.length));
	const terminal = await pool.query(
		"SELECT job_id,count(*)::int AS n FROM notification_outbox WHERE event='job.failed' GROUP BY job_id HAVING count(*)>1",
	);
	assert.deepEqual(terminal.rows, []);
	const active = await pool.query(
		"SELECT count(*)::int AS n FROM jobs WHERE account_id=$1 AND status IN ('queued','running')",
		[student.id],
	);
	assert.equal(active.rows[0].n, 0);
	assert.equal(await cancelAccount(pool, randomUUID()), undefined);

	// No audit entry carries content or credentials.
	const text = JSON.stringify(
		(await pool.query("SELECT details FROM audit_log")).rows,
	);
	for (const secret of ["Secret topic", "private", admin.token])
		assert.ok(!text.includes(secret), secret);
});
