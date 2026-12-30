import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { Ajv2020 } from "ajv/dist/2020.js";
import { fullFormats } from "ajv-formats/dist/formats.js";
import { Pool } from "pg";
import { buildApp } from "../src/app.js";
import { migrate } from "../src/db.js";
import { claim, finish } from "../src/queue.js";

const spec = JSON.parse(readFileSync("openapi.json", "utf8"));
const ajv = new Ajv2020({ strict: false, formats: fullFormats });
ajv.addSchema(spec, "v1");
const routes = {
	"/v1/admin/accounts": "listAdminAccounts",
	"/v1/admin/accounts/{id}": "getAdminAccount",
	"/v1/admin/jobs": "listAdminJobs",
	"/v1/admin/jobs/{id}": "getAdminJob",
	"/v1/admin/usage": "getAdminUsage",
	"/v1/admin/audit": "listAdminAuditEvents",
};
function validator(path: string, status: number) {
	const pointer = path.replaceAll("/", "~1");
	const check = ajv.getSchema(
		`v1#/paths/${pointer}/get/responses/${status}/content/application~1json/schema`,
	);
	assert.ok(check, `${path} ${status}`);
	return check;
}

// The only admin writes are the ADM-2 job actions (test/admin-jobs.test.ts)
// and the per-account bulk cancel (test/admin-account-jobs.test.ts).
const actions = [
	"/v1/admin/jobs/{id}/cancel",
	"/v1/admin/jobs/{id}/retry",
	"/v1/admin/accounts/{id}/jobs/cancel",
];

test("admin reads are published as GETs under the admin tag", () => {
	const published = Object.keys(spec.paths).filter((path) =>
		path.startsWith("/v1/admin"),
	);
	assert.deepEqual(
		published.sort(),
		[...Object.keys(routes), ...actions].sort(),
	);
	for (const [path, operationId] of Object.entries(routes)) {
		assert.deepEqual(Object.keys(spec.paths[path]), ["get"], path);
		const operation = spec.paths[path].get;
		assert.equal(operation.operationId, operationId);
		assert.deepEqual(operation.tags, ["admin"]);
		assert.deepEqual(operation.security, [{ bearerAuth: [] }]);
		assert.match(operation.description, /^Admin only\./);
		for (const code of ["400", "401", "403"])
			assert.ok(operation.responses[code], `${path} ${code}`);
		// Shapes never publish content, credentials or token identifiers.
		const shape = JSON.stringify(operation.responses[200]);
		for (const field of [
			"password",
			"refresh_id",
			"idempotency_key",
			"request",
			"result",
			"response",
		])
			assert.ok(!shape.includes(`"${field}"`), `${path} ${field}`);
	}
});

