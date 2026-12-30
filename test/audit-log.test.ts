import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { Ajv2020 } from "ajv/dist/2020.js";
import { fullFormats } from "ajv-formats/dist/formats.js";
import { Pool } from "pg";
import { buildApp } from "../src/app.js";
import { auditEvents, auditOutcomes } from "../src/audit.js";
import { migrate } from "../src/db.js";
import { purgeAccount } from "../src/workers/purge.js";

const spec = JSON.parse(readFileSync("openapi.json", "utf8"));
const ajv = new Ajv2020({ strict: false, formats: fullFormats });
ajv.addSchema(spec, "v1");
const line = ajv.compile(
	JSON.parse(readFileSync("contracts/audit/event.json", "utf8")),
);
const path = "/v1/admin/audit";
function published(status: number) {
	const check = ajv.getSchema(
		`v1#/paths/${path.replaceAll("/", "~1")}/get/responses/${status}/content/application~1json/schema`,
	);
	assert.ok(check, String(status));
	return check;
}

type Entry = {
	id: string;
	occurred_at: string;
	event: string;
	outcome: string;
	request_id: string;
	actor_type: string;
	actor_id: string | null;
	target_account_id: string | null;
	method: string | null;
	route: string | null;
	details: Record<string, unknown>;
};

test("the audit_log CHECKs list the events and outcomes the code writes", () => {
	const migration = readFileSync("migrations/015_audit_log.sql", "utf8");
	const list = (column: string) =>
		[
			...(new RegExp(
				`${column} text NOT NULL CHECK \\(${column} IN \\(([^)]*)\\)`,
			)
				.exec(migration)?.[1]
				.matchAll(/'([^']+)'/g) ?? []),
		].map((match) => match[1]);
	assert.deepEqual(list("event"), [...auditEvents].slice(0, 5));
	// Migration 019 replaces the event CHECK with the admin job actions added.
	const latest = /event IN \(([^)]*)\)/
		.exec(readFileSync("migrations/019_admin_job_operations.sql", "utf8"))?.[1]
		.match(/'[^']+'/g)
		?.map((value) => value.slice(1, -1));
	assert.deepEqual(latest, [...auditEvents]);
	assert.deepEqual(list("outcome"), [...auditOutcomes]);
	const operation = spec.paths[path].get;
	assert.deepEqual(
		operation.parameters.map((p: { name: string }) => p.name).sort(),
		[
			"actor_id",
			"cursor",
			"event",
			"limit",
			"outcome",
			"request_id",
			"since",
			"target_account_id",
			"until",
		],
	);
});

