import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { Ajv2020 } from "ajv/dist/2020.js";
import { fullFormats } from "ajv-formats/dist/formats.js";
import { Pool } from "pg";
import request from "supertest";
import { parse } from "yaml";
import { buildApp } from "../src/app.js";
import { migrate } from "../src/db.js";

const spec = JSON.parse(readFileSync("openapi.json", "utf8"));
const draft = parse(readFileSync("contracts/openapi.contract.yaml", "utf8"));
const validator = new Ajv2020({ formats: fullFormats, strict: false });
validator.addSchema(spec, "v1");
validator.addSchema(draft, "draft");

function matches(ref: string, value: unknown) {
	const check = validator.getSchema(ref);
	assert(check, ref);
	assert(check(value), `${ref} ${validator.errorsText(check.errors)}`);
}

test("Supertest covers the released operation inventory and owner boundaries", async (t) => {
	const pool = new Pool({ connectionString: process.env.DATABASE_URL });
	const app = buildApp({ pool, secret: randomBytes(32).toString("hex") });
	t.after(async () => {
		await app.close();
		await pool.end();
	});
	await migrate(pool);
	await app.ready();
	const http = request(app.server);
	const covered = new Set<string>();
	async function run(
		method: "get" | "post",
		path: string,
		status: number,
		options: { token?: string; body?: object; key?: string; id?: string } = {},
	) {
		const call = http[method](path.replace("{id}", options.id ?? ""));
		if (options.token) call.set("Authorization", `Bearer ${options.token}`);
		if (options.key) call.set("Idempotency-Key", options.key);
		if (options.body) call.send(options.body);
		const response = await call.expect(status);
		const responses = spec.paths[path][method].responses;
		const code = responses[status] ? status : `${Math.floor(status / 100)}XX`;
		const pointer = path.replaceAll("/", "~1");
		assert(responses[code]);
		if (status === 204) assert.equal(response.text, "");
		else
			matches(
				`v1#/paths/${pointer}/${method}/responses/${code}/content/application~1json/schema`,
				response.body,
			);
		covered.add(`${method} ${path}`);
		return response.body;
	}
	const health = await run("get", "/v1/health", 200);
	matches("draft#/components/schemas/Health/properties/status", health.status);
	await run("get", "/v1/tutor", 426);
	const credentials = () => ({
		email: `${randomUUID()}@example.org`,
		password: randomUUID(),
	});
	const owner = credentials();
	await run("post", "/v1/auth/register", 201, { body: owner });
	const other = (
		await run("post", "/v1/auth/register", 201, { body: credentials() })
	).access_token;
	const login = await run("post", "/v1/auth/login", 200, { body: owner });
	const { access_token: token } = await run("post", "/v1/auth/refresh", 200, {
		body: { refresh_token: login.refresh_token },
	});
	assert.equal(
		(await run("get", "/v1/auth/me", 200, { token })).email,
		owner.email,
	);
	for (const [path, body] of Object.entries({
		"/v1/jobs": { kind: "worksheet", topic: "Optics", question_count: 3 },
		"/v1/evaluations": { script: randomUUID() },
		"/v1/pdfs": { html: `<p>${randomUUID()}</p>` },
	})) {
		const key = randomUUID();
		matches("draft#/components/parameters/IdempotencyKey/schema", key);
		await run("post", path, 400, { body, token });
		await run("post", path, 401, { body, key });
		const job = await run("post", path, 202, { body, key, token });
		assert.equal(job.status, "queued");
		matches("draft#/components/schemas/Job/properties/id", job.id);
		matches("draft#/components/schemas/JobStatus", job.status);
		const read = `${path}/{id}`;
		const id = job.id;
		assert.deepEqual(await run("get", read, 200, { token, id }), job);
		await run("get", read, 401, { id });
		const denied = await run("get", read, 404, { token: other, id });
		const missing = await run("get", read, 404, {
			token: other,
			id: randomUUID(),
		});
		assert.deepEqual(
			{ ...denied, request_id: null },
			{ ...missing, request_id: null },
		);
		// The same key must neither reveal a script match nor replay the owner's job.
		const independent = await run("post", path, 202, {
			token: other,
			key,
			body: "script" in body ? { script: randomUUID() } : body,
		});
		assert.notEqual(independent.id, id);
		await run("get", read, 404, { token, id: independent.id });
		assert.deepEqual(await run("post", path, 202, { token, key, body }), job);
	}
	await run("post", "/v1/auth/logout", 204, { token });
	await run("get", "/v1/auth/me", 401, { token });
	assert.deepEqual(
		covered,
		new Set(
			Object.keys(spec.paths).flatMap((path) =>
				Object.keys(spec.paths[path]).map((method) => `${method} ${path}`),
			),
		),
	);
});

// v2 is a draft with different operations, authentication and wire shapes.
test("draft OpenAPI references resolve and operation IDs are unique", () => {
	assert.equal(draft.openapi, "3.1.0");
	const ids = new Set<string>();
	for (const path of Object.values(draft.paths) as Record<
		string,
		{ operationId: string }
	>[]) {
		for (const [method, operation] of Object.entries(path)) {
			if (method === "parameters") continue;
			assert(
				operation.operationId && !ids.has(operation.operationId),
				operation.operationId,
			);
			ids.add(operation.operationId);
		}
	}
	function visit(node: unknown) {
		if (!node || typeof node !== "object") return;
		if ("$ref" in node) {
			const ref = String(node.$ref);
			assert(ref.startsWith("#/"), ref);
			let current = draft;
			for (const part of ref.slice(2).split("/")) {
				current = current[part.replaceAll("~1", "/").replaceAll("~0", "~")];
				assert(current, ref);
			}
		}
		for (const child of Object.values(node)) visit(child);
	}
	visit(draft);
});

test("draft evaluation and PDF operations validate inputs, accepted jobs and errors", () => {
	const id = randomUUID();
	const now = new Date().toISOString();
	for (const [path, kind, input] of [
		[
			"evaluations",
			"evaluation.subjective",
			{ question_id: id, answer_text: "x=2" },
		],
		["pdf/exports", "pdf.export", { source: { type: "evaluation", id } }],
	] as const) {
		const post = draft.paths[`/${path}`].post;
		assert(
			post.parameters.some(
				(p: { $ref: string }) =>
					p.$ref === "#/components/parameters/IdempotencyKey",
			),
		);
		const schema = post.requestBody.content["application/json"].schema;
		matches(`draft${schema.$ref}`, input);
		assert.equal(validator.getSchema(`draft${schema.$ref}`)?.({}), false);
		assert.equal(
			post.responses[202].$ref,
			"#/components/responses/JobAccepted",
		);
		const job = {
			id,
			kind,
			status: "queued",
			created_at: now,
			updated_at: now,
		};
		const ref =
			"draft#/components/responses/JobAccepted/content/application~1json/schema";
		matches(ref, job);
		assert.equal(
			validator.getSchema(ref)?.({ ...job, status: "unknown" }),
			false,
		);
	}
	const error = {
		code: "not_found",
		message: "Missing",
		details: {},
		request_id: id,
	};
	matches("draft#/components/schemas/Error", error);
	assert.equal(
		validator.getSchema("draft#/components/schemas/Error")?.({
			...error,
			code: "unknown",
		}),
		false,
	);
});
