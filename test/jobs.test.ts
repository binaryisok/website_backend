import { worker } from "../src/workers/jobs.js";
import { worksheet } from "../src/workers/worksheet.js";
import { setTimeout as delay } from "node:timers/promises";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { Ajv2020 } from "ajv/dist/2020.js";
import { Pool } from "pg";
import { buildApp } from "../src/app.js";
import { migrate } from "../src/db.js";
import { claim, finish, validateLease } from "../src/queue.js";

test("worker lease duration is bounded in whole seconds", () => {
	for (const seconds of [-1, 0, 0.5, NaN, Infinity, 3601])
		assert.throws(() => validateLease(seconds), RangeError);
	for (const seconds of [1, 60, 3600])
		assert.equal(validateLease(seconds), seconds);
});

test("worksheet submission, replay, ownership and lease recovery", async (t) => {
	const connectionString = process.env.DATABASE_URL;
	assert.ok(connectionString);
	const schema = `jobs_${randomBytes(8).toString("hex")}`;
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
	const spec = JSON.parse(readFileSync("openapi.json", "utf8"));
	const ajv = new Ajv2020();
	ajv.addFormat("uuid", /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/);
	const created = ajv.compile(
		spec.paths["/v1/jobs"].post.responses[202].content["application/json"]
			.schema,
	);
	const fetched = ajv.compile(
		spec.paths["/v1/jobs/{id}"].get.responses[200].content["application/json"]
			.schema,
	);
	async function register() {
		const payload = {
			email: `${randomUUID()}@example.org`,
			password: randomUUID(),
		};
		assert.equal(
			(
				await app.inject({
					method: "POST",
					url: "/v1/auth/register",
					payload: { ...payload, age_attested: true, client_surface: "web" },
				})
			).statusCode,
			201,
		);
		const token = (
			await app.inject({ method: "POST", url: "/v1/auth/login", payload })
		).json().access_token as string;
		return `Bearer ${token}`;
	}
	const owner = await register();
	const peer = await register();
	const key = randomUUID();
	const payload = {
		kind: "worksheet",
		topic: "Electrostatics",
		question_count: 10,
	};
	function post(
		authorization: string,
		body: object = payload,
		token: string | undefined = key,
	) {
		return app.inject({
			method: "POST",
			url: "/v1/jobs",
			payload: body,
			headers: {
				authorization,
				...(token ? { "idempotency-key": token } : {}),
			},
		});
	}
	function get(authorization: string, id: string, accept = "application/json") {
		return app.inject({
			method: "GET",
			url: `/v1/jobs/${id}`,
			headers: { authorization, accept },
		});
	}
	assert.equal((await post("")).statusCode, 401);
	for (const invalid of ["", "bad key", "x".repeat(129)]) {
		assert.equal((await post(owner, payload, invalid)).statusCode, 400);
	}
	for (const change of [
		{ kind: "other" },
		{ question_count: 0 },
		{ question_count: 51 },
		{ question_count: "1" },
		{ topic: " " },
		{ topic: "\0" },
		{ topic: "\ud800" },
		{ status: "running" },
	]) {
		assert.equal(
			(await post(owner, { ...payload, ...change })).statusCode,
			400,
		);
	}
	assert.equal(await claim(pool), undefined);
	const responses = await Promise.all(
		Array.from({ length: 6 }, () => post(owner)),
	);
	const id = responses[0].json().id;
	for (const response of responses) {
		assert.equal(response.statusCode, 202);
		assert.ok(created(response.json()));
		assert.deepEqual(response.json(), {
			id,
			kind: "worksheet",
			status: "queued",
		});
	}
	const conflict = await post(owner, { ...payload, topic: "Optics" });
	assert.equal(conflict.statusCode, 409);
	assert.equal(conflict.json().code, "CONFLICT");
	assert.equal((await get(peer, id)).statusCode, 404);
	assert.equal((await get(owner, randomUUID())).statusCode, 404);
	assert.equal((await get(owner, "invalid")).statusCode, 400);
	assert.equal((await get("", id)).statusCode, 401);
	const second = await post(peer);
	assert.equal(second.statusCode, 202);
	const other = second.json().id;
	assert.notEqual(other, id);

	const claims = await Promise.all([claim(pool), claim(pool), claim(pool)]);
	const first = claims.find((job) => job?.id === id);
	const next = claims.find((job) => job?.id === other);
	assert.ok(first && next);
	assert.equal(claims.filter(Boolean).length, 2);
	assert.deepEqual(first.request, payload);
	assert.equal((await get(owner, id)).json().status, "running");
	await pool.query("UPDATE job_queue SET available_at=now() WHERE job_id=$1", [
		id,
	]);
	assert.equal(await finish(pool, first, "failed"), false);
	const replacement = await claim(pool);
	assert.ok(replacement);
	assert.equal(replacement.id, id);
	assert.notEqual(replacement.lease_id, first.lease_id);
	assert.equal(await finish(pool, first, "failed"), false);
	assert.equal(await finish(pool, replacement, "succeeded"), true);
	assert.equal(await finish(pool, replacement, "failed"), false);
	assert.equal(await finish(pool, next, "failed"), true);
	for (const [user, job, status] of [
		[owner, id, "succeeded"],
		[peer, other, "failed"],
	] as const) {
		const result = await get(user, job);
		assert.equal(result.statusCode, 200);
		assert.ok(fetched(result.json()));
		assert.deepEqual(result.json(), { id: job, kind: "worksheet", status });
		assert.deepEqual((await post(user)).json(), result.json());
	}
	assert.equal(await claim(pool), undefined);
	const log = t.mock.method(console, "info", () => {});
	const submitted = await post(peer, payload, randomUUID());
	const pending = submitted.json();
	const stop = worker(pool, {});
	try {
		for (let i = 0; i < 100; i++) {
			const response = (await get(peer, pending.id)).json();
			if (response.status === "succeeded") break;
			await delay(50);
		}
	} finally {
		await stop();
	}
	const records = log.mock.calls
		.map(({ arguments: [line] }) => JSON.parse(line))
		.filter((r) => r.request_id === submitted.headers["x-request-id"]);
	log.mock.restore();
	assert.equal(records.length, 2);
	const account_id = next.account_id;
	for (const record of records)
		assert.ok(Number.isFinite(record.duration_ms) && record.duration_ms >= 0);
	const request_id = submitted.headers["x-request-id"];
	// The job log continues the creating request's trace.
	const trace_id = records[0].trace_id;
	assert.match(trace_id, /^[0-9a-f]{32}$/);
	assert.deepEqual(records, [
		{
			request_id,
			trace_id,
			account_id,
			method: "POST",
			route: "/v1/jobs",
			status: 202,
			duration_ms: records[0].duration_ms,
		},
		{
			request_id,
			trace_id,
			account_id,
			job_id: pending.id,
			route: "worksheet",
			status: "succeeded",
			duration_ms: records[1].duration_ms,
		},
	]);
	const legacy = (await get(peer, pending.id)).json();
	assert.equal(fetched(legacy), true);
	assert.equal("result" in legacy, false);
	const media = "application/vnd.study.worksheet+json";
	const download = await get(peer, pending.id, media);
	assert.ok(download.headers["content-type"]?.startsWith(media));
	const done = download.json();
	assert.equal(
		ajv.validate(
			spec.paths["/v1/jobs/{id}"].get.responses[200].content[media].schema,
			done,
		),
		true,
	);
	assert.equal(done.status, "succeeded");
	assert.equal(done.result.topic, payload.topic);
	assert.equal(done.result.questions.length, 10);
	assert.match(done.result.questions[9].answer, /^90 mN/);
	assert.equal((await get(owner, pending.id)).statusCode, 404);
	assert.equal(await claim(pool), undefined);
	assert.equal((await post(peer, payload, randomUUID())).statusCode, 202);
	const burst = () =>
		Promise.all(
			Array.from({ length: 6 }, () => post(owner, payload, randomUUID())),
		);
	const free = await burst();
	assert.equal(free.filter((r) => r.statusCode === 202).length, 1);
	assert.equal(
		free.filter((r) => r.statusCode === 429 && r.json().code === "CONFLICT")
			.length,
		5,
	);
	assert.equal((await post(owner)).statusCode, 202);
	await pool.query(
		"UPDATE accounts SET plan='pro' WHERE id=(SELECT account_id FROM jobs WHERE id=$1)",
		[id],
	);
	assert.equal((await burst()).filter((r) => r.statusCode === 202).length, 3);
	await pool.query("UPDATE accounts SET plan='free'");
	await pool.query("UPDATE jobs SET status='failed'");
	for (let i = 5; i < 10; i++) {
		assert.equal((await post(owner, payload, randomUUID())).statusCode, 202);
		await pool.query("UPDATE jobs SET status='failed'");
	}
	assert.equal((await post(owner, payload, randomUUID())).statusCode, 429);
	await pool.query("UPDATE jobs SET created_at=now()-interval '2 minutes'");
	assert.equal((await post(owner, payload, randomUUID())).statusCode, 202);
});

import { passwordBudget } from "../src/admission.js";
test("password budget resets and isolates clients", () => {
	const allow = passwordBudget();
	for (let i = 0; i < 100; i++) assert(allow("a", 0));
	assert(!allow("a", 59999));
	assert(allow("b", 59999));
	assert(allow("a", 60000));
});

test("worksheet prompts stay distinct at the request limit", () => {
	for (const topic of ["Optics", "Quadratic equations", "Organic chemistry"]) {
		const { questions } = worksheet({
			kind: "worksheet",
			topic,
			question_count: 50,
		});
		assert.equal(new Set(questions.map((q) => q.prompt)).size, 50);
	}
});
