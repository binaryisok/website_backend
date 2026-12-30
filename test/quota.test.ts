import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { Ajv2020 } from "ajv/dist/2020.js";
import { Pool } from "pg";
import { buildApp } from "../src/app.js";
import { migrate } from "../src/db.js";
import { documentQuota, quotaHeaders } from "../src/quota.js";
import { openConversation, reserve } from "../src/tutor/persistence.js";

const spec = JSON.parse(readFileSync("openapi.json", "utf8"));
const names = Object.keys(quotaHeaders);
const lower = names.map((name) => name.toLowerCase());
const bearer = (operation: { security?: object[] }) =>
	(operation.security ?? []).some((entry) => "bearerAuth" in entry);
const operations = () =>
	Object.entries(spec.paths).flatMap(([path, methods]) =>
		Object.entries(methods as Record<string, Record<string, never>>).map(
			([method, operation]) => ({ path, method, operation }),
		),
	);

test("every bearer operation documents the quota headers on non-401 responses", () => {
	assert.deepEqual(names, [
		"X-Quota-Plan",
		"X-Quota-Tutor-Turns-Limit",
		"X-Quota-Tutor-Turns-Remaining",
		"X-Quota-Tutor-Turns-Reset",
	]);
	for (const name of names) {
		const { description, ...schema } = quotaHeaders[name];
		assert.deepEqual(spec.components.headers[name], { description, schema });
	}
	let documented = 0;
	for (const { path, method, operation } of operations()) {
		const responses = operation.responses as Record<
			string,
			{ headers?: Record<string, unknown> }
		>;
		for (const [status, response] of Object.entries(responses)) {
			const refs = names.map((name) => response.headers?.[name]);
			if (bearer(operation) && status !== "401") {
				documented++;
				assert.deepEqual(
					refs,
					names.map((name) => ({ $ref: `#/components/headers/${name}` })),
					`${method} ${path} ${status}`,
				);
			} else
				assert.deepEqual(
					refs.filter(Boolean),
					[],
					`${method} ${path} ${status}`,
				);
		}
	}
	assert.ok(documented > 0);
	// Unauthenticated operations stay unchanged.
	assert.equal(
		spec.paths["/v1/auth/login"].post.responses[200].headers,
		undefined,
	);
	assert.equal(spec.paths["/v1/health"].get.responses[200].headers, undefined);
});

test("documentQuota keeps existing response headers and skips other operations", () => {
	const document = documentQuota({
		paths: {
			"/a": {
				get: {
					security: [{ bearerAuth: [] }],
					responses: {
						200: { headers: { Vary: { schema: { type: "string" } } } },
						401: {},
					},
				},
				post: { responses: { 200: {} } },
			},
		},
	});
	const { get, post } = document.paths["/a"];
	assert.deepEqual(Object.keys(get.responses[200].headers ?? {}), [
		"Vary",
		...names,
	]);
	assert.equal((get.responses[401] as { headers?: object }).headers, undefined);
	assert.equal(
		(post.responses[200] as { headers?: object }).headers,
		undefined,
	);
});

