import assert from "node:assert/strict";
import { randomUUID, randomBytes } from "node:crypto";
import test from "node:test";
import { Pool } from "pg";
import { migrate } from "../src/db.js";
import { purgeArtifacts, retentionDays } from "../src/workers/retention.js";

test("retention defaults to ninety days and rejects unsafe configuration", () => {
	assert.equal(retentionDays(), 90);
	assert.equal(retentionDays("14"), 14);
	for (const value of ["", "0", "-1", "1.5", "90d", "1e2"])
		assert.throws(() => retentionDays(value));
});

test("daily retention deletes expired job data, queue rows, transcripts and audio but keeps text and recent artifacts", async (t) => {
	const pool = new Pool({ connectionString: process.env.DATABASE_URL });
	t.after(() => pool.end());
	await migrate(pool);
	const id = randomUUID(),
		conversation = randomUUID();
	await pool.query(
		"INSERT INTO accounts(id,email,password_salt,password_hash,age_attested_at,client_surface) VALUES($1,$2,$3,$4,now(),'web')",
		[id, id + "@example.org", randomBytes(16), randomBytes(64)],
	);
	await pool.query(
		"INSERT INTO tutor_conversations(id,account_id,last_event_id) VALUES($1,$2,8)",
		[conversation, id],
	);
	const oldJobs: string[] = [];
	for (const days of [91, 89]) {
		for (const kind of ["evaluation", "pdf", "worksheet"]) {
			const job = randomUUID();
			if (days === 91) oldJobs.push(job);
			await pool.query(
				"INSERT INTO jobs(id,account_id,idempotency_key,request,result,created_at) VALUES($1,$2,$3,$4,$5,now()-make_interval(days=>$6))",
				[job, id, randomUUID(), { kind }, { content: randomUUID() }, days],
			);
			await pool.query("INSERT INTO job_queue(job_id,kind) VALUES($1,$2)", [
				job,
				kind,
			]);
		}
		for (const [index, type] of [
			"transcript",
			"audio",
			"audio_chunk",
			"delta",
		].entries()) {
			await pool.query(
				"INSERT INTO tutor_events(conversation_id,event_id,response,created_at) VALUES($1,$2,$3,now()-make_interval(days=>$4))",
				[
					conversation,
					index + (days === 91 ? 1 : 5),
					{ type, data: randomUUID() },
					days,
				],
			);
		}
	}
	const expected = {
		evaluation: 1,
		pdf: 1,
		worksheet: 1,
		transcript: 1,
		audio: 1,
		audio_chunk: 1,
	};
	const runs = await Promise.all([
		purgeArtifacts(pool, 90, true),
		purgeArtifacts(pool, 90, true),
	]);
	assert.deepEqual(runs.filter(Boolean), [expected]);
	const audit = await pool.query(
		"SELECT retention_days,counts FROM retention_audit",
	);
	assert.deepEqual(audit.rows, [{ retention_days: 90, counts: expected }]);
	assert.deepEqual(await purgeArtifacts(pool, 90), {});
	assert.equal(
		(await pool.query("SELECT FROM jobs WHERE id=ANY($1)", [oldJobs])).rowCount,
		0,
	);
	assert.equal(
		(await pool.query("SELECT FROM job_queue WHERE job_id=ANY($1)", [oldJobs]))
			.rowCount,
		0,
	);
	assert.equal(
		(
			await pool.query(
				"SELECT FROM jobs JOIN job_queue ON job_id=id WHERE account_id=$1",
				[id],
			)
		).rowCount,
		3,
	);
	assert.deepEqual(
		(
			await pool.query(
				"SELECT event_id FROM tutor_events WHERE conversation_id=$1 ORDER BY event_id",
				[conversation],
			)
		).rows.map((r) => r.event_id),
		[4, 5, 6, 7, 8],
	);
	await pool.query("DELETE FROM accounts WHERE id=$1", [id]);
});

import { buildApp } from "../src/app.js";
import { enqueue, claim, finish } from "../src/queue.js";

