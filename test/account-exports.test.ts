import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { Ajv2020 } from "ajv/dist/2020.js";
import { fullFormats } from "ajv-formats/dist/formats.js";
import { Pool } from "pg";
import { exportLimit, parseRange } from "../src/account-exports.js";
import { buildApp } from "../src/app.js";
import { migrate } from "../src/db.js";
import { snapshot } from "../src/export-schema.js";
import { purgeArtifacts } from "../src/workers/retention.js";
import { purgeAccount } from "../src/workers/purge.js";

const spec = JSON.parse(readFileSync("openapi.json", "utf8"));
const sha = (body: Buffer | string) =>
	createHash("sha256").update(body).digest("hex");

test("parseRange accepts one satisfiable byte range and ignores the rest", () => {
	assert.deepEqual(parseRange("bytes=0-", 10), { start: 0, end: 9 });
	assert.deepEqual(parseRange("bytes=4-", 10), { start: 4, end: 9 });
	assert.deepEqual(parseRange("bytes=2-5", 10), { start: 2, end: 5 });
	assert.deepEqual(parseRange("bytes=2-99", 10), { start: 2, end: 9 });
	assert.deepEqual(parseRange("bytes=-3", 10), { start: 7, end: 9 });
	assert.deepEqual(parseRange("bytes=-30", 10), { start: 0, end: 9 });
	for (const header of [
		undefined,
		"",
		"bytes=",
		"bytes=-",
		"bytes=-0",
		"bytes=10-",
		"bytes=5-2",
		"bytes=0-1,4-5",
		"items=0-1",
		"bytes=a-",
	])
		assert.equal(parseRange(header, 10), null, String(header));
});

test("the retryable export is published with an Idempotency-Key and ranged download", () => {
	const create = spec.paths["/v1/account/exports"].post;
	assert.equal(create.operationId, "createAccountExport");
	assert.deepEqual(create.security, [{ bearerAuth: [] }]);
	const key = create.parameters.find(
		(p: { name: string }) => p.name === "idempotency-key",
	);
	assert.equal(key.in, "header");
	assert.equal(key.required, true);
	for (const status of ["200", "201"])
		assert.deepEqual(
			create.responses[status].content["application/json"].schema.required,
			["id", "size", "sha256", "created_at", "expires_at"],
		);
	assert.ok(create.responses[429]);
	const download = spec.paths["/v1/account/exports/{id}"].get;
	assert.equal(download.operationId, "downloadAccountExport");
	assert.equal(download.parameters[0].name, "id");
	assert.ok(download.responses[206]);
	assert.ok(download.responses[404]);
	assert.equal(spec.paths["/v1/account/exports/{id}"].head, undefined);
});

