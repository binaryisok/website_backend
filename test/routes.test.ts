import { purgeAccount } from "../src/workers/purge.js";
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
		method: "get" | "post" | "delete",
		path: string,
		status: number,
		options: { token?: string; body?: object; key?: string; id?: string } = {},
	) {
		const call = http[method](
			path
				.replace("{session_id}", options.id ?? "")
				.replace("{message_id}", options.id ?? "")
				.replace("{id}", options.id ?? ""),
		);
		if (options.token) call.set("Authorization", `Bearer ${options.token}`);
		if (options.key) call.set("Idempotency-Key", options.key);
		if (options.body) call.send(options.body);
		const response = await call.expect(status);
		if (path === "/v1/account/export" && status === 200) {
			assert.equal(
				response.headers["content-disposition"],
				'attachment; filename="account.json"',
			);
			assert.equal(response.headers["cache-control"], "no-store");
			assert.match(response.headers["content-type"], /^application\/json/);
		}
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
	await run("get", "/v1/ready", 200);
	await run("get", "/v1/status", 200);
	matches("draft#/components/schemas/Health/properties/status", health.status);
	await run("get", "/v1/tutor", 426);
	await run("get", "/v1/tutor/ws", 426);
	const credentials = () => ({
		email: `${randomUUID()}@example.org`,
		password: randomUUID(),
	});
	const owner = credentials();
	await run("post", "/v1/auth/register", 201, {
		body: { ...owner, age_attested: true, client_surface: "web" },
	});
	const peer = credentials();
	await run("post", "/v1/auth/register", 201, {
		body: { ...peer, age_attested: true, client_surface: "web" },
	});
	const other = (await run("post", "/v1/auth/login", 200, { body: peer }))
		.access_token;
	const login = await run("post", "/v1/auth/login", 200, { body: owner });
	const bearer = login.access_token;
	await run("get", "/v1/usage", 401);
	await run("get", "/v1/usage", 503, { token: bearer });
	await run("get", "/v1/usage/ledger", 401);
	const base = "/v1/tutor/sessions";
	const sessionPath = base + "/{session_id}";
	matches(
		"draft#/components/schemas/TutorConnection",
		await run("get", "/v1/tutor/connection", 200, { token: bearer }),
	);
	const created = await run("post", base, 201, {
		token: bearer,
		body: { title: "Mechanics" },
	});
	matches(
		"draft#/components/schemas/TutorSessionPage",
		await run("get", base, 200, { token: bearer }),
	);
	const own = { id: created.id, token: bearer };
	await run("post", sessionPath + "/voice", 403, {
		...own,
		body: { client_message_id: randomUUID(), audio_b64: "AQI=" },
	});
	await run("get", sessionPath + "/messages/{message_id}/audio", 404, own);
	matches(
		"draft#/components/schemas/TutorSession",
		await run("get", sessionPath, 200, own),
	);
	await run("get", sessionPath + "/messages", 200, own);
	await run("get", sessionPath + "/messages", 404, {
		id: created.id,
		token: other,
	});
	await run("delete", sessionPath, 404, { id: created.id, token: other });
	await run("delete", sessionPath, 204, own);
	const { access_token: token } = await run("post", "/v1/auth/refresh", 200, {
		body: { refresh_token: login.refresh_token },
	});
	assert.equal(
		(await run("get", "/v1/auth/me", 200, { token })).email,
		owner.email,
	);
	// Email requests answer 202 whatever the account state; bad tokens 400.
	// test/email.test.ts covers the flows.
	const unused = randomBytes(32).toString("base64url");
	for (const email of [peer.email, credentials().email])
		await run("post", "/v1/auth/password-reset", 202, { body: { email } });
	await run("post", "/v1/auth/password-reset/confirm", 400, {
		body: { token: unused, password: randomUUID() },
	});
	await run("post", "/v1/auth/email-verification", 401);
	await run("post", "/v1/auth/email-verification", 202, { token: other });
	await run("post", "/v1/auth/email-verification/confirm", 400, {
		body: { token: unused },
	});
	// Self-service: a wrong current password writes nothing.
	// test/self-service.test.ts covers the flows.
	await run("post", "/v1/auth/password", 401, {
		body: { current_password: peer.password, new_password: randomUUID() },
	});
	await run("post", "/v1/auth/password", 403, {
		token: other,
		body: { current_password: randomUUID(), new_password: randomUUID() },
	});
	await run("post", "/v1/auth/email-change", 403, {
		token: other,
		body: { email: credentials().email, password: randomUUID() },
	});
	await run("post", "/v1/auth/email-change/confirm", 400, {
		body: { token: unused },
	});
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
	const analytics = await run("get", "/v1/analytics/events", 200, { token });
	assert.deepEqual(
		analytics.items.map((event: { name: string }) => event.name),
		["grading.requested", "worksheet.requested"],
	);
	await run("get", "/v1/analytics/events", 401);
	const { id: peerId } = await run("get", "/v1/auth/me", 200, { token: other });
	const admin = [
		"/v1/admin/accounts",
		"/v1/admin/accounts/{id}",
		"/v1/admin/jobs",
		"/v1/admin/usage",
		"/v1/admin/audit",
	];
	for (const path of admin) {
		await run("get", path, 401, { id: peerId });
		await run("get", path, 403, { token, id: peerId });
	}
	// ADM-2 job inspect and actions: the account ID names no job, so 404.
	const jobOperations = [
		["get", "/v1/admin/jobs/{id}"],
		["post", "/v1/admin/jobs/{id}/retry"],
		["post", "/v1/admin/jobs/{id}/cancel"],
	] as const;
	for (const [method, path] of jobOperations) {
		await run(method, path, 401, { id: peerId });
		await run(method, path, 403, { token, id: peerId });
	}
	// Per-account bulk cancel: the ID names an account, so 200 for an admin.
	const accountCancel = "/v1/admin/accounts/{id}/jobs/cancel";
	await run("post", accountCancel, 401, { id: peerId });
	await run("post", accountCancel, 403, { token, id: peerId });
	await pool.query("UPDATE accounts SET role='admin' WHERE id=$1", [peerId]);
	for (const path of admin)
		await run("get", path, 200, { token: other, id: peerId });
	for (const [method, path] of jobOperations)
		await run(method, path, 404, { token: other, id: peerId });
	await run("post", accountCancel, 200, { token: other, id: peerId });
	await pool.query("UPDATE accounts SET role='student' WHERE id=$1", [peerId]);
	await run("get", "/v1/account/export", 401);
	await run("delete", "/v1/account", 401);
	const conversation = randomUUID();
	const { id: ownerId } = await run("get", "/v1/auth/me", 200, { token });
	await pool.query("INSERT INTO tutor_conversations VALUES($1,$2,1)", [
		conversation,
		ownerId,
	]);
	await pool.query(
		"INSERT INTO tutor_turns(conversation_id,client_message_id,fingerprint,account_id) VALUES($1,$2,$3,$4)",
		[conversation, randomUUID(), randomUUID(), ownerId],
	);
	await pool.query("INSERT INTO tutor_events VALUES($1,1,$2)", [
		conversation,
		{ type: "transcript", text: "Explain refraction" },
	]);
	await pool.query("INSERT INTO tutor_usage VALUES($1,current_date,1)", [
		ownerId,
	]);
	const data = await run("get", "/v1/account/export", 200, { token });
	assert.equal(data.jobs.length, 3);
	assert.equal(data.conversations[0].id, conversation);
	assert.equal(data.turns[0].conversation_id, conversation);
	assert.deepEqual(data.events[0].response, {
		type: "transcript",
		text: "Explain refraction",
	});
	assert.equal(data.account.client_surface, "web");
	assert.ok(data.account.age_attested_at);
	assert.equal(data.sessions.length, 1);
	assert.equal(data.render_references.length, 1);
	const render = data.render_references[0];
	const pdf = data.jobs.find((job: { id: string }) => job.id === render.job_id);
	assert.equal(pdf.request.kind, "pdf");
	assert.equal(pdf.status, render.status);
	const peerData = await run("get", "/v1/account/export", 200, {
		token: other,
	});
	assert.deepEqual(peerData.events, []);
	assert(!JSON.stringify(peerData).includes(render.job_id));
	assert(!JSON.stringify(data).includes("fingerprint"));
	assert.equal(data.usage[0].turns, 1);
	assert.equal(data.analytics.length, 2);
	assert(!JSON.stringify(data).includes("refresh_id"));
	assert.equal(data.account.email, owner.email);
	assert(!JSON.stringify(data).includes("password"));
	const stored = await run("post", "/v1/account/exports", 201, {
		token,
		key: "routes-export",
	});
	const file = await run("get", "/v1/account/exports/{id}", 200, {
		token,
		id: stored.id,
	});
	assert.deepEqual(file, data);
	await run("get", "/v1/account/exports/{id}", 404, {
		token: other,
		id: stored.id,
	});
	await run("delete", "/v1/account", 204, { token });
	await run("get", "/v1/auth/me", 401, { token });
	await pool.query(
		"UPDATE accounts SET deletion_requested_at=now()-interval '29 days 23 hours' WHERE id=$1",
		[ownerId],
	);
	const blocked = await run("post", "/v1/auth/login", 403, { body: owner });
	assert.match(blocked.message, /Restore before/);
	assert.equal(await purgeAccount(pool), false);
	const pending = await run("post", "/v1/account/export", 200, { body: owner });
	assert.equal(pending.account.pending_deletion, true);
	assert.equal(pending.sessions.length, 0);
	assert.deepEqual(pending.events, data.events);
	assert.deepEqual(pending.render_references, data.render_references);
	await run("post", "/v1/account/restore", 204, { body: owner });
	const restoredState = await pool.query(
		"SELECT pending_deletion,deletion_requested_at FROM accounts WHERE id=$1",
		[ownerId],
	);
	assert.deepEqual(restoredState.rows, [
		{ pending_deletion: false, deletion_requested_at: null },
	]);
	assert.equal(await purgeAccount(pool), false);
	const restored = await run("post", "/v1/auth/login", 200, { body: owner });
	const retained = await run("get", "/v1/account/export", 200, {
		token: restored.access_token,
	});
	assert.equal(retained.jobs.length, 3);
	assert.deepEqual(retained.events, data.events);
	assert.deepEqual(retained.render_references, data.render_references);
	await run("get", "/v1/auth/me", 401, { token });
	assert.equal(retained.conversations[0].id, conversation);
	await run("delete", "/v1/account", 204, { token: restored.access_token });
	await pool.query(
		"UPDATE accounts SET deletion_requested_at=now()-interval '30 days' WHERE id=$1",
		[ownerId],
	);
	await run("post", "/v1/account/restore", 409, { body: owner });
	await run("post", "/v1/account/export", 200, { body: owner });
	assert.equal(await purgeAccount(pool), true);
	await run("post", "/v1/account/export", 401, { body: owner });
	await run("post", "/v1/auth/login", 401, { body: owner });
	assert.equal(await purgeAccount(pool), false);
	for (const table of [
		"sessions",
		"tutor_usage",
		"tutor_turns",
		"tutor_conversations",
		"jobs",
		"account_exports",
	]) {
		assert.equal(
			(await pool.query(`SELECT FROM ${table} WHERE account_id=$1`, [ownerId]))
				.rowCount,
			0,
			table,
		);
	}
	const audit = await pool.query(
		"SELECT rows_removed,objects_removed FROM deletion_audit",
	);
	// 13 domain rows, the stored export and 5 undelivered outbox rows:
	// registered, the verification email, two deletion requests and one
	// restore. The purge then queues account.deleted.
	assert.deepEqual(audit.rows, [{ rows_removed: "19", objects_removed: "0" }]);
	assert.deepEqual(
		(
			await pool.query(
				"SELECT event FROM notification_outbox WHERE account_id=$1",
				[ownerId],
			)
		).rows,
		[{ event: "account.deleted" }],
	);
	assert.equal(
		(await pool.query("SELECT FROM accounts WHERE id=$1", [ownerId])).rowCount,
		0,
	);
	assert.equal(
		(
			await pool.query("SELECT FROM tutor_events WHERE conversation_id=$1", [
				conversation,
			])
		).rowCount,
		0,
	);
	assert.equal(
		(
			await pool.query("SELECT FROM job_queue WHERE job_id=ANY($1)", [
				data.jobs.map((job: { id: string }) => job.id),
			])
		).rowCount,
		0,
	);
	assert.equal(
		(await run("get", "/v1/account/export", 200, { token: other })).jobs.length,
		3,
	);
	await run("post", "/v1/auth/logout", 204, { token: other });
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
