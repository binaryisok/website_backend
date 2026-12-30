import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { Ajv2020 } from "ajv/dist/2020.js";
import { Pool } from "pg";
import { buildApp } from "../src/app.js";
import { migrate } from "../src/db.js";
import {
	checkpointGrading,
	claim,
	enqueue,
	failureReasons,
	finish,
	jobFailureReasons,
	jobMaxAttempts,
} from "../src/queue.js";
import { processOne } from "../src/workers/jobs.js";

const spec = JSON.parse(readFileSync("openapi.json", "utf8"));

test("JOB_MAX_ATTEMPTS defaults to 3 and accepts whole numbers from 1 to 20", () => {
	assert.equal(jobMaxAttempts(undefined), 3);
	assert.equal(jobMaxAttempts(""), 3);
	for (const value of ["1", "5", "20"])
		assert.equal(jobMaxAttempts(value), Number(value));
	for (const value of ["0", "21", "-1", "2.5", "1e1", " 3", "three"])
		assert.throws(() => jobMaxAttempts(value), RangeError, value);
});

test("failure reasons are one closed list in the code, the contract and the migration", () => {
	// The released owner job shapes are closed, so they stay unchanged.
	for (const path of ["/v1/jobs/{id}", "/v1/evaluations/{id}", "/v1/pdfs/{id}"])
		assert.ok(
			!JSON.stringify(spec.paths[path]).includes("failure_reason"),
			path,
		);
	const admin =
		spec.paths["/v1/admin/jobs"].get.responses[200].content["application/json"]
			.schema.properties.items.items.properties;
	// The column also holds "cancelled" from an admin cancel (ADM-2).
	assert.deepEqual(admin.failure_reason.anyOf[0].enum, [...jobFailureReasons]);
	assert.deepEqual(jobFailureReasons, [...failureReasons, "cancelled"]);
	assert.equal(admin.failures.type, "integer");
	const listed = (file: string) =>
		/failure_reason IN \(([^)]*)\)/.exec(readFileSync(file, "utf8"))?.[1];
	assert.equal(
		listed("migrations/017_job_dead_letter.sql"),
		failureReasons.map((r) => `'${r}'`).join(","),
	);
	assert.equal(
		listed("migrations/019_admin_job_operations.sql"),
		jobFailureReasons.map((r) => `'${r}'`).join(","),
	);
});

