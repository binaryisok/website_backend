import { Pool } from "pg";
import { randomBytes, randomUUID } from "node:crypto";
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
test("OpenAPI includes every registered operation and no extra paths", async (t) => {
	const pool = new Pool();
	const app = buildApp({ pool, secret: randomBytes(32).toString("hex") });
	t.after(async () => {
		await app.close();
		await pool.end();
	});
	const registered = new Set<string>();
	app.addHook("onRoute", (route) => {
		for (const method of [route.method].flat()) {
			// Fastify automatically adds HEAD for each GET.
			if (method === "HEAD") continue;
			const path = route.url.replace(/:(\w+)/g, "{$1}");
			registered.add(method.toLowerCase() + " " + path);
		}
	});
	await app.ready();
	const documented = new Set(
		Object.entries(spec.paths).flatMap(([path, operations]) =>
			Object.keys(operations as object).map((method) => method + " " + path),
		),
	);
	assert.deepEqual(documented, registered);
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

test("registration publishes both client surfaces and echoes logged request IDs on success and errors", async (t) => {
	const registration = spec.paths["/v1/auth/register"].post;
	const schema = registration.requestBody.content["application/json"].schema;
	assert.deepEqual(schema.properties.age_attested.enum, [true]);
	assert.deepEqual(schema.properties.client_surface.enum, ["web", "android"]);
	for (const name of ["age_attested", "client_surface"])
		assert(schema.required.includes(name));
	assert.equal(
		registration.responses[422].content["application/json"].schema.$ref,
		"#/components/schemas/ApiError",
	);
	const app = buildApp({
		pool: new Pool(),
		secret: randomBytes(32).toString("hex"),
	});
	t.after(() => app.close());
	const log = t.mock.method(console, "info", () => {});
	const id = randomUUID();
	const headers = { "x-request-id": id };
	const ok = await app.inject({ url: "/v1/health", headers });
	assert.equal(ok.headers["x-request-id"], id);
	const bad = await app.inject({
		url: "/v1/auth/register",
		method: "POST",
		headers,
		payload: {
			email: "test@example.org",
			password: randomUUID(),
			client_surface: "android",
		},
	});
	assert.equal(bad.statusCode, 422);
	assert.equal(bad.headers["x-request-id"], id);
	assert.equal(bad.json().request_id, id);
	const missing = await app.inject("/missing");
	assert.equal(missing.headers["x-request-id"], missing.json().request_id);
	assert.deepEqual(
		log.mock.calls.map(({ arguments: [entry] }) => {
			const { request_id, status } = JSON.parse(entry);
			return [request_id, status];
		}),
		[
			[id, 200],
			[id, 422],
			[missing.json().request_id, 404],
		],
	);
});