test("90-day cleanup removes stored transcript, TTS and rendered PDF from downloads and status, preserving recent data", async (t) => {
	const schema = "expiry_" + randomBytes(8).toString("hex");
	const pool = new Pool({
		connectionString: process.env.DATABASE_URL,
		options: "-c search_path=" + schema,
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
	const payload = {
		email: randomUUID() + "@example.org",
		password: randomUUID(),
	};
	const registration = await app.inject({
		method: "POST",
		url: "/v1/auth/register",
		payload: { ...payload, age_attested: true, client_surface: "web" },
	});
	assert.equal(registration.statusCode, 201);
	const login = await app.inject({
		method: "POST",
		url: "/v1/auth/login",
		payload,
	});
	const headers = { authorization: "Bearer " + login.json().access_token };
	const get = (url: string) => app.inject({ method: "GET", url, headers });
	const owner = (await get("/v1/auth/me")).json().id;
	const conversation = randomUUID();
	await pool.query(
		"INSERT INTO tutor_conversations(id,account_id,last_event_id,protocol) VALUES($1,$2,4,2)",
		[conversation, owner],
	);
	async function artifacts(days: number, offset: number) {
		const html = "<p>" + randomUUID() + "</p>";
		const pdf_base64 = Buffer.from("%PDF-1.7\n" + randomUUID()).toString(
			"base64",
		);
		const audio_b64 = randomBytes(32).toString("base64");
		const text = randomUUID();
		const job = await enqueue(pool, owner, randomUUID(), { kind: "pdf", html });
		assert.ok(job);
		const lease = await claim(pool);
		assert.ok(lease);
		assert.equal(lease.id, job.id);
		assert.ok(await finish(pool, lease, "succeeded", { pdf_base64 }));
		await pool.query(
			"UPDATE jobs SET created_at=now()-make_interval(days=>$2) WHERE id=$1",
			[job.id, days],
		);
		for (const [index, response] of [
			{ type: "transcript", text, utterance_id: randomUUID(), final: true },
			{
				type: "audio_chunk",
				audio_b64,
				codec: "pcm16_24k",
				message_id: randomUUID(),
				seq: 0,
				final: true,
			},
		].entries()) {
			await pool.query(
				"INSERT INTO tutor_events VALUES($1,$2,$3,now()-make_interval(days=>$4))",
				[conversation, offset + index, response, days],
			);
		}
		return { id: job.id, html, pdf_base64, text, audio_b64 };
	}
	const old = await artifacts(91, 1);
	const recent = await artifacts(89, 3);
	const download = async () => {
		const response = await get("/v1/account/export");
		assert.equal(response.statusCode, 200);
		return response.json();
	};
	const before = await download();
	assert.equal(before.render_references.length, 2);
	for (const value of Object.values(old))
		assert.ok(JSON.stringify(before).includes(value));
	assert.deepEqual(await purgeArtifacts(pool, retentionDays()), {
		pdf: 1,
		transcript: 1,
		audio_chunk: 1,
	});
	const after = await download();
	assert.deepEqual(
		after.render_references.map((r: { job_id: string }) => r.job_id),
		[recent.id],
	);
	for (const value of Object.values(old))
		assert.ok(!JSON.stringify(after).includes(value));
	for (const value of Object.values(recent))
		assert.ok(JSON.stringify(after).includes(value));
	assert.equal((await get("/v1/pdfs/" + old.id)).statusCode, 404);
	assert.equal(
		(await get("/v1/pdfs/" + recent.id)).json().result.pdf_base64,
		recent.pdf_base64,
	);
	// Exercise database cascades independently of the worker's explicit audit counts.
	await enqueue(pool, owner, randomUUID(), {
		kind: "worksheet",
		topic: "Optics",
		question_count: 1,
	});
	await pool.query("INSERT INTO tutor_usage VALUES($1,current_date,1)", [
		owner,
	]);
	await pool.query(
		"INSERT INTO tutor_turns(conversation_id,client_message_id,fingerprint,account_id) VALUES($1,$2,$3,$4)",
		[conversation, randomUUID(), randomUUID(), owner],
	);
	const tables = [
		"sessions",
		"jobs",
		"job_queue",
		"tutor_usage",
		"tutor_conversations",
		"tutor_events",
		"tutor_turns",
	];
	for (const table of tables)
		assert.ok((await pool.query(`SELECT FROM ${table}`)).rowCount, table);
	await pool.query("DELETE FROM accounts WHERE id=$1", [owner]);
	for (const table of tables)
		assert.equal((await pool.query(`SELECT FROM ${table}`)).rowCount, 0, table);
});
