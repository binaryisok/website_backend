import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import { test } from "node:test";
import { Pool } from "pg";
import { buildApp } from "../src/app.js";
import { migrate } from "../src/db.js";
import { enqueue, lookup } from "../src/queue.js";
import { processOne } from "../src/workers/jobs.js";

// A retried job submission must never start a second charged grading run.
// The account-scoped Idempotency-Key guards the public POST, and the job UUID
// guards the downstream submission across lease redelivery.

async function isolated(t: test.TestContext) {
	const connectionString = process.env.DATABASE_URL;
	assert.ok(connectionString);
	const schema = `idem_${randomBytes(8).toString("hex")}`;
	const pool = new Pool({
		connectionString,
		options: `-c search_path=${schema}`,
	});
	await pool.query(`CREATE SCHEMA ${schema}`);
	await migrate(pool);
	t.after(async () => {
		try {
			await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
		} finally {
			await pool.end();
		}
	});
	const url = new URL(connectionString);
	url.searchParams.set("options", `-c search_path=${schema}`);
	return { pool, connectionString: url.href };
}

async function listen(
	t: test.TestContext,
	handler: (
		method: string,
		path: string,
		headers: Record<string, string | string[] | undefined>,
		body: string,
		res: ServerResponse,
	) => void,
) {
	const server = createServer(async (req, res) => {
		let body = "";
		for await (const chunk of req) body += chunk;
		handler(req.method ?? "", req.url ?? "", req.headers, body, res);
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	t.after(() => {
		server.closeAllConnections();
		server.close();
	});
	const address = server.address();
	assert(address && typeof address !== "string");
	return `http://127.0.0.1:${address.port}`;
}

test("retried evaluation submissions replay one job and one grading charge", {
	timeout: 20000,
}, async (t) => {
	const { pool } = await isolated(t);
	const meter = {
		requests: 0,
		tokens: 0,
		request_limit: 10,
		token_limit: 1000,
		resets_at: Math.ceil(Date.now() / 60000) * 60,
	};
	let usageDown = false;
	let usageReads = 0;
	const gradingKeys: string[] = [];
	const remote = randomUUID();
	const url = await listen(t, (method, path, headers, body, res) => {
		if (path === "/internal/v1/usage") {
			usageReads++;
			if (usageDown) return res.writeHead(500).end();
			return res.end(JSON.stringify(meter));
		}
		const done = {
			id: remote,
			kind: "grading",
			status: "succeeded",
			result: "graded",
		};
		if (method === "POST" && path === "/internal/v1/grading") {
			gradingKeys.push(String(headers["idempotency-key"]));
			assert.deepEqual(JSON.parse(body), { script: "x=1" });
			return res.writeHead(202).end(JSON.stringify(done));
		}
		res.writeHead(404).end();
	});
	const llm = { url, secret: randomBytes(32).toString("hex") };
	const app = buildApp({ pool, secret: randomBytes(32).toString("hex"), llm });
	t.after(() => app.close());
	const credentials = {
		email: `${randomUUID()}@example.org`,
		password: randomUUID(),
	};
	const registered = await app.inject({
		method: "POST",
		url: "/v1/auth/register",
		payload: { ...credentials, age_attested: true, client_surface: "web" },
	});
	assert.equal(registered.statusCode, 201);
	const login = await app.inject({
		method: "POST",
		url: "/v1/auth/login",
		payload: credentials,
	});
	const authorization = `Bearer ${login.json().access_token}`;
	const key = randomUUID();
	const submit = (
		idempotency = key,
		payload: object = { script: "x=1" },
		path = "/v1/evaluations",
	) =>
		app.inject({
			method: "POST",
			url: path,
			payload,
			headers: { authorization, "idempotency-key": idempotency },
		});
	const jobCount = async () =>
		Number((await pool.query("SELECT count(*) FROM jobs")).rows[0].count);

	// Concurrent retries of one submission create a single queued job.
	const burst = await Promise.all(Array.from({ length: 8 }, () => submit()));
	const accepted = burst[0].json();
	for (const response of burst) {
		assert.equal(response.statusCode, 202);
		assert.deepEqual(response.json(), accepted);
	}
	assert.equal(accepted.status, "queued");
	assert.equal(await jobCount(), 1);

	// A replay is not new model work. It skips the budget gate entirely.
	meter.requests = meter.request_limit;
	let reads = usageReads;
	const exhausted = await submit();
	assert.equal(exhausted.statusCode, 202);
	assert.deepEqual(exhausted.json(), accepted);
	assert.equal(usageReads, reads);
	const blocked = await submit(randomUUID());
	assert.equal(blocked.statusCode, 429);
	assert.equal(blocked.json().code, "CONFLICT");
	assert.equal(usageReads, reads + 1);

	// Reusing the key for different work conflicts before any budget read.
	reads = usageReads;
	for (const [path, payload] of [
		["/v1/evaluations", { script: "x=2" }],
		["/v1/pdfs", { html: "<p>x=1</p>" }],
		["/v1/jobs", { kind: "worksheet", topic: "Optics", question_count: 1 }],
	] as const) {
		const reused = await submit(key, payload, path);
		assert.equal(reused.statusCode, 409);
		assert.equal(reused.json().code, "CONFLICT");
		assert.ok(reused.json().request_id);
	}
	assert.equal(usageReads, reads);

	// An unavailable usage service blocks new work but never a replay.
	usageDown = true;
	assert.deepEqual((await submit()).json(), accepted);
	assert.equal((await submit(randomUUID())).statusCode, 503);
	assert.equal(await jobCount(), 1);
	usageDown = false;

	// The worker submits the job once, keyed by the job UUID.
	assert.equal(await processOne(pool, { llm }), true);
	assert.equal(await processOne(pool, { llm }), false);
	assert.deepEqual(gradingKeys, [accepted.id]);
	const replay = await submit();
	assert.equal(replay.statusCode, 202);
	assert.deepEqual(replay.json(), { ...accepted, status: "succeeded" });
	const result = await app.inject({
		url: `/v1/evaluations/${accepted.id}`,
		headers: { authorization },
	});
	assert.deepEqual(result.json().result, { feedback: "graded" });
	assert.equal(await processOne(pool, { llm }), false);
	assert.deepEqual(gradingKeys, [accepted.id]);
	assert.equal(await jobCount(), 1);
});

test("redelivery after a crash before checkpoint reuses the downstream key", {
	timeout: 20000,
}, async (t) => {
	const { pool, connectionString } = await isolated(t);
	const {
		rows: [owner],
	} = await pool.query(
		"INSERT INTO accounts(email,password_salt,password_hash) VALUES($1,decode(md5(random()::text),'hex'),decode(md5(random()::text),'hex')) RETURNING id",
		[randomUUID()],
	);
	const job = await enqueue(pool, owner.id, randomUUID(), {
		kind: "evaluation",
		script: "1+1=2",
	});
	assert(job);
	const remote = randomUUID();
	const submissions: string[] = [];
	let received!: () => void;
	const first = new Promise<void>((resolve) => {
		received = resolve;
	});
	const url = await listen(t, (method, path, headers, _body, res) => {
		assert.equal(headers["x-user-id"], owner.id);
		assert.equal(method, "POST");
		assert.equal(path, "/internal/v1/grading");
		submissions.push(String(headers["idempotency-key"]));
		// The first worker dies after the orchestrator accepted the work and
		// before the backend stored the remote ID.
		if (submissions.length === 1) return received();
		res.end(
			JSON.stringify({
				id: remote,
				kind: "grading",
				status: "succeeded",
				result: "verified",
			}),
		);
	});
	const llm = { url, secret: randomUUID() };
	const child = spawn(
		process.execPath,
		["--import", "tsx", "test/grading-worker.ts"],
		{
			env: {
				...process.env,
				DATABASE_URL: connectionString,
				TEST_GRADING_URL: llm.url,
				TEST_GRADING_SECRET: llm.secret,
			},
			stdio: "inherit",
		},
	);
	t.after(() => {
		child.kill("SIGKILL");
	});
	const exit = once(child, "exit");
	await Promise.race([
		first,
		exit.then(() => {
			throw Error("Worker exited early");
		}),
	]);
	child.kill("SIGKILL");
	assert.equal((await exit)[1], "SIGKILL");
	const {
		rows: [lease],
	} = await pool.query(
		"UPDATE job_queue SET available_at=now() WHERE job_id=$1 RETURNING grading_id",
		[job.id],
	);
	assert.equal(lease.grading_id, null);
	assert.equal(await processOne(pool, { llm }), true);
	assert.deepEqual(submissions, [job.id, job.id]);
	const done = await lookup(pool, owner.id, job.id);
	assert.equal(done?.status, "succeeded");
	assert.deepEqual(done?.result, { feedback: "verified" });
});
