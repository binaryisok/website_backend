import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { Ajv2020 } from "ajv/dist/2020.js";
import { fullFormats } from "ajv-formats/dist/formats.js";
import { Pool } from "pg";
import { eventNames } from "../src/analytics.js";
import { buildApp } from "../src/app.js";
import { migrate } from "../src/db.js";
import { claim, finish } from "../src/queue.js";
import { openConversation, reserve } from "../src/tutor/persistence.js";
import { processOne } from "../src/workers/jobs.js";
import { purgeArtifacts } from "../src/workers/retention.js";

const spec = JSON.parse(readFileSync("openapi.json", "utf8"));
const operation = spec.paths["/v1/analytics/events"].get;
const ajv = new Ajv2020({ strict: false, formats: fullFormats });
ajv.addSchema(spec, "v1");
const page = ajv.getSchema(
	"v1#/paths/~1v1~1analytics~1events/get/responses/200/content/application~1json/schema",
);

test("the analytics endpoint is published with a closed event name enum", () => {
	assert.equal(operation.operationId, "listAnalyticsEvents");
	assert.deepEqual(operation.security, [{ bearerAuth: [] }]);
	assert.match(operation.description, /clients cannot write them/);
	const params = Object.fromEntries(
		operation.parameters.map((p: { name: string; in: string }) => [p.name, p]),
	);
	assert.deepEqual(Object.keys(params).sort(), ["cursor", "limit", "name"]);
	for (const p of Object.values(params)) assert.equal(p.in, "query");
	assert.deepEqual(params.name.schema.enum, [...eventNames]);
	const item =
		operation.responses[200].content["application/json"].schema.properties.items
			.items;
	assert.deepEqual(item.properties.name.enum, [...eventNames]);
	assert.deepEqual(item.required.sort(), [
		"created_at",
		"id",
		"name",
		"outcome",
		"subject_id",
	]);
	for (const code of ["400", "401"]) assert.ok(operation.responses[code], code);
	// The table constraint and the published enum list the same names.
	const migration = readFileSync("migrations/011_analytics.sql", "utf8");
	const check = /name IN \(([^)]*)\)/.exec(migration)?.[1];
	assert.deepEqual(
		check?.split(",").map((value) => value.replaceAll("'", "")),
		[...eventNames],
	);
	assert.ok(
		spec.paths["/v1/account/export"].get.responses[200].content[
			"application/json"
		].schema.required.includes("analytics"),
	);
});

