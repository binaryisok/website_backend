import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { Ajv2020 } from "ajv/dist/2020.js";
import { fullFormats } from "ajv-formats/dist/formats.js";
import { Pool } from "pg";
import { buildApp } from "../src/app.js";
import { migrate } from "../src/db.js";
import { statusBudget } from "../src/status.js";

const spec = JSON.parse(readFileSync("openapi.json", "utf8"));
const ajv = new Ajv2020({ formats: fullFormats, strict: false });
ajv.addSchema(spec, "v1");
const ok = ajv.getSchema(
	"v1#/paths/~1v1~1status/get/responses/200/content/application~1json/schema",
);
const envelope = ajv.getSchema("v1#/components/schemas/ApiError");

// A dependency stub that counts probes and answers with a chosen status.
async function stub(path: string, status: () => number) {
	let hits = 0;
	const server: Server = createServer((req, res) => {
		hits++;
		const code = req.url === path ? status() : 404;
		res.writeHead(code, { "content-type": "text/plain" });
		res.end("stack trace: secret-internal-detail at 10.0.0.7");
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;
	return {
		url: `http://127.0.0.1:${port}`,
		hits: () => hits,
		close: () => new Promise((resolve) => server.close(resolve)),
	};
}
const secret = randomBytes(32).toString("hex");
const signing = randomBytes(32).toString("hex");

test("status reports ok for every healthy dependency against the contract", async (t) => {
	const pool = new Pool({ connectionString: process.env.DATABASE_URL });
	await migrate(pool);
	const llm = await stub("/v1/health", () => 200);
	const pdf = await stub("/ready", () => 200);
	const app = buildApp({
		pool,
		secret,
		llm: { url: llm.url, secret: signing },
		pdf: { url: pdf.url },
	});
	t.after(async () => {
		await app.close();
		await pool.end();
		await llm.close();
		await pdf.close();
	});
	const res = await app.inject("/v1/status");
	assert.equal(res.statusCode, 200);
	assert.equal(res.headers["cache-control"], "no-cache");
	const body = res.json();
	assert.ok(ok?.(body), ajv.errorsText(ok?.errors));
	assert.equal(body.status, "ok");
	assert.deepEqual(body.components, {
		database: "ok",
		tutor: "ok",
		renderer: "ok",
	});
	assert.ok(Math.abs(Date.parse(body.checked_at) - Date.now()) < 10000);
});

test("status degrades without leaking addresses, bodies or errors", async (t) => {
	const pool = new Pool({ connectionString: process.env.DATABASE_URL });
	await migrate(pool);
	const llm = await stub("/v1/health", () => 500);
	// Nothing listens on the renderer port after close, so the probe fails to connect.
	const gone = await stub("/ready", () => 200);
	await gone.close();
	const app = buildApp({
		pool,
		secret,
		llm: { url: llm.url, secret: signing },
		pdf: { url: gone.url },
	});
	t.after(async () => {
		await app.close();
		await pool.end();
		await llm.close();
	});
	const res = await app.inject("/v1/status");
	assert.equal(res.statusCode, 200);
	const body = res.json();
	assert.ok(ok?.(body), ajv.errorsText(ok?.errors));
	assert.deepEqual(body.components, {
		database: "ok",
		tutor: "down",
		renderer: "down",
	});
	assert.equal(body.status, "degraded");
	assert.deepEqual(Object.keys(body).sort(), [
		"checked_at",
		"components",
		"status",
	]);
	for (const leak of [
		"127.0.0.1",
		new URL(llm.url).port,
		new URL(gone.url).port,
		"secret-internal-detail",
		"ECONNREFUSED",
		"10.0.0.7",
		signing,
	])
		assert.ok(!res.body.includes(leak), leak);
});

test("status reports the database down and unconfigured dependencies", async (t) => {
	const pool = new Pool();
	await pool.end();
	const app = buildApp({ pool, secret });
	t.after(() => app.close());
	const res = await app.inject("/v1/status");
	assert.equal(res.statusCode, 200);
	const body = res.json();
	assert.ok(ok?.(body), ajv.errorsText(ok?.errors));
	assert.equal(body.status, "down");
	assert.deepEqual(body.components, {
		database: "down",
		tutor: "not_configured",
		renderer: "not_configured",
	});
	assert.ok(!res.body.includes("Pool"));
});

test("status shares one probe round per cache window", async (t) => {
	const pool = new Pool({ connectionString: process.env.DATABASE_URL });
	await migrate(pool);
	let code = 200;
	const llm = await stub("/v1/health", () => code);
	const app = buildApp({
		pool,
		secret,
		llm: { url: llm.url, secret: signing },
		status: { cacheMs: 200 },
	});
	t.after(async () => {
		await app.close();
		await pool.end();
		await llm.close();
	});
	const first = await Promise.all(
		Array.from({ length: 5 }, () => app.inject("/v1/status")),
	);
	assert.ok(first.every((res) => res.json().components.tutor === "ok"));
	assert.equal(llm.hits(), 1);
	code = 503;
	assert.equal((await app.inject("/v1/status")).json().status, "ok");
	assert.equal(llm.hits(), 1);
	await new Promise((resolve) => setTimeout(resolve, 250));
	const after = (await app.inject("/v1/status")).json();
	assert.equal(after.status, "degraded");
	assert.equal(after.components.tutor, "down");
	assert.equal(llm.hits(), 2);
});

test("status is rate limited per client IP with the error envelope", async (t) => {
	const pool = new Pool();
	await pool.end();
	const app = buildApp({ pool, secret, status: { limit: 3 } });
	t.after(() => app.close());
	const from = (remoteAddress: string) =>
		app.inject({ url: "/v1/status", remoteAddress });
	for (let i = 0; i < 3; i++)
		assert.equal((await from("203.0.113.1")).statusCode, 200);
	const limited = await from("203.0.113.1");
	assert.equal(limited.statusCode, 429);
	assert.ok(envelope?.(limited.json()), ajv.errorsText(envelope?.errors));
	assert.equal(limited.json().request_id, limited.headers["x-request-id"]);
	const retry = Number(limited.headers["retry-after"]);
	assert.ok(Number.isInteger(retry) && retry >= 1 && retry <= 60);
	assert.equal((await from("203.0.113.2")).statusCode, 200);
	// The budget is per route: other public routes stay available.
	assert.equal(
		(await app.inject({ url: "/v1/health", remoteAddress: "203.0.113.1" }))
			.statusCode,
		200,
	);
});

test("status budget resets each minute and bounds tracked clients", () => {
	const allow = statusBudget(2);
	const start = 1_000_000;
	assert.deepEqual(allow("a", start), { allowed: true, retry: 60 });
	assert.equal(allow("a", start + 1000).allowed, true);
	assert.deepEqual(allow("a", start + 30500), { allowed: false, retry: 30 });
	assert.equal(allow("a", start + 60000).allowed, true);
	const crowded = statusBudget(1);
	for (let i = 0; i < 10000; i++) crowded(`ip-${i}`, start);
	assert.equal(crowded("new", start).allowed, false);
	assert.equal(crowded("new", start + 60000).allowed, true);
});