test("admins read the stored audit log with filters and keyset pages", async (t) => {
	const connectionString = process.env.DATABASE_URL;
	assert.ok(connectionString);
	const schema = `audit_log_${randomBytes(8).toString("hex")}`;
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

	// Every stdout audit line, checked against the contract.
	const lines: Record<string, unknown>[] = [];
	const errors: string[] = [];
	t.mock.method(console, "info", (text: string) => {
		const parsed: Record<string, unknown> = JSON.parse(text);
		if (parsed.log !== "audit") return;
		assert.ok(line(parsed), ajv.errorsText(line.errors));
		lines.push(parsed);
	});
	t.mock.method(console, "error", (text: string) => errors.push(text));
	const secrets: string[] = [];

	async function call(
		method: "GET" | "POST" | "DELETE",
		url: string,
		{ token, body }: { token?: string; body?: object } = {},
	) {
		const id = randomUUID();
		const response = await app.inject({
			method,
			url,
			payload: body,
			headers: {
				"x-request-id": id,
				...(token ? { authorization: `Bearer ${token}` } : {}),
			},
		});
		return { id, response };
	}
	async function register() {
		const credentials = {
			email: `${randomUUID()}@example.org`,
			password: randomUUID(),
		};
		secrets.push(credentials.email, credentials.password);
		await call("POST", "/v1/auth/register", {
			body: { ...credentials, age_attested: true, client_surface: "web" },
		});
		const login = async () => {
			const token = (
				await call("POST", "/v1/auth/login", { body: credentials })
			).response.json().access_token as string;
			secrets.push(token);
			return token;
		};
		const token = await login();
		const me = await call("GET", "/v1/auth/me", { token });
		return { credentials, token, login, id: me.response.json().id as string };
	}
	// The hook's insert runs after the response is sent; wait for it.
	async function settled(count: number) {
		for (let i = 0; i < 100; i++) {
			const { rows } = await pool.query(
				"SELECT count(*)::int AS n FROM audit_log",
			);
			if (rows[0].n >= count) return;
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
		assert.fail(`expected ${count} audit rows`);
	}
	async function read(query: string, token: string, status = 200) {
		const before = (
			await pool.query("SELECT count(*)::int AS n FROM audit_log")
		).rows[0].n;
		const { id, response } = await call("GET", `${path}${query}`, { token });
		assert.equal(response.statusCode, status, query);
		const check = published(status);
		assert.ok(check(response.json()), ajv.errorsText(check.errors));
		await settled(before + 1);
		if (status === 200)
			assert.equal(response.headers["cache-control"], "private, no-store");
		return { id, body: response.json() };
	}

	const student = await register();
	const admin = await register();
	await pool.query("UPDATE accounts SET role='admin' WHERE id=$1", [admin.id]);

	// Unauthenticated and student reads are refused and still recorded.
	const anonymous = await call("GET", path);
	assert.equal(anonymous.response.statusCode, 401);
	assert.equal(anonymous.response.json().code, "UNAUTHORIZED");
	await settled(1);
	const denied = await read("", student.token, 403);
	assert.equal(denied.body.code, "UNAUTHORIZED");

	// Account actions by the student, then a purge of another account.
	const exported = await call("GET", "/v1/account/export", {
		token: student.token,
	});
	assert.equal(exported.response.statusCode, 200);
	const deletion = await call("DELETE", "/v1/account", {
		token: student.token,
	});
	assert.equal(deletion.response.statusCode, 204);
	const restored = await call("POST", "/v1/account/restore", {
		body: student.credentials,
	});
	assert.equal(restored.response.statusCode, 204);
	const gone = await register();
	const goneDeletion = await call("DELETE", "/v1/account", {
		token: gone.token,
	});
	assert.equal(goneDeletion.response.statusCode, 204);
	await pool.query(
		"UPDATE accounts SET deletion_requested_at=now()-interval '30 days' WHERE id=$1",
		[gone.id],
	);
	const run = randomUUID();
	assert.equal(await purgeAccount(pool, run), true);
	await settled(7);

	// Each stdout line has exactly one row with the same fields, newest first.
	// Rows from the same millisecond are ordered by ID, so compare as sets.
	const all = await read("?limit=100", admin.token);
	assert.equal(all.body.page.has_more, false);
	const items = all.body.items as Entry[];
	const byRequest = <V extends { request_id: unknown }>(values: V[]) =>
		[...values].sort((a, b) =>
			String(a.request_id).localeCompare(String(b.request_id)),
		);
	assert.equal(items.length, lines.length - 1, "the read itself is not listed");
	assert.deepEqual(
		byRequest(items.map(({ id, ...rest }) => rest)),
		byRequest(
			lines.slice(0, -1).map(({ log, ...rest }) => rest as Omit<Entry, "id">),
		),
	);
	for (let i = 1; i < items.length; i++)
		assert.ok(items[i - 1].occurred_at >= items[i].occurred_at);
	const sorted = (values: string[][]) =>
		values.map((value) => value.join(" ")).sort();
	assert.deepEqual(
		sorted(
			items.map((entry) => [entry.event, entry.outcome, entry.request_id]),
		),
		sorted([
			["account.purged", "succeeded", run],
			["account.deletion_requested", "succeeded", goneDeletion.id],
			["account.restored", "succeeded", restored.id],
			["account.deletion_requested", "succeeded", deletion.id],
			["account.export", "succeeded", exported.id],
			["admin.read", "denied", denied.id],
			["admin.read", "unauthenticated", anonymous.id],
		]),
	);
	assert.equal(new Set(items.map((entry) => entry.id)).size, items.length);
	for (const secret of secrets)
		assert.ok(!JSON.stringify(all.body).includes(secret), secret);

	// The read of the log is itself audited, with the filter names only.
	const { rows: own } = await pool.query(
		"SELECT event,outcome,actor_id,target_account_id,route,details FROM audit_log WHERE request_id=$1",
		[all.id],
	);
	assert.deepEqual(own, [
		{
			event: "admin.read",
			outcome: "succeeded",
			actor_id: admin.id,
			target_account_id: null,
			route: path,
			details: {
				operation: "listAdminAuditEvents",
				status: 200,
				parameters: ["limit"],
				items: 7,
			},
		},
	]);

	// Filters. Each read adds one admin.read row, so compare only by request ID.
	const ids = async (query: string) =>
		((await read(query, admin.token)).body.items as Entry[]).map(
			(entry) => entry.request_id,
		);
	assert.deepEqual(
		(await ids(`?target_account_id=${student.id}`)).sort(),
		[restored.id, deletion.id, exported.id].sort(),
	);
	const byTarget = await pool.query(
		"SELECT target_account_id FROM audit_log ORDER BY occurred_at DESC,id DESC LIMIT 1",
	);
	assert.equal(byTarget.rows[0].target_account_id, student.id);
	assert.deepEqual(
		await ids(`?event=account.deletion_requested&actor_id=${student.id}`),
		[deletion.id],
	);
	assert.deepEqual(await ids(`?request_id=${run}`), [run]);
	assert.deepEqual(await ids("?event=admin.read&outcome=unauthenticated"), [
		anonymous.id,
	]);
	assert.deepEqual(await ids(`?target_account_id=${randomUUID()}`), []);
	const purged = (await read(`?event=account.purged`, admin.token)).body
		.items[0] as Entry;
	assert.equal(purged.target_account_id, gone.id);
	assert.equal(purged.actor_type, "system");
	assert.equal(purged.actor_id, null);
	const at = new Date(purged.occurred_at);
	const after = new Date(at.getTime() + 1).toISOString();
	assert.deepEqual(
		await ids(
			`?since=${encodeURIComponent(purged.occurred_at)}&until=${encodeURIComponent(after)}&event=account.purged`,
		),
		[run],
	);
	assert.deepEqual(
		await ids(
			`?until=${encodeURIComponent(purged.occurred_at)}&event=account.purged`,
		),
		[],
	);

	// Rows written within the same millisecond page by ID without gaps.
	const stamp = "2026-12-01T00:00:00.000Z";
	for (let i = 0; i < 5; i++)
		await pool.query(
			`INSERT INTO audit_log(occurred_at,event,outcome,request_id,actor_type,details)
 VALUES($1,'account.purged','succeeded',$2,'system','{"rows_removed":0}')`,
			[stamp, randomUUID()],
		);
	const window = `since=${encodeURIComponent(stamp)}&until=${encodeURIComponent("2026-12-01T00:00:00.001Z")}`;
	const expected = (
		(await read(`?${window}`, admin.token)).body.items as Entry[]
	).map((entry) => entry.id);
	assert.equal(expected.length, 5);
	const paged: string[] = [];
	let cursor = "";
	for (;;) {
		const { body } = await read(
			`?${window}&limit=2${cursor && `&cursor=${cursor}`}`,
			admin.token,
		);
		paged.push(...body.items.map((entry: Entry) => entry.id));
		assert.equal(body.items.length, body.page.has_more ? 2 : 1);
		if (!body.page.has_more) {
			assert.equal(body.page.next_cursor, undefined);
			break;
		}
		cursor = body.page.next_cursor;
	}
	assert.deepEqual(paged, expected);
	assert.deepEqual(paged, [...expected].sort().reverse());

	// Invalid queries are 400 and still audited as rejected.
	for (const query of [
		"?cursor=bad",
		"?limit=0",
		"?limit=101",
		"?event=account.login",
		"?outcome=ok",
		"?actor_id=nope",
		"?since=yesterday",
		"?email=x",
	]) {
		const { id, body } = await read(query, admin.token, 400);
		assert.equal(body.code, "BAD_REQUEST", query);
		const { rows } = await pool.query(
			"SELECT outcome FROM audit_log WHERE request_id=$1",
			[id],
		);
		assert.deepEqual(rows, [{ outcome: "rejected" }], query);
	}

	// The log is append-only, even for the application's own connection.
	for (const sql of [
		"UPDATE audit_log SET outcome='succeeded'",
		"DELETE FROM audit_log",
		"TRUNCATE audit_log",
	])
		await assert.rejects(pool.query(sql), /append-only/, sql);

	// The log is in neither the export nor the purge.
	const { rows: before } = await pool.query(
		"SELECT id FROM audit_log WHERE actor_id=$1 OR target_account_id=$1",
		[student.id],
	);
	const exportBody = (
		await call("GET", "/v1/account/export", { token: await student.login() })
	).response.body;
	for (const { id } of before) assert.ok(!exportBody.includes(id), id);
	assert.ok(!exportBody.includes(deletion.id));
	const token = await student.login();
	await call("DELETE", "/v1/account", { token });
	await pool.query(
		"UPDATE accounts SET deletion_requested_at=now()-interval '30 days' WHERE id=$1",
		[student.id],
	);
	assert.equal(await purgeAccount(pool), true);
	const { rows: kept } = await pool.query(
		"SELECT id FROM audit_log WHERE id=ANY($1::uuid[])",
		[before.map((row) => row.id)],
	);
	assert.equal(kept.length, before.length);

	// A failed insert does not fail the audited request and leaves a stderr line.
	assert.deepEqual(errors, []);
	await pool.query("ALTER TABLE audit_log RENAME TO audit_log_hidden");
	try {
		const { id, response } = await call("GET", "/v1/admin/jobs", {
			token: admin.token,
		});
		assert.equal(response.statusCode, 200);
		for (let i = 0; i < 100 && !errors.length; i++)
			await new Promise((resolve) => setTimeout(resolve, 10));
		assert.deepEqual(
			errors.map((text) => JSON.parse(text)),
			[{ log: "audit_write_failed", event: "admin.read", request_id: id }],
		);
	} finally {
		await pool.query("ALTER TABLE audit_log_hidden RENAME TO audit_log");
	}
});
