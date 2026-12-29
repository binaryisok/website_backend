import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { Pool } from "pg";
import { buildApp } from "../src/app.js";
import { migrate } from "../src/db.js";
import { openConversation, reserve } from "../src/tutor/persistence.js";
import { ledgerColumns, toCsv } from "../src/usage-ledger.js";

const spec = JSON.parse(readFileSync("openapi.json", "utf8"));
const header =
	"day,tutor_turns,worksheet_jobs,evaluation_jobs,pdf_jobs,failed_jobs";

test("the usage ledger export is published as a private CSV attachment", () => {
	const operation = spec.paths["/v1/usage/ledger"].get;
	assert.equal(operation.operationId, "exportUsageLedger");
	assert.deepEqual(operation.security, [{ bearerAuth: [] }]);
	assert.equal(operation.parameters, undefined);
	const ok = operation.responses[200];
	assert.deepEqual(Object.keys(ok.content), ["text/csv"]);
	assert.equal(ok.content["text/csv"].schema.type, "string");
	assert.deepEqual(ok.headers["Content-Disposition"].schema.enum, [
		'attachment; filename="usage-ledger.csv"',
	]);
	assert.deepEqual(ok.headers["Cache-Control"].schema.enum, [
		"private, no-store",
	]);
	assert.equal(
		operation.responses[401].content["application/json"].schema.$ref,
		"#/components/schemas/ApiError",
	);
	// The documented columns are the ones the route writes, in order.
	assert.equal(ledgerColumns.join(","), header);
	assert.ok(operation.description.includes(ledgerColumns.join(", ")));
	assert.ok(readFileSync("README.md", "utf8").includes(header));
});

test("toCsv writes a header row and CRLF-terminated records in column order", () => {
	assert.equal(toCsv([]), `${header}\r\n`);
	assert.equal(
		toCsv([
			{
				failed_jobs: 1,
				pdf_jobs: 0,
				evaluation_jobs: 2,
				worksheet_jobs: 3,
				tutor_turns: 4,
				day: "2026-01-02",
			},
		]),
		`${header}\r\n2026-01-02,4,3,2,0,1\r\n`,
	);
});

test("the ledger lists the signed-in account's daily usage only", async (t) => {
	const connectionString = process.env.DATABASE_URL;
	assert.ok(connectionString);
	const schema = `ledger_${randomBytes(8).toString("hex")}`;
	const pool = new Pool({
		connectionString,
		// Day boundaries are UTC whatever the session time zone.
		options: `-c search_path=${schema} -c timezone=Asia/Kolkata`,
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
	const ledger = (authorization?: string) =>
		app.inject({
			url: "/v1/usage/ledger",
			headers: authorization ? { authorization } : {},
		});
	function expectCsv(response: Awaited<ReturnType<typeof ledger>>) {
		assert.equal(response.statusCode, 200);
		assert.equal(response.headers["content-type"], "text/csv; charset=utf-8");
		assert.equal(
			response.headers["content-disposition"],
			'attachment; filename="usage-ledger.csv"',
		);
		assert.equal(response.headers["cache-control"], "private, no-store");
		return response.body;
	}
	const owner = await register();
	const other = await register();

	assert.equal(expectCsv(await ledger(owner.authorization)), `${header}\r\n`);

	await pool.query(
		`INSERT INTO tutor_usage(account_id,day,turns) VALUES
 ($1,'2026-01-01',5),($1,'2026-01-03',0),($1,'2026-01-04',2),($2,'2026-01-01',9)`,
		[owner.id, other.id],
	);
	const job = (
		account: string,
		kind: string,
		status: string,
		created: string,
	) =>
		pool.query(
			"INSERT INTO jobs(account_id,idempotency_key,request,status,created_at) VALUES($1,$2,$3,$4,$5)",
			[account, randomUUID(), { kind }, status, created],
		);
	await job(owner.id, "worksheet", "succeeded", "2026-01-01T23:59:59.999Z");
	await job(owner.id, "evaluation", "failed", "2026-01-02T00:00:00Z");
	await job(owner.id, "pdf", "queued", "2026-01-02T12:00:00Z");
	await job(owner.id, "worksheet", "failed", "2026-01-02T18:30:00Z");
	await job(other.id, "pdf", "failed", "2026-01-04T00:00:00Z");

	assert.equal(
		expectCsv(await ledger(owner.authorization)),
		[
			header,
			"2026-01-01,5,1,0,0,0",
			"2026-01-02,0,1,1,1,2",
			"2026-01-04,2,0,0,0,0",
			"",
		].join("\r\n"),
	);
	assert.equal(
		expectCsv(await ledger(other.authorization)),
		[header, "2026-01-01,9,0,0,0,0", "2026-01-04,0,0,0,1,1", ""].join("\r\n"),
	);

	// A turn admitted by the tutor quota lands on today's UTC row.
	const conversation = randomUUID();
	await openConversation(pool, conversation, other.id, 0);
	const turn = { type: "text" as const, client_message_id: "t1", text: "Hi" };
	assert.equal(
		await reserve(pool, conversation, other.id, turn, 20, undefined),
		"OK",
	);
	const today = new Date().toISOString().slice(0, 10);
	assert.ok(
		expectCsv(await ledger(other.authorization)).endsWith(
			`\r\n2026-01-04,0,0,0,1,1\r\n${today},1,0,0,0,0\r\n`,
		),
	);

	for (const authorization of [undefined, "Bearer not-a-token"]) {
		const response = await ledger(authorization);
		assert.equal(response.statusCode, 401);
		assert.match(response.headers["content-type"] ?? "", /^application\/json/);
		const body = response.json();
		assert.equal(body.code, "UNAUTHORIZED");
		assert.equal(body.request_id, response.headers["x-request-id"]);
	}
});
