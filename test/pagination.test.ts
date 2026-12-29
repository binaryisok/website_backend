import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { Ajv2020 } from "ajv/dist/2020.js";
import { fullFormats } from "ajv-formats/dist/formats.js";
import { Pool } from "pg";
import { parse } from "yaml";
import { buildApp } from "../src/app.js";
import { migrate } from "../src/db.js";
import { decodeKeyset, encodeKeyset, paginate } from "../src/pagination.js";

const spec = JSON.parse(readFileSync("openapi.json", "utf8"));
const schemas = new Ajv2020({ strict: false, formats: fullFormats });
schemas.addSchema(spec, "v1");
schemas.addSchema(
	parse(readFileSync("contracts/openapi.contract.yaml", "utf8")),
	"draft",
);
function conforms(ref: string, value: unknown) {
	const check = schemas.getSchema(ref);
	assert(check, ref);
	assert(check(value), `${ref} ${schemas.errorsText(check.errors)}`);
}

test("keyset cursors round-trip and reject tampering", () => {
	const id = randomUUID();
	const cursor = encodeKeyset("1767000000123456", id);
	assert.match(cursor, /^[A-Za-z0-9_-]+$/);
	assert.deepEqual(decodeKeyset(cursor), { micros: "1767000000123456", id });
	for (const bad of [
		"",
		"25",
		"not a cursor",
		Buffer.from(`123:${id}`).toString("base64"), // padded, not canonical
		Buffer.from(`012:${id}`).toString("base64url"),
		Buffer.from(`-1:${id}`).toString("base64url"),
		Buffer.from(`12:${id.toUpperCase()}`).toString("base64url"),
		Buffer.from(`12:${id}:x`).toString("base64url"),
		Buffer.from("1234567890123456789:" + id).toString("base64url"),
	])
		assert.throws(() => decodeKeyset(bad), { code: "BAD_REQUEST" }, bad);
	assert.deepEqual(
		paginate([1, 2, 3], 2, String, (n) => `after-${n}`),
		{ items: ["1", "2"], page: { has_more: true, next_cursor: "after-2" } },
	);
	assert.deepEqual(
		paginate([1, 2], 2, String, () => "unused"),
		{ items: ["1", "2"], page: { has_more: false, next_cursor: undefined } },
	);
});

test("published list operations take an opaque cursor and a bounded limit", () => {
	for (const path of [
		"/v1/tutor/sessions",
		"/v1/tutor/sessions/{session_id}/messages",
	]) {
		const params = spec.paths[path].get.parameters;
		const named = (name: string) =>
			params.find((p: { name: string; in: string }) => p.name === name);
		assert.equal(named("cursor").in, "query");
		assert.equal(named("limit").in, "query");
		assert.match(named("limit").description, /1 to 100.*20/);
		const page =
			spec.paths[path].get.responses[200].content["application/json"].schema
				.properties.page;
		assert.deepEqual(page.required, ["has_more"]);
	}
});

