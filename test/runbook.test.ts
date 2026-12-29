// Checks docs/RUNBOOK.md against the code it describes: the five incidents
// each give commands and expected output, every paging or ticket alert leads
// to an incident, the quoted log lines and errors exist in src/, and the SQL
// the runbook tells an operator to run is valid against the migrated schema.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { Pool } from "pg";
import { parse } from "yaml";
import { migrate } from "../src/db.js";

const runbook = readFileSync("docs/RUNBOOK.md", "utf8");
const incidents = runbook.slice(
	runbook.indexOf("\n## Incidents\n"),
	runbook.indexOf("\n## Canonical local stack\n"),
);
const sections = incidents.split(/\n(?=### )/).slice(1);

function sources(dir = "src"): string {
	return readdirSync(dir, { withFileTypes: true })
		.map((entry) => {
			const path = join(dir, entry.name);
			if (entry.isDirectory()) return sources(path);
			return path.endsWith(".ts") ? readFileSync(path, "utf8") : "";
		})
		.join("\n");
}
const src = sources();

// GitHub heading anchors: lowercase, punctuation dropped, spaces to hyphens.
const anchor = (heading: string) =>
	heading
		.toLowerCase()
		.replace(/[^\p{L}\p{N} -]/gu, "")
		.replace(/ /g, "-");

test("the runbook has one case-insensitive name in docs/", () => {
	const names = readdirSync("docs").filter(
		(name) => name.toLowerCase() === "runbook.md",
	);
	assert.deepEqual(names, ["RUNBOOK.md"]);
});

test("five incidents, each with commands and expected output", () => {
	assert(incidents.length > 0, "Incidents section is present");
	assert.deepEqual(
		sections.map((s) => s.split("\n")[0].match(/^### (\d)\. /)?.[1]),
		["1", "2", "3", "4", "5"],
	);
	for (const section of sections) {
		const title = section.split("\n")[0];
		assert.match(section, /```sh\n/, `${title} has commands`);
		assert.match(section, /```text\n/, `${title} has expected output`);
	}
});

test("every in-page link points at a heading", () => {
	const headings = new Set(
		Array.from(runbook.matchAll(/^#{1,6} (.+)$/gm), (m) => anchor(m[1])),
	);
	const links = Array.from(runbook.matchAll(/\]\(#([^)]+)\)/g), (m) => m[1]);
	assert(links.length >= 5, "the incident table links each incident");
	for (const link of links) assert(headings.has(link), `#${link}`);
});

test("every backend and tutor alert leads to an incident", () => {
	const dir = "deploy/observability/rules/";
	const alerts = readdirSync(dir).flatMap((file) =>
		parse(readFileSync(dir + file, "utf8")).groups.flatMap(
			(group: { rules: { alert: string }[] }) =>
				group.rules.map((rule) => rule.alert),
		),
	);
	// The collector only carries traces and pushed metrics; users see nothing.
	const outOfScope = new Set(["OtelCollectorDown"]);
	assert(alerts.length >= 7, `found ${alerts.length} alerts`);
	for (const alert of alerts)
		if (!outOfScope.has(alert))
			assert(incidents.includes(alert), `${alert} is in an incident`);
});

test("quoted log lines and errors exist in the code", () => {
	const events = Array.from(
		incidents.matchAll(/\{"(?:request_id":"[^"]*",")?event":"([a-z_.]+)"/g),
		(m) => m[1],
	);
	assert.deepEqual([...new Set(events)].sort(), [
		"erasure.replayed",
		"listening",
		"shutdown.started",
		"tutor.upstream_failed",
		"worker.poll_error",
	]);
	for (const event of events) assert(src.includes(`"${event}"`), event);
	for (const message of [
		"DATABASE_URL and JWT_SECRET required",
		"Service URL and HMAC secret required",
		"PDF_AUTH_KEY required",
		"ERASURE_PEPPER must be at least 32 characters",
		"Database not ready",
		"Internal server error",
		"Invalid credentials or session",
		"Idle database connection lost",
		"upstream_unavailable",
	]) {
		assert(incidents.includes(message), `runbook quotes ${message}`);
		assert(src.includes(message), `src contains ${message}`);
	}
	// Worker log statuses the incident table explains.
	for (const status of ["failed", "lease_lost", "checkpointed"])
		assert(src.includes(`"${status}"`), status);
});

test("the runbook's SQL runs against the migrated schema", async (t) => {
	const queries = Array.from(
		runbook.matchAll(/psql -U postgres (?:-Atc|-c) (?:"([^"]+)"|'([^']+)')/g),
		(m) => m[1] ?? m[2],
	).filter((sql) => !sql.includes("<pid>"));
	assert(queries.length >= 6, `found ${queries.length} queries`);
	const pool = new Pool({ connectionString: process.env.DATABASE_URL });
	t.after(() => pool.end());
	await migrate(pool);
	for (const sql of queries) {
		assert.match(sql, /^SELECT /, "runbook queries only read");
		const db = await pool.connect();
		try {
			await db.query("BEGIN READ ONLY");
			await db.query(sql);
		} finally {
			await db.query("ROLLBACK");
			db.release();
		}
	}
});
