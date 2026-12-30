import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { setImmediate } from "node:timers/promises";
import { test } from "node:test";
import { Ajv2020 } from "ajv/dist/2020.js";
import { fullFormats } from "ajv-formats/dist/formats.js";
import { Pool } from "pg";
import { buildApp } from "../src/app.js";
import { auditEvents, auditOutcomes } from "../src/audit.js";
import { migrate } from "../src/db.js";
import { purgeAccount } from "../src/workers/purge.js";

const schema = JSON.parse(readFileSync("contracts/audit/event.json", "utf8"));
const ajv = new Ajv2020({ strict: false, formats: fullFormats });
const valid = ajv.compile(schema);
type Line = {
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

test("the audit contract lists the events and outcomes the code writes", () => {
	assert.deepEqual(schema.properties.event.enum, [...auditEvents]);
	assert.deepEqual(schema.properties.outcome.enum, [...auditOutcomes]);
	const spec = JSON.parse(readFileSync("openapi.json", "utf8"));
	const admin = (method: string) =>
		Object.values(spec.paths).flatMap((path) =>
			Object.entries(path as Record<string, { operationId: string }>)
				.filter(([verb]) => verb === method)
				.map(([, operation]) => operation.operationId)
				.filter((id) => /Admin/.test(id)),
		);
	// Admin reads are GETs; the POST job actions have their own events.
	assert.deepEqual(
		schema.allOf[0].then.properties.details.properties.operation.enum.sort(),
		admin("get").sort(),
	);
	assert.deepEqual(
		schema.allOf[1].then.properties.details.properties.operation.enum.sort(),
		admin("post").sort(),
	);
});

test("account export, deletion, restore, purge and admin reads write one audit line each", async (t) => {
	const connectionString = process.env.DATABASE_URL;
	assert.ok(connectionString);
	const name = `audit_${randomBytes(8).toString("hex")}`;
	const pool = new Pool({
		connectionString,
		options: `-c search_path=${name}`,
	});
	const app = buildApp({ pool, secret: randomBytes(32).toString("hex") });
	t.after(async () => {
		await app.close();
		try {
			await pool.query(`DROP SCHEMA IF EXISTS ${name} CASCADE`);
		} finally {
			await pool.end();
		}
	});
	await pool.query(`CREATE SCHEMA ${name}`);
	await migrate(pool);
	await app.ready();

	const raw: string[] = [];
	t.mock.method(console, "info", (line: string) => raw.push(line));
	// Returns the audit lines written since the last call, checked against the contract.
	async function written() {
		await setImmediate();
		const lines = raw
			.splice(0)
			.map((line) => JSON.parse(line))
			.filter((line) => line.log === "audit");
		for (const line of lines)
			assert.ok(valid(line), ajv.errorsText(valid.errors));
		for (const line of lines)
			for (const secret of secrets)
				assert.ok(!JSON.stringify(line).includes(secret), secret);
		return lines as Line[];
	}
	const secrets: string[] = [];
	async function call(
		method: "GET" | "POST" | "DELETE",
		url: string,
		status: number,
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
		assert.equal(response.statusCode, status, `${method} ${url}`);
		return { id, response };
	}
	async function register(prefix = randomUUID()) {
		const credentials = {
			email: `${prefix}@example.org`,
			password: randomUUID(),
		};
		secrets.push(credentials.email.toLowerCase(), credentials.password);
		await call("POST", "/v1/auth/register", 201, {
			body: { ...credentials, age_attested: true, client_surface: "web" },
		});
		const login = async () =>
			(
				await call("POST", "/v1/auth/login", 200, { body: credentials })
			).response.json().access_token as string;
		const token = await login();
		const me = await call("GET", "/v1/auth/me", 200, { token });
		secrets.push(token);
		return { credentials, token, login, id: me.response.json().id as string };
	}
	const student = await register();
	const admin = await register();
	await pool.query("UPDATE accounts SET role='admin' WHERE id=$1", [admin.id]);
	assert.deepEqual(await written(), [], "registration and sign-in");

	const self = (route: string, method: string, id: string) => ({
		request_id: id,
		actor_type: "account",
		actor_id: student.id,
		target_account_id: student.id,
		method,
		route,
	});
	const pick = ({ event, outcome, details, ...rest }: Line) => ({
		event,
		outcome,
		details,
		request_id: rest.request_id,
		actor_type: rest.actor_type,
		actor_id: rest.actor_id,
		target_account_id: rest.target_account_id,
		method: rest.method,
		route: rest.route,
	});
	const exportRoute = "/v1/account/export";

	// A signed-in export is audited once the stream has ended.
	const exported = await call("GET", exportRoute, 200, {
		token: student.token,
	});
	assert.equal(exported.response.json().account.id, student.id);
	assert.deepEqual((await written()).map(pick), [
		{
			event: "account.export",
			outcome: "succeeded",
			details: {},
			...self(exportRoute, "GET", exported.id),
		},
	]);

	// Credential export before deletion is refused and audited; a wrong
	// password identifies nobody and writes no audit line.
	const early = await call("POST", exportRoute, 409, {
		body: student.credentials,
	});
	assert.deepEqual((await written()).map(pick), [
		{
			event: "account.export",
			outcome: "rejected",
			details: {},
			...self(exportRoute, "POST", early.id),
		},
	]);
	await call("POST", exportRoute, 401, {
		body: { ...student.credentials, password: randomUUID() },
	});
	await call("GET", exportRoute, 401);
	assert.deepEqual(await written(), []);

	// A failing export query is audited as failed, not succeeded.
	await pool.query("ALTER TABLE tutor_usage RENAME TO tutor_usage_hidden");
	try {
		// Headers are already sent, so the server destroys the response.
		await assert.rejects(
			app.inject({
				url: exportRoute,
				headers: { authorization: `Bearer ${student.token}` },
			}),
			{ code: "LIGHT_ECONNRESET" },
		);
	} finally {
		await pool.query("ALTER TABLE tutor_usage_hidden RENAME TO tutor_usage");
	}
	assert.deepEqual(
		(await written()).map(({ event, outcome }) => ({ event, outcome })),
		[{ event: "account.export", outcome: "failed" }],
	);

	// Deletion counts the sessions it revokes. A second sign-in adds one.
	await student.login();
	const deletion = await call("DELETE", "/v1/account", 204, {
		token: student.token,
	});
	assert.deepEqual((await written()).map(pick), [
		{
			event: "account.deletion_requested",
			outcome: "succeeded",
			details: { sessions_revoked: 2 },
			...self("/v1/account", "DELETE", deletion.id),
		},
	]);

	const pending = await call("POST", exportRoute, 200, {
		body: student.credentials,
	});
	assert.equal(pending.response.json().account.pending_deletion, true);
	const restore = await call("POST", "/v1/account/restore", 204, {
		body: student.credentials,
	});
	const again = await call("POST", "/v1/account/restore", 409, {
		body: student.credentials,
	});
	assert.deepEqual((await written()).map(pick), [
		{
			event: "account.export",
			outcome: "succeeded",
			details: {},
			...self(exportRoute, "POST", pending.id),
		},
		{
			event: "account.restored",
			outcome: "succeeded",
			details: {},
			...self("/v1/account/restore", "POST", restore.id),
		},
		{
			event: "account.restored",
			outcome: "rejected",
			details: {},
			...self("/v1/account/restore", "POST", again.id),
		},
	]);

	// The purge is audited after it commits, with the run's request ID.
	const token = await student.login();
	await call("DELETE", "/v1/account", 204, { token });
	await written();
	const run = randomUUID();
	assert.equal(await purgeAccount(pool, run), false);
	assert.deepEqual(await written(), [], "nothing due yet");
	await pool.query(
		"UPDATE accounts SET deletion_requested_at=now()-interval '30 days' WHERE id=$1",
		[student.id],
	);
	assert.equal(await purgeAccount(pool, run), true);
	const {
		rows: [{ rows_removed }],
	} = await pool.query("SELECT rows_removed FROM deletion_audit");
	assert.deepEqual((await written()).map(pick), [
		{
			event: "account.purged",
			outcome: "succeeded",
			details: { rows_removed: Number(rows_removed) },
			request_id: run,
			actor_type: "system",
			actor_id: null,
			target_account_id: student.id,
			method: null,
			route: "purge",
		},
	]);

	// Admin reads record every attempt. Query values such as the email
	// filter are never logged, only the parameter names.
	const other = await register();
	const missing = randomUUID();
	const reads = [
		{ url: "/v1/admin/accounts", status: 401, who: undefined },
		{ url: `/v1/admin/accounts/${other.id}`, status: 403, who: other },
		{
			url: `/v1/admin/accounts?limit=1&email=${encodeURIComponent(other.credentials.email)}`,
			status: 200,
			who: admin,
		},
		{ url: `/v1/admin/accounts/${other.id}`, status: 200, who: admin },
		{ url: `/v1/admin/accounts/${missing}`, status: 404, who: admin },
		{ url: "/v1/admin/jobs?status=failed", status: 200, who: admin },
		{ url: "/v1/admin/jobs?cursor=bad", status: 400, who: admin },
		{
			url: `/v1/admin/usage?account_id=${other.id}&from=2026-12-01&to=2026-12-03`,
			status: 200,
			who: admin,
		},
	];
	const ids: string[] = [];
	for (const { url, status, who } of reads)
		ids.push((await call("GET", url, status, { token: who?.token })).id);
	assert.deepEqual(
		(await written()).map(pick),
		[
			[null, "unauthenticated", null, "/v1/admin/accounts", 401, [], null],
			[other.id, "denied", other.id, "/v1/admin/accounts/:id", 403, [], null],
			[
				admin.id,
				"succeeded",
				null,
				"/v1/admin/accounts",
				200,
				["email", "limit"],
				1,
			],
			[admin.id, "succeeded", other.id, "/v1/admin/accounts/:id", 200, [], 1],
			[admin.id, "rejected", missing, "/v1/admin/accounts/:id", 404, [], null],
			[admin.id, "succeeded", null, "/v1/admin/jobs", 200, ["status"], 0],
			[admin.id, "rejected", null, "/v1/admin/jobs", 400, ["cursor"], null],
			[
				admin.id,
				"succeeded",
				other.id,
				"/v1/admin/usage",
				200,
				["account_id", "from", "to"],
				3,
			],
		].map(([actor, outcome, target, route, status, parameters, items], i) => ({
			event: "admin.read",
			outcome,
			details: {
				operation: {
					"/v1/admin/accounts": "listAdminAccounts",
					"/v1/admin/accounts/:id": "getAdminAccount",
					"/v1/admin/jobs": "listAdminJobs",
					"/v1/admin/usage": "getAdminUsage",
				}[route as string],
				status,
				parameters,
				items,
			},
			request_id: ids[i],
			actor_type: "account",
			actor_id: actor,
			target_account_id: target,
			method: "GET",
			route,
		})),
	);
});
