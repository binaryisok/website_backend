import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";

const path = new URL("../docs/IMPROVEMENTS.md", import.meta.url);
const doc = readFileSync(path, "utf8");

const areas = [
	"Payments",
	"Notifications",
	"Content pipeline",
	"Analytics",
	"Parental and school accounts",
	"Offline packs",
	"Admin tooling",
	"Observability",
	"Backups and restore drills",
];

function rankedRows() {
	return doc
		.split("\n")
		.filter((line) => /^\| \d+ \|/.test(line))
		.map((line) => {
			const [rank, id, , , impact, effort, priority] = line
				.split("|")
				.slice(1, -1)
				.map((cell) => cell.trim());
			return { rank: Number(rank), id, impact, effort, priority };
		});
}

test("the improvements backlog covers every audited area", () => {
	for (const area of areas) {
		assert.match(doc, new RegExp(`^## ${area}$`, "m"), area);
	}
});

test("every ranked item has a matching section with impact, effort and why", () => {
	const rows = rankedRows();
	assert.ok(rows.length >= areas.length);
	assert.deepEqual(
		rows.map((row) => row.rank),
		rows.map((_, i) => i + 1),
	);
	assert.equal(new Set(rows.map((row) => row.id)).size, rows.length);
	for (const row of rows) {
		const start = doc.indexOf(`### ${row.id}: `);
		assert.ok(start >= 0, `${row.id} has no section`);
		const next = doc.slice(start + 4).search(/^#{2,3} /m);
		const body = doc.slice(start, next < 0 ? undefined : start + 4 + next);
		assert.match(body, /- \*\*Why\.\*\* \S/, `${row.id} lacks a reason`);
		if (row.priority === "Won't do") {
			assert.match(body, /\*\*Won't do\*\*/, row.id);
			continue;
		}
		assert.match(row.impact, /^[HML]$/, row.id);
		assert.match(row.effort, /^[SML]$/, row.id);
		const rating = `**Impact ${row.impact}, effort ${row.effort}, ${row.priority}`;
		assert.ok(body.includes(rating), `${row.id} rating differs from the table`);
	}
});

test("external requirements cite https sources and map to backlog items", () => {
	const start = doc.search(/^## External requirements for production$/m);
	assert.ok(start >= 0, "external requirements section is missing");
	const rest = doc.slice(start + 3);
	const end = rest.search(/^## /m);
	const section = end < 0 ? rest : rest.slice(0, end);
	assert.match(section, /Checked on \d{1,2} \w+ \d{4}/);
	const ids = new Set(rankedRows().map((row) => row.id));
	const subsections = [
		"Payment gateways in India",
		"Notification providers",
		"Content pipeline sources",
	];
	for (const [i, name] of subsections.entries()) {
		const from = section.indexOf(`### ${name}\n`);
		assert.ok(from >= 0, `${name} subsection is missing`);
		const next = subsections[i + 1];
		const body = section.slice(
			from,
			next ? section.indexOf(`### ${next}\n`) : undefined,
		);
		const links = [...body.matchAll(/\]\(([^)]+)\)/g)].map((m) => m[1]);
		assert.ok(links.length >= 3, `${name} has too few sources`);
		for (const link of links) {
			assert.match(link, /^https:\/\/[^\s/]+\.[^\s/]+\//, `${name}: ${link}`);
		}
		const findings = body.split("\n- **").slice(1);
		assert.ok(findings.length >= 3, `${name} has too few findings`);
		for (const finding of findings) {
			assert.match(finding, /\]\(https:\/\//, `${name}: unsourced finding`);
		}
		const cited = [...body.matchAll(/\b[A-Z]{3}-\d+\b/g)].map((m) => m[0]);
		assert.ok(cited.length > 0, `${name} names no backlog item`);
		for (const id of cited) {
			assert.ok(ids.has(id), `${name} names unknown item ${id}`);
		}
	}
});

test("relative links in the backlog resolve", () => {
	for (const [, target] of doc.matchAll(/\]\(([^)#:]+)(#[^)]*)?\)/g)) {
		assert.ok(existsSync(new URL(target, path)), target);
	}
});