test("a failed or repeated export resumes the same stored snapshot", async (t) => {
	const connectionString = process.env.DATABASE_URL;
	assert.ok(connectionString);
	const schema = `exports_${randomBytes(8).toString("hex")}`;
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
	const valid = new Ajv2020({ formats: fullFormats, strict: false }).compile(
		snapshot as object,
	);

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
	const create = (authorization: string | undefined, key?: string) =>
		app.inject({
			method: "POST",
			url: "/v1/account/exports",
			headers: {
				...(authorization ? { authorization } : {}),
				...(key ? { "idempotency-key": key } : {}),
			},
		});
	const download = (
		authorization: string,
		id: string,
		headers: Record<string, string> = {},
	) =>
		app.inject({
			url: `/v1/account/exports/${id}`,
			headers: { authorization, ...headers },
		});
	const stored = async (account: string) =>
		(
			await pool.query(
				"SELECT id FROM account_exports WHERE account_id=$1 ORDER BY created_at",
				[account],
			)
		).rows.map((row) => row.id as string);

	const owner = await register();
	const other = await register();

	assert.equal((await create(undefined, "k1")).statusCode, 401);
	const missing = await create(owner.authorization);
	assert.equal(missing.statusCode, 400);
	assert.equal(missing.json().code, "BAD_REQUEST");
	assert.equal((await create(owner.authorization, "bad key!")).statusCode, 400);

	// A failed build stores nothing; the retry with the same key builds it.
	await pool.query("ALTER TABLE tutor_usage RENAME TO tutor_usage_hidden");
	try {
		const failed = await create(owner.authorization, "retry-1");
		assert.equal(failed.statusCode, 500);
		assert.equal(failed.json().code, "INTERNAL_ERROR");
	} finally {
		await pool.query("ALTER TABLE tutor_usage_hidden RENAME TO tutor_usage");
	}
	assert.deepEqual(await stored(owner.id), []);

	const first = await create(owner.authorization, "retry-1");
	assert.equal(first.statusCode, 201);
	const meta = first.json();
	assert.equal(first.headers.location, `/v1/account/exports/${meta.id}`);
	assert.equal(first.headers["cache-control"], "private, no-store");
	assert.match(meta.sha256, /^[0-9a-f]{64}$/);

	// Later changes do not alter an export already built for this key.
	await pool.query(
		"INSERT INTO jobs(account_id,idempotency_key,request,status) VALUES($1,$2,$3,'queued')",
		[owner.id, randomUUID(), { kind: "worksheet" }],
	);
	const replay = await create(owner.authorization, "retry-1");
	assert.equal(replay.statusCode, 200);
	assert.deepEqual(replay.json(), meta);
	assert.deepEqual(await stored(owner.id), [meta.id]);

	const full = await download(owner.authorization, meta.id);
	assert.equal(full.statusCode, 200);
	assert.equal(full.headers["content-type"], "application/json");
	assert.equal(
		full.headers["content-disposition"],
		'attachment; filename="account.json"',
	);
	assert.equal(full.headers["cache-control"], "no-store");
	assert.equal(full.headers["accept-ranges"], "bytes");
	assert.equal(full.headers.etag, `"${meta.sha256}"`);
	assert.equal(Number(full.headers["content-length"]), meta.size);
	assert.equal(full.rawPayload.length, meta.size);
	assert.equal(sha(full.rawPayload), meta.sha256);
	const document = full.json() as { account: { id: string }; jobs: unknown[] };
	assert.ok(valid(document), JSON.stringify(valid.errors));
	assert.equal(document.account.id, owner.id);
	assert.deepEqual(document.jobs, []);

	// A download that broke after `cut` bytes resumes with Range and If-Range.
	const cut = Math.floor(meta.size / 3);
	const rest = await download(owner.authorization, meta.id, {
		range: `bytes=${cut}-`,
		"if-range": full.headers.etag as string,
	});
	assert.equal(rest.statusCode, 206);
	assert.equal(
		rest.headers["content-range"],
		`bytes ${cut}-${meta.size - 1}/${meta.size}`,
	);
	assert.equal(Number(rest.headers["content-length"]), meta.size - cut);
	assert.equal(rest.headers.etag, full.headers.etag);
	const joined = Buffer.concat([
		full.rawPayload.subarray(0, cut),
		rest.rawPayload,
	]);
	assert.equal(sha(joined), meta.sha256);

	const middle = await download(owner.authorization, meta.id, {
		range: "bytes=1-4",
	});
	assert.equal(middle.statusCode, 206);
	assert.equal(
		middle.rawPayload.toString(),
		full.rawPayload.toString("utf8", 1, 5),
	);

	// A changed ETag or an unusable range sends the whole snapshot again.
	for (const headers of <Record<string, string>[]>[
		{ range: `bytes=${cut}-`, "if-range": `"${"0".repeat(64)}"` },
		{ range: `bytes=${meta.size}-` },
		{ range: "bytes=0-1,5-6" },
	]) {
		const whole = await download(owner.authorization, meta.id, headers);
		assert.equal(whole.statusCode, 200, JSON.stringify(headers));
		assert.equal(sha(whole.rawPayload), meta.sha256);
	}

	// Only the owner can download, and HEAD is not exposed.
	assert.equal((await download(other.authorization, meta.id)).statusCode, 404);
	assert.equal(
		(await download(owner.authorization, randomUUID())).statusCode,
		404,
	);
	assert.equal(
		(await download(owner.authorization, "not-a-uuid")).statusCode,
		400,
	);
	assert.equal(
		(
			await app.inject({
				url: `/v1/account/exports/${meta.id}`,
			})
		).statusCode,
		401,
	);
	// Keys are scoped by account: the same key builds the other account's own.
	const peer = await create(other.authorization, "retry-1");
	assert.equal(peer.statusCode, 201);
	assert.notEqual(peer.json().id, meta.id);

	// Each finished download is audited as an account export.
	const audits = await pool.query(
		"SELECT outcome,route,details FROM audit_log WHERE event='account.export' AND actor_id=$1 ORDER BY occurred_at",
		[owner.id],
	);
	assert.ok(audits.rows.length >= 6);
	for (const row of audits.rows)
		assert.deepEqual(row, {
			outcome: "succeeded",
			route: "/v1/account/exports/:id",
			details: {},
		});

	// Concurrent retries with one key store one export and agree on it.
	const racers = await Promise.all(
		Array.from({ length: 8 }, () => create(owner.authorization, "retry-2")),
	);
	const ids = new Set(racers.map((r) => r.json().id));
	assert.equal(ids.size, 1);
	assert.deepEqual(
		racers.map((r) => r.statusCode).sort(),
		[200, 200, 200, 200, 200, 200, 200, 201],
	);
	assert.equal((await stored(owner.id)).length, 2);

	// The stored copies per account are capped; a known key still replays.
	assert.equal(exportLimit, 3);
	assert.equal((await create(owner.authorization, "retry-3")).statusCode, 201);
	const capped = await create(owner.authorization, "retry-4");
	assert.equal(capped.statusCode, 429);
	assert.equal(capped.json().code, "CONFLICT");
	assert.equal((await create(owner.authorization, "retry-1")).statusCode, 200);

	// An expired export is gone; its key then builds a new one.
	await pool.query(
		"UPDATE account_exports SET expires_at=now()-interval '1 second' WHERE id=$1",
		[meta.id],
	);
	assert.equal((await download(owner.authorization, meta.id)).statusCode, 404);
	const rebuilt = await create(owner.authorization, "retry-1");
	assert.equal(rebuilt.statusCode, 201);
	assert.notEqual(rebuilt.json().id, meta.id);
	assert.equal(
		(await download(owner.authorization, rebuilt.json().id)).json().jobs.length,
		1,
	);

	// Retention deletes expired copies of every account.
	await pool.query(
		"UPDATE account_exports SET expires_at=now()-interval '1 second' WHERE account_id=$1",
		[other.id],
	);
	const removed = await purgeArtifacts(pool, 90);
	assert.equal(removed?.account_export, 1);
	assert.deepEqual(
		await stored(other.id),
		[],
		"retention removed the expired export",
	);

	// The 30-day purge erases the account's stored exports with it.
	await pool.query(
		"UPDATE accounts SET deletion_requested_at=now()-interval '31 days' WHERE id=$1",
		[owner.id],
	);
	assert.equal(await purgeAccount(pool), true);
	assert.deepEqual(await stored(owner.id), []);
});
