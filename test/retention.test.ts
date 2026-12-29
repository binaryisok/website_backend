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
