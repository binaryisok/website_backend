import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { Pool } from "pg";
import { migrate } from "../src/db.js";
import { startPurge } from "../src/workers/purge.js";

// Every table the migrations create, by how long its rows live. A new table
// fails this test until it is classified here and covered below.
const expiring = [
	"analytics_events",
	"job_queue",
	"jobs",
	"notification_outbox",
	"tutor_events",
];
const shortLived = ["account_exports", "email_tokens"];
const kept = [
	"accounts",
	"audit_log",
	"deletion_audit",
	"erasure_ledger",
	"migrations",
	"retention_audit",
	"sessions",
	"tutor_conversations",
	"tutor_turns",
	"tutor_usage",
];
// CON-1 question bank content (migration 020) is never deleted. Staff
// columns are SET NULL and question_editors cascades with the account. The
// import job, not the purge, deletes a bundle once it is staged.
const content = [
	"content_import_bundles",
	"content_imports",
	"content_sources",
	"paper_items",
	"paper_revisions",
	"papers",
	"question_assets",
	"question_editors",
	"question_hashes",
	"question_revision_assets",
	"question_revisions",
	"question_search",
	"questions",
	"review_events",
	"taxonomy_chapters",
];
const media = ["transcript", "audio", "audio_chunk"];

test("the scheduled purge worker keeps every store for 90 days and removes it after, on a shifted clock", async (t) => {
	const suffix = randomBytes(8).toString("hex");
	const schema = `schedule_${suffix}`;
	const clock = `clock_${suffix}`;
	// now() and clock_timestamp() resolve to the clock schema before
	// pg_catalog, so column defaults, the worker's queries and the daily gate
	// all read the same shifted time.
	const pool = new Pool({
		connectionString: process.env.DATABASE_URL,
		options: `-c search_path=${schema},${clock},pg_catalog`,
		idleTimeoutMillis: 0,
	});
	const retention = process.env.RETENTION_DAYS;
	delete process.env.RETENTION_DAYS;
	let stop: (() => Promise<void>) | undefined;
	t.after(async () => {
		if (retention === undefined) delete process.env.RETENTION_DAYS;
		else process.env.RETENTION_DAYS = retention;
		try {
			await stop?.();
			await pool.query(`DROP SCHEMA IF EXISTS ${schema}, ${clock} CASCADE`);
		} finally {
			await pool.end();
		}
	});
	await pool.query(`CREATE SCHEMA ${clock}`);
	await pool.query(`CREATE TABLE ${clock}.setting (shift interval NOT NULL)`);
	await pool.query(`INSERT INTO ${clock}.setting VALUES ('0')`);
	await pool.query(`CREATE FUNCTION ${clock}.now() RETURNS timestamptz
 LANGUAGE sql STABLE AS $$SELECT pg_catalog.now()+shift FROM ${clock}.setting$$`);
	await pool.query(`CREATE FUNCTION ${clock}.clock_timestamp() RETURNS timestamptz
 LANGUAGE sql VOLATILE AS $$SELECT pg_catalog.clock_timestamp()+shift FROM ${clock}.setting$$`);
	await pool.query(`CREATE SCHEMA ${schema}`);
	await migrate(pool);
	async function shift(days: number, hours = 0, mins = 0) {
		await pool.query(
			`UPDATE ${clock}.setting SET shift=make_interval(days=>$1,hours=>$2,mins=>$3)`,
			[days, hours, mins],
		);
		const {
			rows: [{ ok }],
		} = await pool.query(
			"SELECT now()-pg_catalog.now()=make_interval(days=>$1,hours=>$2,mins=>$3) AS ok",
			[days, hours, mins],
		);
		assert.ok(ok);
	}

	const tables = (
		await pool.query(
			"SELECT table_name FROM information_schema.tables WHERE table_schema=$1 ORDER BY 1",
			[schema],
		)
	).rows.map((r) => r.table_name);
	assert.deepEqual(
		tables,
		[...expiring, ...shortLived, ...kept, ...content].sort(),
	);

	const account = randomUUID();
	await pool.query(
		`INSERT INTO accounts(id,email,password_salt,password_hash,age_attested_at,client_surface,pending_email,pending_email_requested_at)
 VALUES($1,$2,$3,$4,now(),'web',$5,now())`,
		[
			account,
			`${account}@example.org`,
			randomBytes(16),
			randomBytes(64),
			`${randomUUID()}@example.org`,
		],
	);
	// One row in every store, stamped by the column defaults at the current
	// shifted time. Returns the rows that must expire and the ones that stay.
	async function seed() {
		const jobs: string[] = [];
		for (const kind of ["worksheet", "evaluation", "pdf"]) {
			const job = randomUUID();
			jobs.push(job);
			await pool.query(
				"INSERT INTO jobs(id,account_id,idempotency_key,request,result) VALUES($1,$2,$3,$4,$5)",
				[job, account, randomUUID(), { kind }, { content: randomUUID() }],
			);
			await pool.query("INSERT INTO job_queue(job_id,kind) VALUES($1,$2)", [
				job,
				kind,
			]);
		}
		const conversations: string[] = [];
		for (const protocol of [1, 2]) {
			const conversation = randomUUID();
			conversations.push(conversation);
			await pool.query(
				"INSERT INTO tutor_conversations(id,account_id,last_event_id,protocol) VALUES($1,$2,4,$3)",
				[conversation, account, protocol],
			);
			for (const [index, type] of [...media, "message_end"].entries())
				await pool.query(
					"INSERT INTO tutor_events(conversation_id,event_id,response) VALUES($1,$2,$3)",
					[conversation, index + 1, { type, data: randomUUID() }],
				);
			await pool.query(
				"INSERT INTO tutor_turns(conversation_id,client_message_id,fingerprint,account_id,event_id,user_message) VALUES($1,$2,$3,$4,4,$5)",
				[conversation, randomUUID(), randomUUID(), account, { text: "Hi" }],
			);
		}
		const analytics: string[] = [];
		for (const [name, subject] of [
			["tutor.turn", conversations[1]],
			["voice.turn", conversations[1]],
			["worksheet.requested", jobs[0]],
			["grading.finished", jobs[1]],
		])
			analytics.push(
				(
					await pool.query(
						"INSERT INTO analytics_events(account_id,name,subject_id) VALUES($1,$2,$3) RETURNING id",
						[account, name, subject],
					)
				).rows[0].id,
			);
		// A pending delivery and a dead letter.
		const outbox = (
			await pool.query(
				`INSERT INTO notification_outbox(event,account_id,job_id,job_kind,dead_at,attempts)
 VALUES('job.succeeded',$1,$2,'pdf',NULL,0),('account.registered',$1,NULL,NULL,now(),12) RETURNING id`,
				[account, jobs[2]],
			)
		).rows.map((r) => r.id as string);
		await pool.query(
			"INSERT INTO email_tokens(token_hash,account_id,purpose,email,expires_at) VALUES($1,$2,'verification',$3,now()+interval '1 hour')",
			[randomBytes(32), account, `${account}@example.org`],
		);
		await pool.query(
			"INSERT INTO account_exports(account_id,idempotency_key,body,sha256) VALUES($1,$2,$3,$4)",
			[account, randomUUID(), Buffer.from("{}"), randomBytes(32)],
		);
		await pool.query(
			"INSERT INTO tutor_usage VALUES($1,now()::date,1) ON CONFLICT DO NOTHING",
			[account],
		);
		await pool.query("INSERT INTO sessions(account_id) VALUES($1)", [account]);
		await pool.query(
			"INSERT INTO deletion_audit(rows_removed,objects_removed) VALUES(0,0)",
		);
		await pool.query("INSERT INTO erasure_ledger VALUES($1,now())", [
			randomBytes(32),
		]);
		await pool.query(
			`INSERT INTO audit_log(occurred_at,event,outcome,request_id,actor_type,actor_id,target_account_id,details)
 VALUES(now(),'account.export','succeeded',$1,'account',$2,$2,'{}')`,
			[randomUUID(), account],
		);
		return { jobs, conversations, analytics, outbox };
	}
	type Batch = Awaited<ReturnType<typeof seed>>;
	// Rows left from one batch in each store that the 90-day rule covers.
	async function remaining({ jobs, conversations, analytics, outbox }: Batch) {
		const count = async (sql: string, values: unknown[]) =>
			Number((await pool.query(sql, values)).rows[0].n);
		return {
			jobs: await count("SELECT count(*) n FROM jobs WHERE id=ANY($1)", [jobs]),
			job_queue: await count(
				"SELECT count(*) n FROM job_queue WHERE job_id=ANY($1)",
				[jobs],
			),
			media: await count(
				"SELECT count(*) n FROM tutor_events WHERE conversation_id=ANY($1) AND response->>'type'=ANY($2)",
				[conversations, media],
			),
			text: await count(
				"SELECT count(*) n FROM tutor_events WHERE conversation_id=ANY($1) AND response->>'type'='message_end'",
				[conversations],
			),
			analytics_events: await count(
				"SELECT count(*) n FROM analytics_events WHERE id=ANY($1)",
				[analytics],
			),
			notification_outbox: await count(
				"SELECT count(*) n FROM notification_outbox WHERE id=ANY($1)",
				[outbox],
			),
		};
	}
	const full = {
		jobs: 3,
		job_queue: 3,
		media: 6,
		text: 2,
		analytics_events: 4,
		notification_outbox: 2,
	};
	const gone = {
		...full,
		jobs: 0,
		job_queue: 0,
		media: 0,
		analytics_events: 0,
		notification_outbox: 0,
	};
	const keptRows = async () => {
		const counts: Record<string, number> = {};
		for (const table of kept.filter(
			(name) => !["migrations", "retention_audit"].includes(name),
		))
			counts[table] = Number(
				(await pool.query(`SELECT count(*) n FROM ${table}`)).rows[0].n,
			);
		return counts;
	};
	const audits = async () =>
		(
			await pool.query(
				"SELECT retention_days,counts FROM retention_audit ORDER BY completed_at",
			)
		).rows;

	// Each worker pass logs one purge line; the next pass waits on a 60 s timer.
	const passes: { status: string }[] = [];
	let notify = () => {};
	t.mock.method(console, "info", (line: string) => {
		const entry = JSON.parse(line);
		if (entry.route === "purge") passes.push(entry);
		notify();
	});
	const passed = async (n: number) => {
		while (passes.length < n)
			await new Promise<void>((resolve) => {
				notify = resolve;
			});
		assert.deepEqual(
			passes.map((p) => p.status),
			Array(n).fill("succeeded"),
		);
	};
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const tick = async (n: number) => {
		t.mock.timers.tick(60000);
		await passed(n);
	};

	const old = await seed();
	stop = startPurge(pool);
	await passed(1);
	assert.deepEqual(await audits(), [{ retention_days: 90, counts: {} }]);

	await shift(2);
	const recent = await seed();
	const keptBefore = await keptRows();

	// 89 days 23 hours: only the short-lived email tokens, stored exports and
	// pending email go.
	await shift(89, 23);
	await tick(2);
	assert.deepEqual((await audits())[1], {
		retention_days: 90,
		counts: { account_export: 2, email_token: 2, pending_email: 1 },
	});
	assert.deepEqual(await remaining(old), full);
	assert.deepEqual(await remaining(recent), full);
	assert.equal((await pool.query("SELECT FROM email_tokens")).rowCount, 0);
	assert.equal((await pool.query("SELECT FROM account_exports")).rowCount, 0);
	assert.equal(
		(await pool.query("SELECT FROM accounts WHERE pending_email IS NOT NULL"))
			.rowCount,
		0,
	);

	// 90 days 1 minute: expired, but the daily gate holds the next pass for 24 hours.
	await shift(90, 0, 1);
	await tick(3);
	assert.equal((await audits()).length, 2);
	assert.deepEqual(await remaining(old), full);

	// 91 days: the first batch expires in every store; the batch two days younger stays.
	const expired = {
		worksheet: 1,
		evaluation: 1,
		pdf: 1,
		transcript: 2,
		audio: 2,
		audio_chunk: 2,
		analytics_event: 4,
		notification: 2,
	};
	await shift(91);
	await tick(4);
	assert.deepEqual((await audits())[2], {
		retention_days: 90,
		counts: expired,
	});
	assert.deepEqual(await remaining(old), gone);
	assert.deepEqual(await remaining(recent), full);
	assert.deepEqual(await keptRows(), keptBefore);

	// 93 days: the second batch is now 91 days old and goes too.
	await shift(93);
	await tick(5);
	assert.deepEqual(await audits(), [
		{ retention_days: 90, counts: {} },
		{
			retention_days: 90,
			counts: { account_export: 2, email_token: 2, pending_email: 1 },
		},
		{ retention_days: 90, counts: expired },
		{ retention_days: 90, counts: expired },
	]);
	assert.deepEqual(await remaining(recent), gone);
	for (const table of expiring.filter((name) => name !== "tutor_events"))
		assert.equal((await pool.query(`SELECT FROM ${table}`)).rowCount, 0, table);
	assert.equal(
		(
			await pool.query(
				"SELECT FROM tutor_events WHERE response->>'type'=ANY($1)",
				[media],
			)
		).rowCount,
		0,
	);
	assert.deepEqual(await keptRows(), keptBefore);
	assert.equal(
		(
			await pool.query(
				"SELECT FROM retention_audit WHERE completed_at>pg_catalog.now()+interval '92 days'",
			)
		).rowCount,
		1,
	);
});