test("session and message lists page by cursor and limit", async (t) => {
	const pool = new Pool({ connectionString: process.env.DATABASE_URL });
	const app = buildApp({ pool, secret: randomBytes(32).toString("hex") });
	t.after(async () => {
		await app.close();
		await pool.end();
	});
	await migrate(pool);
	await app.ready();
	async function signIn() {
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
		return { authorization: `Bearer ${login.json().access_token}` };
	}
	const headers = await signIn();
	const get = async (url: string, expected = 200, as = headers) => {
		const res = await app.inject({ url, headers: as });
		assert.equal(res.statusCode, expected, `${url} ${res.body}`);
		return res.json();
	};
	const base = "/v1/tutor/sessions";
	const create = async (mode: string) =>
		(
			await app.inject({
				method: "POST",
				url: base,
				headers,
				payload: { mode },
			})
		).json().id as string;
	const created: string[] = [];
	for (let i = 0; i < 23; i++)
		created.push(await create(i % 3 ? "chat" : "voice"));
	// Equal timestamps exercise the id tiebreak; microsecond values exercise precision.
	await pool.query(
		"UPDATE tutor_conversations SET updated_at='2026-12-01T10:00:00.123456Z' WHERE id=ANY($1)",
		[created.slice(0, 6)],
	);
	const { rows } = await pool.query(
		"SELECT id FROM tutor_conversations WHERE id=ANY($1) ORDER BY updated_at DESC,id DESC",
		[created],
	);
	const newest: string[] = rows.map((row) => row.id);

	const first = await get(base);
	conforms("draft#/components/schemas/TutorSessionPage", first);
	assert.equal(first.items.length, 20, "default limit is 20");
	assert.equal(first.page.has_more, true);
	assert.deepEqual(
		(await get(`${base}?limit=100`)).items.map((s: { id: string }) => s.id),
		newest,
	);

	const seen: string[] = [];
	let cursor: string | undefined;
	let pages = 0;
	do {
		const page = await get(
			`${base}?limit=4${cursor ? `&cursor=${cursor}` : ""}`,
		);
		conforms("draft#/components/schemas/TutorSessionPage", page);
		assert(page.items.length <= 4);
		seen.push(...page.items.map((s: { id: string }) => s.id));
		cursor = page.page.next_cursor;
		assert.equal(page.page.has_more, cursor !== undefined);
		if (pages++ === 1) {
			// A session created mid-walk sorts first and must not shift later pages.
			created.push(await create("chat"));
		}
	} while (cursor);
	assert.equal(pages, 6);
	assert.deepEqual(seen, newest);

	const voice = newest.filter((id) => created.indexOf(id) % 3 === 0);
	const voicePage = await get(`${base}?mode=voice&limit=5`);
	assert.deepEqual(
		voicePage.items.map((s: { id: string }) => s.id),
		voice.slice(0, 5),
	);
	const voiceRest = await get(
		`${base}?mode=voice&limit=5&cursor=${voicePage.page.next_cursor}`,
	);
	assert.deepEqual(
		voiceRest.items.map((s: { id: string }) => s.id),
		voice.slice(5),
	);
	assert.equal(voiceRest.page.has_more, false);
	assert.equal(voiceRest.page.next_cursor, undefined);

	const peer = await signIn();
	const foreign = await get(
		`${base}?cursor=${first.page.next_cursor}`,
		200,
		peer,
	);
	assert.deepEqual(foreign, { items: [], page: { has_more: false } });

	for (const query of [
		"limit=0",
		"limit=101",
		"limit=abc",
		"cursor=",
		"cursor=20",
		`cursor=${"a".repeat(513)}`,
		`cursor=${Buffer.from(`1:${randomUUID()}`).toString("base64")}`,
	]) {
		const error = await get(`${base}?${query}`, 400);
		conforms("v1#/components/schemas/ApiError", error);
		assert.equal(error.code, "BAD_REQUEST", query);
	}

	const session = created[0];
	const owner = (await get("/v1/auth/me")).id;
	for (let event_id = 1; event_id <= 25; event_id++)
		await pool.query(
			"INSERT INTO tutor_turns(conversation_id,account_id,client_message_id,fingerprint,event_id,user_message) VALUES($1,$2,$3,'f',$4,$5)",
			[
				session,
				owner,
				randomUUID(),
				event_id * 2,
				{
					id: randomUUID(),
					session_id: session,
					role: "user",
					event_id: event_id * 2,
					created_at: new Date().toISOString(),
					parts: [{ type: "text", text: `q${event_id}` }],
				},
			],
		);
	const history = `${base}/${session}/messages`;
	const messages = await get(history);
	conforms("draft#/components/schemas/TutorMessagePage", messages);
	assert.equal(messages.items.length, 20);
	assert.equal(messages.page.next_cursor, "40");
	const tail = await get(`${history}?cursor=${messages.page.next_cursor}`);
	assert.deepEqual(
		tail.items.map((m: { event_id: number }) => m.event_id),
		[42, 44, 46, 48, 50],
	);
	assert.deepEqual(tail.page, { has_more: false });
	const backfill = await get(`${history}?after_event_id=45&limit=2`);
	assert.deepEqual(
		backfill.items.map((m: { event_id: number }) => m.event_id),
		[46, 48],
	);
	assert.equal(backfill.page.next_cursor, "48");
	for (const query of ["limit=0", "limit=101", "cursor=abc"])
		assert.equal((await get(`${history}?${query}`, 400)).code, "BAD_REQUEST");
	await get(history, 404, peer);
});