test("responses carry the signed-in account's plan quota and remaining tutor turns", async (t) => {
	const connectionString = process.env.DATABASE_URL;
	assert.ok(connectionString);
	const schema = `quota_${randomBytes(8).toString("hex")}`;
	const pool = new Pool({
		connectionString,
		// The quota day is UTC whatever the session time zone.
		options: `-c search_path=${schema} -c timezone=Asia/Kolkata`,
	});
	const app = buildApp({
		pool,
		secret: randomBytes(32).toString("hex"),
		limits: { free: 3, pro: 7 },
	});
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

	const validator = new Ajv2020({ strict: false });
	function quota(response: Awaited<ReturnType<typeof app.inject>>) {
		const values = Object.fromEntries(
			names.map((name) => [name, response.headers[name.toLowerCase()]]),
		);
		for (const name of names) {
			const { description: _, ...schema } = quotaHeaders[name];
			const raw = values[name];
			assert.equal(typeof raw, "string", name);
			const value = schema.type === "integer" ? Number(raw) : raw;
			if (schema.type === "integer")
				assert.match(String(raw), /^\d+$/, `${name} ${raw}`);
			assert.ok(validator.validate(schema, value), `${name} ${raw}`);
		}
		return {
			plan: values["X-Quota-Plan"],
			limit: Number(values["X-Quota-Tutor-Turns-Limit"]),
			remaining: Number(values["X-Quota-Tutor-Turns-Remaining"]),
			reset: Number(values["X-Quota-Tutor-Turns-Reset"]),
		};
	}
	const absent = (response: Awaited<ReturnType<typeof app.inject>>) =>
		assert.deepEqual(
			lower.filter((name) => name in response.headers),
			[],
		);
	const midnight = () => {
		const now = new Date();
		return (
			Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1) /
			1000
		);
	};

	async function register() {
		const payload = {
			email: `${randomUUID()}@example.org`,
			password: randomUUID(),
		};
		absent(
			await app.inject({
				method: "POST",
				url: "/v1/auth/register",
				payload: { ...payload, age_attested: true, client_surface: "web" },
			}),
		);
		const login = await app.inject({
			method: "POST",
			url: "/v1/auth/login",
			payload,
		});
		absent(login);
		const authorization = `Bearer ${login.json().access_token}`;
		const me = await app.inject({
			url: "/v1/auth/me",
			headers: { authorization },
		});
		return { authorization, id: me.json().id as string };
	}
	const me = (authorization?: string) =>
		app.inject({
			url: "/v1/auth/me",
			headers: authorization ? { authorization } : {},
		});
	const owner = await register();
	const other = await register();

	const before = midnight();
	const fresh = quota(await me(owner.authorization));
	assert.deepEqual(
		{ ...fresh, reset: undefined },
		{ plan: "free", limit: 3, remaining: 3, reset: undefined },
	);
	assert.ok([before, midnight()].includes(fresh.reset), String(fresh.reset));

	// An admitted turn is counted on the response of the next request.
	const conversation = randomUUID();
	await openConversation(pool, conversation, owner.id, 0);
	const turn = { type: "text" as const, client_message_id: "t1", text: "Hi" };
	assert.equal(
		await reserve(pool, conversation, owner.id, turn, 3, undefined),
		"OK",
	);
	assert.equal(quota(await me(owner.authorization)).remaining, 2);
	assert.equal(quota(await me(other.authorization)).remaining, 3);

	// Error responses after authentication carry the headers too.
	const missing = await app.inject({
		url: `/v1/jobs/${randomUUID()}`,
		headers: { authorization: owner.authorization },
	});
	assert.equal(missing.statusCode, 404);
	assert.equal(quota(missing).remaining, 2);

	// The plan is read live from the accounts table.
	await pool.query("UPDATE accounts SET plan='pro' WHERE id=$1", [owner.id]);
	assert.deepEqual(
		{ ...quota(await me(owner.authorization)), reset: undefined },
		{ plan: "pro", limit: 7, remaining: 6, reset: undefined },
	);
	// Usage above the limit (after a downgrade) reports zero, never negative.
	await pool.query("UPDATE accounts SET plan='free' WHERE id=$1", [owner.id]);
	await pool.query(
		"UPDATE tutor_usage SET turns=5 WHERE account_id=$1 AND day=(now() AT TIME ZONE 'UTC')::date",
		[owner.id],
	);
	assert.equal(quota(await me(owner.authorization)).remaining, 0);
	// Earlier days do not count.
	await pool.query(
		"INSERT INTO tutor_usage(account_id,day,turns) VALUES($1,(now() AT TIME ZONE 'UTC')::date-1,9)",
		[other.id],
	);
	assert.equal(quota(await me(other.authorization)).remaining, 3);

	// No headers before the token is accepted or on unauthenticated routes.
	for (const authorization of [undefined, "Bearer not-a-token"]) {
		const response = await me(authorization);
		assert.equal(response.statusCode, 401);
		absent(response);
	}
	absent(await app.inject({ url: "/v1/health" }));

	// A failed quota read drops the headers and keeps the response.
	await pool.query("ALTER TABLE tutor_usage RENAME TO tutor_usage_hidden");
	try {
		const response = await me(owner.authorization);
		assert.equal(response.statusCode, 200);
		assert.equal(response.json().id, owner.id);
		absent(response);
	} finally {
		await pool.query("ALTER TABLE tutor_usage_hidden RENAME TO tutor_usage");
	}
	assert.equal(quota(await me(owner.authorization)).remaining, 0);
});
