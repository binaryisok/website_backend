import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { Pool } from "pg";
import { migrate } from "../src/db.js";
import { enqueue, lookup } from "../src/queue.js";
import { processOne } from "../src/workers/jobs.js";

test("SIGKILL after hunt resumes the same grading job without another submission", {
	timeout: 20000,
}, async (t) => {
	const pool = new Pool({ connectionString: process.env.DATABASE_URL });
	t.after(() => pool.end());
	await migrate(pool);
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
	const id = randomUUID();
	const phases = ["locate", "hunt", "grade", "verify"];
	const completed: string[] = [];
	let submissions = 0;
	let notify!: () => void;
	const midway = new Promise<void>((resolve) => {
		notify = resolve;
	});
	const server = createServer((req, res) => {
		assert.equal(req.headers["x-user-id"], owner.id);
		const reply = { id, kind: "grading", status: "running" };
		if (req.method === "POST") {
			submissions++;
			assert.equal(req.headers["idempotency-key"], job.id);
			req.resume();
			return res.end(JSON.stringify(reply));
		}
		assert.equal(req.url, "/internal/v1/grading/" + id);
		completed.push(phases[completed.length]);
		if (completed.length === 2) {
			notify();
			return;
		}
		res.end(
			JSON.stringify(
				completed.length === 4
					? { ...reply, status: "succeeded", result: "verified" }
					: reply,
			),
		);
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	t.after(() => {
		server.closeAllConnections();
		server.close();
	});
	const address = server.address();
	assert(address && typeof address !== "string");
	const llm = { url: "http://127.0.0.1:" + address.port, secret: randomUUID() };
	const child = spawn(
		process.execPath,
		["--import", "tsx", "test/grading-worker.ts"],
		{
			env: {
				...process.env,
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
		midway,
		exit.then(() => {
			throw Error("Worker exited early");
		}),
	]);
	child.kill("SIGKILL");
	assert.equal((await exit)[1], "SIGKILL");
	const {
		rows: [checkpoint],
	} = await pool.query(
		"UPDATE job_queue SET available_at=now() WHERE job_id=$1 RETURNING grading_id",
		[job.id],
	);
	assert.equal(checkpoint.grading_id, id);
	assert(await processOne(pool, { llm }));
	assert.deepEqual(completed, phases);
	assert.equal(submissions, 1);
	assert.deepEqual((await lookup(pool, owner.id, job.id))?.result, {
		feedback: "verified",
	});
});
