import { Pool } from "pg";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020.js";
import { buildApp } from "../src/app.js";
const spec = JSON.parse(readFileSync("openapi.json", "utf8"));
test("health matches committed contract and generated API is current", async (t) => {
	const app = buildApp({
		pool: new Pool(),
		secret: randomBytes(32).toString("hex"),
	});
	t.after(() => app.close());
	const res = await app.inject("/v1/health");
	assert.equal(res.statusCode, 200);
	assert.deepEqual(JSON.parse(JSON.stringify(app.swagger())), spec);
	assert.equal(spec.openapi, "3.1.0");
	assert.ok(
		new Ajv2020().validate(
			spec.paths["/v1/health"].get.responses[200].content["application/json"]
				.schema,
			res.json(),
		),
	);
});
test("errors match contract without exposing exceptions", async (t) => {
	const app = buildApp({
		pool: new Pool(),
		secret: randomBytes(32).toString("hex"),
	});
	t.after(() => app.close());
	app.get("/failure", () => {
		throw new Error("private");
	});
	for (const [url, status] of [
		["/missing", 404],
		["/failure", 500],
	] as const) {
		const res = await app.inject(url);
		assert.equal(res.statusCode, status);
		assert.ok(
			new Ajv2020().validate(spec.components.schemas.ApiError, res.json()),
		);
		assert.ok(!res.body.includes("private"));
	}
});

test("liveness stays up while the database is unavailable", async (t) => {
	const pool = new Pool();
	await pool.end();
	const app = buildApp({ pool, secret: randomBytes(32).toString("hex") });
	t.after(() => app.close());
	assert.equal((await app.inject("/v1/health")).statusCode, 200);
	const res = await app.inject("/v1/ready");
	assert.equal(res.statusCode, 503);
	assert.ok(
		new Ajv2020().validate(spec.components.schemas.ApiError, res.json()),
	);
});