test("failed attempts retry with backoff, then dead-letter the job with its reason", async (t) => {
	const connectionString = process.env.DATABASE_URL;
	assert.ok(connectionString);
	const schema = `dead_${randomBytes(8).toString("hex")}`;
	const pool = new Pool({
		connectionString,
		options: `-c search_path=${schema}`,
	});
	// Fake renderer. mode picks the answer to the next POST /v1/renders.
	let mode: "down" | "failed" | "not_pdf" | "ok" = "down";
	let posts = 0;
	const renderer = createServer(async (req, res) => {
		for await (const _ of req);
		const id = "00000000-0000-4000-8000-000000000001";
		if (req.method === "POST") {
			posts++;
			if (mode === "down") return res.writeHead(503).end();
			return res.writeHead(202).end(
				JSON.stringify({
					id,
					kind: "render",
					status: mode === "failed" ? "failed" : "succeeded",
				}),
			);
		}
		res.end(mode === "not_pdf" ? "<html>" : "%PDF-1.7");
	});
	renderer.listen(0, "127.0.0.1");
	await new Promise((resolve) => renderer.once("listening", resolve));
	const pdf = {
		url: `http://127.0.0.1:${(renderer.address() as AddressInfo).port}`,
		secret: randomBytes(32).toString("hex"),
		bearer: randomBytes(16).toString("hex"),
	};
	const app = buildApp({ pool, secret: randomBytes(32).toString("hex") });
	t.after(async () => {
		await app.close();
		renderer.close();
		try {
			await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
		} finally {
			await pool.end();
		}
	});
	await pool.query(`CREATE SCHEMA ${schema}`);
	await migrate(pool);
	await app.ready();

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
		const authorization = `Bearer ${login.json().access_token}`;
		const me = await app.inject({
			url: "/v1/auth/me",
			headers: { authorization },
		});
		return { authorization, id: me.json().id as string };
	}
	const owner = await register();
	const admin = await register();
	await pool.query("UPDATE accounts SET role='admin' WHERE id=$1", [admin.id]);
	// A pro plan admits several active jobs of one kind.
	await pool.query("UPDATE accounts SET plan='pro' WHERE id=$1", [owner.id]);

	const ajv = new Ajv2020();
	ajv.addFormat("uuid", /^[0-9a-f-]{36}$/);
	ajv.addFormat(
		"date-time",
		(value: string) => !Number.isNaN(Date.parse(value)),
	);
	const ownerSchema = ajv.compile(
		spec.paths["/v1/pdfs/{id}"].get.responses[200].content["application/json"]
			.schema,
	);
	const worksheetStatus = ajv.compile(
		spec.paths["/v1/jobs/{id}"].get.responses[200].content["application/json"]
			.schema,
	);
	const adminSchema = ajv.compile(
		spec.paths["/v1/admin/jobs"].get.responses[200].content["application/json"]
			.schema,
	);

	const submit = async (request: Parameters<typeof enqueue>[3]) => {
		const job = await enqueue(pool, owner.id, randomUUID(), request);
		assert.ok(job);
		return job.id;
	};
	const state = async (id: string) =>
		(
			await pool.query(
				`SELECT j.status,j.failures,j.failure_reason,q.failures AS queued_failures,
 q.lease_id IS NOT NULL AS leased,extract(epoch FROM q.available_at-clock_timestamp()) AS wait
 FROM jobs j LEFT JOIN job_queue q ON q.job_id=j.id WHERE j.id=$1`,
				[id],
			)
		).rows[0];
	const makeDue = (id: string) =>
		pool.query("UPDATE job_queue SET available_at=now() WHERE job_id=$1", [id]);
	const read = async (path: string, id: string) => {
		const res = await app.inject({
			url: `${path}/${id}`,
			headers: { authorization: owner.authorization },
		});
		assert.equal(res.statusCode, 200);
		return res.json();
	};
	// GET /v1/admin/jobs is where failures and failure_reason are exposed.
	const listed = async (id: string) => {
		const res = await app.inject({
			url: "/v1/admin/jobs",
			headers: { authorization: admin.authorization },
		});
		assert.equal(res.statusCode, 200);
		assert.ok(adminSchema(res.json()), ajv.errorsText(adminSchema.errors));
		const item = res.json().items.find((j: { id: string }) => j.id === id);
		return {
			status: item.status,
			failures: item.failures,
			failure_reason: item.failure_reason,
		};
	};
	const events = async (id: string) =>
		(
			await pool.query(
				`SELECT 'analytics:'||name||':'||coalesce(outcome,'') AS row FROM analytics_events WHERE subject_id=$1
 UNION ALL SELECT 'outbox:'||event FROM notification_outbox WHERE job_id=$1 ORDER BY 1`,
				[id],
			)
		).rows.map((r) => r.row);

	await t.test(
		"a retryable failure is retried until the attempt limit",
		async () => {
			const id = await submit({ kind: "pdf", html: "<p>x</p>" });
			posts = 0;
			mode = "down";
			assert.equal(await processOne(pool, { pdf }), true);
			let row = await state(id);
			assert.equal(row.status, "queued");
			assert.equal(row.queued_failures, 1);
			assert.equal(row.leased, false);
			// First backoff is 15 seconds, so the job is not claimable yet.
			assert.ok(row.wait > 13 && row.wait <= 15, String(row.wait));
			assert.equal(await processOne(pool, { pdf }), false);
			const pending = await read("/v1/pdfs", id);
			assert.deepEqual(pending, { id, kind: "pdf", status: "queued" });
			assert.ok(ownerSchema(pending));
			// While queued, the admin list reports the live count from the queue.
			assert.deepEqual(await listed(id), {
				status: "queued",
				failures: 1,
				failure_reason: null,
			});

			await makeDue(id);
			assert.equal(await processOne(pool, { pdf }), true);
			row = await state(id);
			assert.equal(row.queued_failures, 2);
			assert.ok(row.wait > 58 && row.wait <= 60, String(row.wait));
			// Retries are not terminal: no finished event or notification yet.
			assert.deepEqual(await events(id), []);

			await makeDue(id);
			assert.equal(await processOne(pool, { pdf }), true);
			row = await state(id);
			assert.equal(row.status, "failed");
			assert.equal(row.failures, 3);
			assert.equal(row.failure_reason, "upstream_unavailable");
			assert.equal(
				row.queued_failures,
				null,
				"dead-lettered jobs leave the queue",
			);
			assert.equal(posts, 3);
			assert.equal(await processOne(pool, { pdf }), false);

			const failed = await read("/v1/pdfs", id);
			assert.deepEqual(failed, {
				id,
				kind: "pdf",
				status: "failed",
			});
			assert.ok(ownerSchema(failed), ajv.errorsText(ownerSchema.errors));
			assert.deepEqual(await events(id), ["outbox:job.failed"]);

			assert.deepEqual(await listed(id), {
				status: "failed",
				failures: 3,
				failure_reason: "upstream_unavailable",
			});
		},
	);

	await t.test(
		"a downstream failure or unusable output fails at once",
		async () => {
			for (const [answer, reason] of [
				["failed", "upstream_failed"],
				["not_pdf", "invalid_output"],
			] as const) {
				const id = await submit({ kind: "pdf", html: "<p>x</p>" });
				mode = answer;
				assert.equal(await processOne(pool, { pdf }), true);
				const row = await state(id);
				assert.equal(row.status, "failed", answer);
				assert.equal(row.failure_reason, reason);
				assert.equal(row.failures, 1);
				assert.equal(row.queued_failures, null);
				assert.deepEqual(await listed(id), {
					status: "failed",
					failures: 1,
					failure_reason: reason,
				});
			}
		},
	);

	await t.test(
		"a retry that succeeds keeps the failure count and no reason",
		async () => {
			const id = await submit({ kind: "pdf", html: "<p>x</p>" });
			mode = "down";
			assert.equal(await processOne(pool, { pdf }), true);
			mode = "ok";
			await makeDue(id);
			assert.equal(await processOne(pool, { pdf }), true);
			const row = await state(id);
			assert.equal(row.status, "succeeded");
			assert.equal(row.failures, 1);
			assert.equal(row.failure_reason, null);
			const done = await read("/v1/pdfs", id);
			assert.equal(done.status, "succeeded");
			assert.ok(ownerSchema(done), ajv.errorsText(ownerSchema.errors));
		},
	);

	await t.test("the attempt limit is configurable", async () => {
		const id = await submit({ kind: "pdf", html: "<p>x</p>" });
		mode = "down";
		assert.equal(await processOne(pool, { pdf }, 1), true);
		const row = await state(id);
		assert.equal(row.status, "failed");
		assert.equal(row.failures, 1);
		assert.equal(row.failure_reason, "upstream_unavailable");
	});

	await t.test(
		"expired leases count as attempts and dead-letter as lease_expired",
		async () => {
			const id = await submit({
				kind: "worksheet",
				topic: "Optics",
				question_count: 1,
			});
			const expire = () =>
				pool.query(
					"UPDATE job_queue SET available_at=now()-interval '1 second' WHERE job_id=$1",
					[id],
				);
			const first = await claim(pool, 60, ["worksheet"]);
			assert.equal(first?.id, id);
			await expire();
			const second = await claim(pool, 60, ["worksheet"]);
			assert.equal(second?.id, id);
			assert.equal((await state(id)).queued_failures, 1);
			await expire();
			const third = await claim(pool, 60, ["worksheet"]);
			assert.equal(third?.id, id);
			assert.equal((await state(id)).queued_failures, 2);
			await expire();
			// The third expired lease is the last allowed attempt.
			assert.equal(await claim(pool, 60, ["worksheet"]), undefined);
			const row = await state(id);
			assert.equal(row.status, "failed");
			assert.equal(row.failures, 3);
			assert.equal(row.failure_reason, "lease_expired");
			assert.ok(third);
			assert.equal(await finish(pool, third, "succeeded", {}), false);
			const status = await read("/v1/jobs", id);
			assert.deepEqual(status, { id, kind: "worksheet", status: "failed" });
			assert.deepEqual(await listed(id), {
				status: "failed",
				failures: 3,
				failure_reason: "lease_expired",
			});
			assert.ok(
				worksheetStatus(status),
				ajv.errorsText(worksheetStatus.errors),
			);
			assert.deepEqual(await events(id), [
				"analytics:worksheet.finished:failed",
				"analytics:worksheet.requested:",
				"outbox:job.failed",
			]);
		},
	);

	await t.test(
		"a released grading checkpoint is not a failed attempt",
		async () => {
			const id = await submit({ kind: "evaluation", script: "1+1=2" });
			const remote = randomUUID();
			for (let poll = 0; poll < 5; poll++) {
				await makeDue(id);
				const lease = await claim(pool, 60, ["evaluation"]);
				assert.equal(lease?.id, id);
				await checkpointGrading(pool, lease, remote, true);
			}
			const row = await state(id);
			assert.equal(row.queued_failures, 0);
			assert.equal(row.status, "running");
		},
	);
});