test("tutor, voice, worksheet and grading events are recorded once per account", async (t) => {
	const connectionString = process.env.DATABASE_URL;
	assert.ok(connectionString);
	const schema = `analytics_${randomBytes(8).toString("hex")}`;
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
	const owner = await register();
	const other = await register();
	async function list(query = "", who = owner) {
		const response = await app.inject({
			url: `/v1/analytics/events${query}`,
			headers: { authorization: who.authorization },
		});
		if (response.statusCode === 200) {
			assert.ok(page?.(response.json()), ajv.errorsText(page?.errors));
			assert.equal(response.headers["cache-control"], "private, no-store");
		}
		return response;
	}
	async function submit(path: string, payload: object, key = randomUUID()) {
		const response = await app.inject({
			method: "POST",
			url: path,
			headers: { authorization: owner.authorization, "idempotency-key": key },
			payload,
		});
		assert.equal(response.statusCode, 202);
		return response.json().id as string;
	}
	async function names(who = owner) {
		const { rows } = await pool.query(
			"SELECT name,subject_id,outcome FROM analytics_events WHERE account_id=$1 ORDER BY created_at,id",
			[who.id],
		);
		return rows;
	}

	assert.deepEqual((await list()).json(), {
		items: [],
		page: { has_more: false },
	});
	assert.equal(
		(await app.inject({ url: "/v1/analytics/events" })).statusCode,
		401,
	);

	// Worksheet: one request event despite an Idempotency-Key replay, then the outcome.
	const key = randomUUID();
	const sheet = { kind: "worksheet", topic: "Optics", question_count: 2 };
	const worksheet = await submit("/v1/jobs", sheet, key);
	assert.equal(await submit("/v1/jobs", sheet, key), worksheet);
	assert.equal(await processOne(pool, {}), true);

	// Grading: created without a model service, then finished by a worker lease.
	const grading = await submit("/v1/evaluations", { script: "x = 2" });
	const lease = await claim(pool, 60, ["evaluation"]);
	assert.equal(lease?.id, grading);
	assert.ok(lease);
	assert.equal(await finish(pool, lease, "failed"), true);
	assert.equal(await finish(pool, lease, "failed"), false);

	// PDF rendering is not an analytics event.
	await submit("/v1/pdfs", { html: "<p>x</p>" });

	// Text and voice turns are recorded on admission. A replay records nothing.
	const conversation = randomUUID();
	assert.equal(await openConversation(pool, conversation, owner.id, 0), 0);
	const text = { type: "text" as const, client_message_id: "t1", text: "Hi" };
	const voice = {
		type: "voice" as const,
		client_message_id: "v1",
		audio: "AQIDBA==",
	};
	assert.equal(
		await reserve(pool, conversation, owner.id, text, 20, undefined),
		"OK",
	);
	assert.equal(
		await reserve(pool, conversation, owner.id, text, 20, undefined),
		"BUSY",
	);
	await pool.query(
		"UPDATE tutor_turns SET event_id=1,response='{}' WHERE conversation_id=$1",
		[conversation],
	);
	assert.equal(
		await reserve(pool, conversation, owner.id, voice, 20, undefined),
		"OK",
	);
	await pool.query(
		"UPDATE tutor_turns SET event_id=2,response='{}' WHERE client_message_id='v1'",
	);
	// A turn refused by the daily quota records nothing.
	const quota = randomUUID();
	await openConversation(pool, quota, owner.id, 0);
	assert.equal(
		await reserve(pool, quota, owner.id, text, 2, undefined),
		"QUOTA",
	);

	assert.deepEqual(await names(), [
		{ name: "worksheet.requested", subject_id: worksheet, outcome: null },
		{ name: "worksheet.finished", subject_id: worksheet, outcome: "succeeded" },
		{ name: "grading.requested", subject_id: grading, outcome: null },
		{ name: "grading.finished", subject_id: grading, outcome: "failed" },
		{ name: "tutor.turn", subject_id: conversation, outcome: null },
		{ name: "voice.turn", subject_id: conversation, outcome: null },
	]);
	assert.deepEqual(await names(other), []);
	assert.deepEqual((await list("", other)).json().items, []);

	// Newest first, filtered by name, and paged by an opaque keyset cursor.
	const all = (await list()).json();
	assert.equal(all.items.length, 6);
	assert.deepEqual(
		all.items.map((item: { name: string }) => item.name),
		[
			"voice.turn",
			"tutor.turn",
			"grading.finished",
			"grading.requested",
			"worksheet.finished",
			"worksheet.requested",
		],
	);
	const walked = [];
	let cursor: string | undefined;
	do {
		const body = (
			await list(`?limit=4${cursor ? `&cursor=${cursor}` : ""}`)
		).json();
		walked.push(...body.items);
		cursor = body.page.next_cursor;
		assert.equal(body.page.has_more, cursor !== undefined);
	} while (cursor);
	assert.deepEqual(walked, all.items);
	const filtered = (await list("?name=grading.finished")).json();
	assert.deepEqual(filtered.items, [all.items[2]]);
	assert.equal(filtered.items[0].outcome, "failed");
	for (const bad of ["?name=pdf.requested", "?cursor=nope", "?limit=0"]) {
		const response = await list(bad);
		assert.equal(response.statusCode, 400, bad);
		assert.equal(response.json().code, "BAD_REQUEST");
	}

	// The account export carries the same events.
	const exported = await app.inject({
		url: "/v1/account/export",
		headers: { authorization: owner.authorization },
	});
	assert.deepEqual(
		exported.json().analytics.map((row: { id: string }) => row.id),
		all.items.map((row: { id: string }) => row.id).reverse(),
	);

	// Events expire with the retention period and cascade with the account.
	await pool.query(
		"UPDATE analytics_events SET created_at=now()-interval '91 days' WHERE name='worksheet.requested'",
	);
	assert.deepEqual(await purgeArtifacts(pool, 90), { analytics_event: 1 });
	assert.equal((await names()).length, 5);
	await pool.query("DELETE FROM accounts WHERE id=$1", [owner.id]);
	assert.equal((await pool.query("SELECT FROM analytics_events")).rowCount, 0);
});