test("admin endpoints check the PostgreSQL role and return accounts, jobs and usage", async (t) => {
	const connectionString = process.env.DATABASE_URL;
	assert.ok(connectionString);
	const schema = `admin_${randomBytes(8).toString("hex")}`;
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

	async function register(prefix = randomUUID()) {
		const payload = { email: `${prefix}@example.org`, password: randomUUID() };
		await app.inject({
			method: "POST",
			url: "/v1/auth/register",
			payload: { ...payload, age_attested: true, client_surface: "android" },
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
		return { authorization, id: me.json().id as string, ...payload };
	}
	const admin = await register();
	const student = await register(`Mixed.${randomUUID()}`);
	const other = await register();

	async function get(url: string, who: { authorization: string } = admin) {
		const response = await app.inject({
			url,
			headers: { authorization: who.authorization },
		});
		const path = Object.keys(routes).find(
			(route) =>
				route === url.split("?")[0] ||
				(route.endsWith("{id}") &&
					url.startsWith(route.replace("{id}", "")) &&
					!url.includes("?")),
		);
		assert.ok(path, url);
		const status = response.statusCode;
		const check = validator(path, status);
		assert.ok(check(response.json()), `${url} ${ajv.errorsText(check.errors)}`);
		if (status === 200)
			assert.equal(response.headers["cache-control"], "private, no-store");
		return response;
	}
	const urls = [
		"/v1/admin/accounts",
		`/v1/admin/accounts/${student.id}`,
		"/v1/admin/jobs",
		"/v1/admin/usage",
	];

	// No token is 401. A student token is 403 with the shared envelope.
	for (const url of urls) {
		const anonymous = await app.inject({ url });
		assert.equal(anonymous.statusCode, 401, url);
		assert.equal(anonymous.json().code, "UNAUTHORIZED");
		const denied = await get(url, student);
		assert.equal(denied.statusCode, 403, url);
		assert.equal(denied.json().code, "UNAUTHORIZED");
		assert.equal(denied.json().message, "Admin role required");
		assert.equal(denied.json().request_id, denied.headers["x-request-id"]);
		assert.equal((await get(url, admin)).statusCode, 403, url);
	}
	// The role is read from PostgreSQL on every request: the same access token
	// gains access after a grant and loses it after a revoke.
	await pool.query("UPDATE accounts SET role='admin' WHERE id=$1", [admin.id]);
	for (const url of urls) assert.equal((await get(url)).statusCode, 200, url);
	await pool.query("UPDATE accounts SET role='student' WHERE id=$1", [
		admin.id,
	]);
	assert.equal((await get(urls[0])).statusCode, 403);
	await pool.query("UPDATE accounts SET role='admin' WHERE id=$1", [admin.id]);
	// A revoked session cannot reach admin routes even for an admin.
	const second = await app.inject({
		method: "POST",
		url: "/v1/auth/login",
		payload: { email: admin.email, password: admin.password },
	});
	const revoked = { authorization: `Bearer ${second.json().access_token}` };
	await app.inject({
		method: "POST",
		url: "/v1/auth/logout",
		headers: revoked,
	});
	assert.equal(
		(await app.inject({ url: urls[0], headers: revoked })).statusCode,
		401,
	);

	// Accounts: exact keys, case-insensitive email lookup, filters and paging.
	await pool.query("UPDATE accounts SET plan='pro' WHERE id=$1", [other.id]);
	await pool.query(
		"UPDATE accounts SET deletion_requested_at=now() WHERE id=$1",
		[other.id],
	);
	await pool.query("DELETE FROM sessions WHERE account_id=$1", [other.id]);
	const found = (
		await get(
			`/v1/admin/accounts?email=${encodeURIComponent(student.email.toUpperCase())}`,
		)
	).json();
	assert.equal(found.items.length, 1);
	assert.deepEqual(found.page, { has_more: false });
	const row = found.items[0];
	assert.deepEqual(Object.keys(row).sort(), [
		"active_sessions",
		"age_attested_at",
		"client_surface",
		"deletion_requested_at",
		"email",
		"id",
		"plan",
		"role",
	]);
	assert.equal(row.id, student.id);
	assert.equal(row.email, student.email.toLowerCase());
	assert.equal(row.role, "student");
	assert.equal(row.plan, "free");
	assert.equal(row.client_surface, "android");
	assert.ok(row.age_attested_at);
	assert.equal(row.deletion_requested_at, null);
	assert.equal(row.active_sessions, 1);
	assert.deepEqual((await get(`/v1/admin/accounts/${student.id}`)).json(), row);
	const pending = (await get(`/v1/admin/accounts/${other.id}`)).json();
	assert.equal(pending.plan, "pro");
	assert.ok(pending.deletion_requested_at);
	assert.equal(pending.active_sessions, 0);
	assert.deepEqual(
		(await get("/v1/admin/accounts?plan=pro"))
			.json()
			.items.map((item: { id: string }) => item.id),
		[other.id],
	);
	assert.deepEqual(
		(await get("/v1/admin/accounts?role=admin"))
			.json()
			.items.map((item: { id: string }) => item.id),
		[admin.id],
	);
	const ordered = [admin.id, student.id, other.id].sort();
	const walked: string[] = [];
	let next = "";
	do {
		const body = (
			await get(`/v1/admin/accounts?limit=1${next && `&cursor=${next}`}`)
		).json();
		walked.push(...body.items.map((item: { id: string }) => item.id));
		next = body.page.next_cursor ?? "";
		assert.equal(body.page.has_more, next !== "");
	} while (next);
	assert.deepEqual(walked, ordered);
	for (const query of [
		"cursor=abc",
		`cursor=${Buffer.from("not-a-uuid").toString("base64url")}`,
		"limit=0",
		"limit=101",
		"role=owner",
		"extra=1",
	])
		assert.equal(
			(await get(`/v1/admin/accounts?${query}`)).statusCode,
			400,
			query,
		);
	assert.equal(
		(await get(`/v1/admin/accounts/${randomUUID()}`)).statusCode,
		404,
	);
	assert.equal((await get("/v1/admin/accounts/nope")).statusCode, 400);

	// Jobs: one real submission plus rows with known ages and states.
	const submitted = await app.inject({
		method: "POST",
		url: "/v1/jobs",
		headers: {
			authorization: student.authorization,
			"idempotency-key": randomUUID(),
		},
		payload: { kind: "worksheet", topic: "Secret topic", question_count: 2 },
	});
	assert.equal(submitted.statusCode, 202);
	const worksheet = submitted.json().id as string;
	const { rows: seeded } = await pool.query<{ id: string }>(
		`INSERT INTO jobs(account_id,idempotency_key,request,status,result,created_at)
 SELECT $1,'k'||n,jsonb_build_object('kind',kind,'script','private script'),status,
  CASE WHEN status='succeeded' THEN '{"feedback":"private"}'::jsonb END,
  now()-n*interval '1 hour'
 FROM (VALUES (1,'evaluation','failed'),(2,'pdf','succeeded'),(3,'evaluation','queued')) v(n,kind,status)
 RETURNING id`,
		[other.id],
	);
	const [failed, rendered, waiting] = seeded.map((job) => job.id);
	await pool.query(
		"INSERT INTO job_queue(job_id,kind,available_at) VALUES ($1,'evaluation',now()+interval '1 minute')",
		[waiting],
	);
	const all = (await get("/v1/admin/jobs")).json();
	assert.deepEqual(
		all.items.map((job: { id: string }) => job.id),
		[worksheet, failed, rendered, waiting],
	);
	const text = JSON.stringify(all);
	for (const secret of ["Secret topic", "private", "k1", "feedback"])
		assert.ok(!text.includes(secret), secret);
	const [fresh, , done, delayed] = all.items;
	assert.deepEqual(Object.keys(fresh).sort(), [
		"account_id",
		"available_at",
		"created_at",
		"failure_reason",
		"failures",
		"id",
		"kind",
		"leased",
		"status",
	]);
	assert.deepEqual(
		{ ...fresh, created_at: null, available_at: typeof fresh.available_at },
		{
			id: worksheet,
			account_id: student.id,
			kind: "worksheet",
			status: "queued",
			created_at: null,
			available_at: "string",
			leased: false,
			failures: 0,
			failure_reason: null,
		},
	);
	assert.equal(done.available_at, null);
	assert.equal(done.leased, false);
	assert.ok(Date.parse(delayed.available_at) > Date.now());
	// A claimed job reports its lease and leaves the queue once finished.
	const lease = await claim(pool, 60, ["worksheet"]);
	assert.equal(lease?.id, worksheet);
	const running = (await get(`/v1/admin/jobs?status=running`)).json().items;
	assert.deepEqual(
		running.map((job: { id: string; leased: boolean }) => [job.id, job.leased]),
		[[worksheet, true]],
	);
	assert.ok(lease);
	assert.equal(await finish(pool, lease, "failed"), true);
	const failures = (await get("/v1/admin/jobs?status=failed")).json().items;
	assert.deepEqual(
		failures.map((job: { id: string }) => job.id),
		[worksheet, failed],
	);
	assert.equal(failures[0].available_at, null);
	assert.deepEqual(
		(await get("/v1/admin/jobs?kind=evaluation"))
			.json()
			.items.map((job: { id: string }) => job.id),
		[failed, waiting],
	);
	assert.deepEqual(
		(await get(`/v1/admin/jobs?account_id=${student.id}&kind=worksheet`))
			.json()
			.items.map((job: { id: string }) => job.id),
		[worksheet],
	);
	const paged: string[] = [];
	next = "";
	do {
		const body = (
			await get(`/v1/admin/jobs?limit=3${next && `&cursor=${next}`}`)
		).json();
		paged.push(...body.items.map((job: { id: string }) => job.id));
		next = body.page.next_cursor ?? "";
	} while (next);
	assert.deepEqual(paged, [worksheet, failed, rendered, waiting]);
	for (const query of [
		"status=done",
		"kind=voice",
		"account_id=1",
		"cursor=zzz",
		"limit=x",
	])
		assert.equal((await get(`/v1/admin/jobs?${query}`)).statusCode, 400, query);

	// Usage: daily UTC totals with day boundaries, account scope and zero days.
	await pool.query(
		`INSERT INTO tutor_usage(account_id,day,turns) VALUES
 ($1,'2026-03-01',4),($2,'2026-03-01',3),($1,'2026-03-03',2),($2,'2026-02-28',9),($2,'2026-03-04',9)`,
		[student.id, other.id],
	);
	await pool.query(
		`INSERT INTO jobs(account_id,idempotency_key,request,status,created_at) VALUES
 ($1,'u1','{"kind":"worksheet"}','succeeded','2026-03-01T00:00:00Z'),
 ($1,'u2','{"kind":"evaluation"}','failed','2026-03-01T23:59:59.999Z'),
 ($2,'u3','{"kind":"pdf"}','succeeded','2026-03-01T12:00:00Z'),
 ($2,'u4','{"kind":"evaluation"}','succeeded','2026-03-02T00:00:00Z'),
 ($2,'u5','{"kind":"pdf"}','failed','2026-02-28T23:59:59.999Z')`,
		[student.id, other.id],
	);
	const zero = {
		tutor_turns: 0,
		tutor_accounts: 0,
		worksheet_jobs: 0,
		evaluation_jobs: 0,
		pdf_jobs: 0,
		failed_jobs: 0,
	};
	const range = "from=2026-03-01&to=2026-03-03";
	assert.deepEqual((await get(`/v1/admin/usage?${range}`)).json(), {
		from: "2026-03-01",
		to: "2026-03-03",
		account_id: null,
		days: [
			{
				day: "2026-03-01",
				tutor_turns: 7,
				tutor_accounts: 2,
				worksheet_jobs: 1,
				evaluation_jobs: 1,
				pdf_jobs: 1,
				failed_jobs: 1,
			},
			{ ...zero, day: "2026-03-02", evaluation_jobs: 1 },
			{ ...zero, day: "2026-03-03", tutor_turns: 2, tutor_accounts: 1 },
		],
	});
	assert.deepEqual(
		(await get(`/v1/admin/usage?${range}&account_id=${student.id}`)).json()
			.days,
		[
			{
				day: "2026-03-01",
				tutor_turns: 4,
				tutor_accounts: 1,
				worksheet_jobs: 1,
				evaluation_jobs: 1,
				pdf_jobs: 0,
				failed_jobs: 1,
			},
			{ ...zero, day: "2026-03-02" },
			{ ...zero, day: "2026-03-03", tutor_turns: 2, tutor_accounts: 1 },
		],
	);
	// Defaults cover the seven UTC days ending today.
	const today = new Date().toISOString().slice(0, 10);
	const recent = (await get("/v1/admin/usage")).json();
	assert.equal(recent.to, today);
	assert.equal(recent.days.length, 7);
	assert.equal(recent.days[6].day, today);
	assert.equal(recent.days[0].day, recent.from);
	assert.equal(recent.days[6].worksheet_jobs, 1);
	assert.equal(
		(await get("/v1/admin/usage?from=2026-01-01&to=2026-01-31")).json().days
			.length,
		31,
	);
	for (const query of [
		"from=2026-01-01&to=2026-02-01",
		"from=2026-03-02&to=2026-03-01",
		"from=2026-02-30&to=2026-03-01",
		"to=2026-3-1",
		"account_id=x",
	])
		assert.equal(
			(await get(`/v1/admin/usage?${query}`)).statusCode,
			400,
			query,
		);
	assert.equal(
		(await get(`/v1/admin/usage?account_id=${randomUUID()}`)).statusCode,
		404,
	);
	// Admin reads change nothing: only the registration rows remain.
	const { rows: outbox } = await pool.query(
		"SELECT count(*)::int AS n FROM notification_outbox WHERE account_id=$1",
		[admin.id],
	);
	assert.deepEqual(outbox, [{ n: 2 }]);
});
