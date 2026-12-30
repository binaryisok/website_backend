import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020.js";
import { fullFormats } from "ajv-formats/dist/formats.js";
import { eventNames } from "../src/analytics.js";

const path = new URL("../docs/design/analytics-events.md", import.meta.url);
const doc = readFileSync(path, "utf8");
const spec = JSON.parse(
	readFileSync(new URL("../openapi.json", import.meta.url), "utf8"),
);

const slug = (heading: string) =>
	heading
		.trim()
		.toLowerCase()
		.replace(/[^\p{L}\p{N} -]/gu, "")
		.replace(/ /g, "-");

const anchors = (text: string) =>
	new Set([...text.matchAll(/^#{1,6} (.+)$/gm)].map((m) => slug(m[1])));

function section(name: string) {
	const start = doc.search(new RegExp(`^## ${name}$`, "m"));
	assert.ok(start >= 0, `${name} section is missing`);
	const rest = doc.slice(start + 3);
	const end = rest.search(/^## /m);
	return end < 0 ? rest : rest.slice(0, end);
}

function rows(text: string) {
	return text
		.split("\n")
		.filter((line) => /^\| `/.test(line))
		.map((line) =>
			line
				.split("|")
				.slice(1, -1)
				.map((cell) => cell.trim()),
		);
}

const ticks = (cell: string) =>
	[...cell.matchAll(/`([^`]+)`/g)].map((m) => m[1]);
const unwrap = (cell: string) => cell.replace(/^`|`$/g, "");

type Property =
	| { type: "enum"; values: string[] }
	| { type: "integer"; min: number; max: number }
	| { type: "boolean" };

const properties = new Map<string, Property>(
	rows(section("Properties")).map(([name, type, values]) => {
		const key = unwrap(name);
		if (type === "enum") return [key, { type, values: ticks(values) }];
		if (type === "integer") {
			const range = values.match(/^(\d+) to (\d+)$/);
			assert.ok(range, `${key} needs a range`);
			return [key, { type, min: Number(range[1]), max: Number(range[2]) }];
		}
		assert.equal(type, "boolean", `${key} has an unknown type ${type}`);
		return [key, { type }];
	}),
);

const clientEvents = rows(section("Client events")).map(([name, , props]) => ({
	name: unwrap(name),
	props: props === "None" ? [] : ticks(props),
}));

const propertySchema = (p: Property) =>
	p.type === "enum"
		? { enum: p.values }
		: p.type === "integer"
			? { type: "integer", minimum: p.min, maximum: p.max }
			: { type: "boolean" };

// The request schema the ingest step must publish, built from the doc's tables and stated limits.
const batchSchema: object = {
	type: "object",
	additionalProperties: false,
	required: ["surface", "app_version", "events"],
	properties: {
		surface: { enum: ["web", "android"] },
		app_version: {
			type: "string",
			pattern: "^\\d{1,3}\\.\\d{1,3}\\.\\d{1,3}$",
		},
		events: {
			type: "array",
			minItems: 1,
			maxItems: 50,
			items: {
				oneOf: clientEvents.map((event) => ({
					type: "object",
					additionalProperties: false,
					required: [
						"client_event_id",
						"name",
						"occurred_at",
						"app_session_id",
						"seq",
						"props",
					],
					properties: {
						client_event_id: { type: "string", format: "uuid" },
						name: { const: event.name },
						occurred_at: { type: "string", format: "date-time" },
						app_session_id: { type: "string", format: "uuid" },
						seq: { type: "integer", minimum: 0, maximum: 100000 },
						props: {
							type: "object",
							additionalProperties: false,
							required: event.props,
							properties: Object.fromEntries(
								event.props.map((p) => [
									p,
									propertySchema(properties.get(p) as Property),
								]),
							),
						},
					},
				})),
			},
		},
	},
};

type Event = { client_event_id: string; props: Record<string, unknown> };
const example: { events: Event[] } = JSON.parse(
	(section("Ingest API").match(/```json\n([\s\S]*?)```/) ?? [])[1] ?? "null",
);

test("the analytics design covers every required topic", () => {
	for (const name of [
		"Summary",
		"Scope",
		"Event model",
		"Server events",
		"Client events",
		"Properties",
		"Ingest API",
		"Client behaviour",
		"Data model",
		"Retention, export and deletion",
		"Security",
		"Delivery plan",
		"Owner decisions",
		"Sources",
	]) {
		section(name);
	}
	assert.ok(doc.split("\n").length < 600, "split the design before it grows");
});

test("the server events table matches the code and migration 011", () => {
	const documented = rows(section("Server events")).map(([name]) =>
		unwrap(name),
	);
	assert.deepEqual(documented, [...eventNames]);
	const migration = readFileSync(
		new URL("../migrations/011_analytics.sql", import.meta.url),
		"utf8",
	);
	const check = migration.match(
		/name text NOT NULL CHECK \(name IN \(([^)]*)\)\)/,
	);
	assert.ok(check);
	assert.deepEqual(
		[...check[1].matchAll(/'([^']+)'/g)].map((m) => m[1]),
		documented,
	);
});

test("client events are closed, distinct and use only listed properties", () => {
	const names = clientEvents.map((event) => event.name);
	assert.equal(names.length, 9);
	assert.equal(new Set(names).size, names.length, "names repeat");
	for (const name of names) {
		assert.match(name, /^[a-z]+(\.[a-z_]+)+$/, name);
		assert.ok(!(eventNames as readonly string[]).includes(name), name);
	}
	const used = new Set(clientEvents.flatMap((event) => event.props));
	assert.deepEqual([...used].sort(), [...properties.keys()].sort());
	for (const [name, p] of properties) {
		assert.match(name, /^[a-z_]+$/, name);
		assert.doesNotMatch(
			name,
			/text|query|message|email|url|path|title|answer|device|ip|user_agent|_id$/,
			`${name} could carry content or an identifier`,
		);
		if (p.type === "enum") {
			assert.ok(p.values.length > 0, name);
			assert.equal(new Set(p.values).size, p.values.length, name);
			for (const value of p.values) assert.match(value, /^[a-z_]+$/, value);
		}
		if (p.type === "integer") assert.ok(p.min < p.max, name);
	}
	const screens = properties.get("screen") as { values: string[] };
	const from = properties.get("from_screen") as { values: string[] };
	assert.deepEqual(from.values, ["none", ...screens.values]);
});

test("the example batch is valid and mutations of it are rejected", () => {
	const ajv = new Ajv2020({ strict: false, formats: fullFormats });
	const valid = ajv.compile(batchSchema);
	const [first, second] = example.events;
	assert.ok(valid(example), JSON.stringify(valid.errors));
	const mutations: Record<string, unknown> = {
		"unknown name": { ...first, name: "screen.scrolled" },
		"server name": { ...first, name: "tutor.turn" },
		"extra property": { ...first, props: { ...first.props, query: "torque" } },
		"missing property": { ...second, props: { end_reason: "user_ended" } },
		"value out of range": {
			...second,
			props: { ...second.props, duration_s: 14401 },
		},
		"string for an integer": {
			...second,
			props: { ...second.props, turns: "0" },
		},
		"unknown enum value": {
			...first,
			props: { ...first.props, screen: "question/42" },
		},
		"account in the body": { ...first, account_id: first.client_event_id },
		"bad uuid": { ...first, client_event_id: "1" },
	};
	for (const [label, event] of Object.entries(mutations)) {
		assert.equal(valid({ ...example, events: [event] }), false, label);
	}
	assert.equal(valid({ ...example, events: [] }), false, "empty batch");
	assert.equal(
		valid({ ...example, events: Array(51).fill(first) }),
		false,
		"51 events",
	);
	assert.equal(valid({ ...example, app_version: "1.4" }), false, "version");
	assert.equal(valid({ ...example, surface: "ios" }), false, "surface");
});

test("a worst-case batch fits the body limit and props fit their column", () => {
	assert.match(section("Ingest API"), /body limit 32 KiB/);
	assert.match(section("Data model"), /at most 512 bytes/);
	const widest = (p: Property) =>
		p.type === "enum"
			? p.values.reduce((a, b) => (b.length > a.length ? b : a))
			: p.type === "integer"
				? p.max
				: false;
	const events = clientEvents.map((event) => ({
		client_event_id: "5b0e3f0c-5d0e-4a3b-9a57-8f3f1c9e2a10",
		name: event.name,
		occurred_at: "2026-12-29T10:15:02.120Z",
		app_session_id: "0d6c8a4e-2f4b-4f5e-8f9a-3b1c2d4e5f60",
		seq: 100000,
		props: Object.fromEntries(
			event.props.map((p) => [p, widest(properties.get(p) as Property)]),
		),
	}));
	const ajv = new Ajv2020({ strict: false, formats: fullFormats });
	const valid = ajv.compile(batchSchema);
	assert.ok(valid({ ...example, events }), JSON.stringify(valid.errors));
	for (const event of events) {
		assert.ok(Buffer.byteLength(JSON.stringify(event.props)) <= 512);
	}
	const largest = events.reduce((a, b) =>
		JSON.stringify(b).length > JSON.stringify(a).length ? b : a,
	);
	const batch = JSON.stringify(
		{
			surface: "android",
			app_version: "999.999.999",
			events: Array(50).fill(largest),
		},
		null,
		2,
	);
	assert.ok(Buffer.byteLength(batch) <= 32 * 1024, `${batch.length} bytes`);
});

test("named error codes are in the closed enum", () => {
	const codes = new Set(spec.components.schemas.ApiError.properties.code.enum);
	const ingest = section("Ingest API");
	for (const [, code] of ingest.matchAll(/`\d{3} ([A-Z_]+)`/g)) {
		assert.ok(codes.has(code), code);
	}
	assert.ok(codes.has("CONFLICT"));
	assert.ok(!codes.has("RATE_LIMITED"), "update the 429 decision");
});

test("every table in the data model has a retention rule", () => {
	const retention = section("Retention, export and deletion");
	const removed = rows(retention).map(([data]) => ticks(data)[0]);
	for (const [table] of rows(section("Data model"))) {
		const name = unwrap(table);
		if (name === "accounts") continue;
		assert.ok(removed.includes(name), `${name} has no retention row`);
	}
	for (const [data, kept, by] of rows(retention)) {
		assert.ok(kept && by, data);
	}
	const raw = rows(retention).filter(([data]) =>
		data.startsWith("`analytics_events`"),
	);
	assert.equal(raw.length, 2);
	for (const [, kept] of raw)
		assert.match(kept, /`RETENTION_DAYS` from `created_at`/);
	const worker = readFileSync(
		new URL("../src/workers/retention.ts", import.meta.url),
		"utf8",
	);
	assert.match(worker, /DELETE FROM analytics_events WHERE created_at</);
	assert.match(worker, /'analytics_event' AS kind/);
});

test("every external link is https and listed under sources", () => {
	const sources = section("Sources");
	assert.match(sources, /Checked on \d{1,2} \w+ \d{4}/);
	const listed = new Set(
		[...sources.matchAll(/\]\((https:[^)]+)\)/g)].map((m) => m[1]),
	);
	assert.ok(listed.size >= 8, "too few sources");
	for (const [, link] of doc.matchAll(/\]\(([a-z]+:[^)]*)\)/g)) {
		assert.match(link, /^https:\/\/[^\s/]+\.[^\s/]+\//, link);
		assert.ok(listed.has(link), `${link} is not listed under Sources`);
	}
});

test("relative links and anchors resolve", () => {
	for (const [, target, hash] of doc.matchAll(
		/\]\(([^)#:]*)(?:#([^)]*))?\)/g,
	)) {
		const file = target ? new URL(target, path) : path;
		assert.ok(existsSync(file), target);
		if (hash) {
			assert.ok(anchors(readFileSync(file, "utf8")).has(hash), `#${hash}`);
		}
	}
});

test("backlog items named in the design exist", () => {
	const backlog = readFileSync(
		new URL("../docs/IMPROVEMENTS.md", import.meta.url),
		"utf8",
	);
	const cited = new Set(doc.match(/\b[A-Z]{3}-\d+\b/g));
	assert.ok(cited.has("ANA-1") && cited.has("ANA-2"));
	for (const id of cited) {
		assert.ok(backlog.includes(`### ${id}: `), `${id} is not in the backlog`);
	}
});
