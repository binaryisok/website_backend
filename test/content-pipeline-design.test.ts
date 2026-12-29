import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";

const path = new URL("../docs/design/content-pipeline.md", import.meta.url);
const doc = readFileSync(path, "utf8");

const slug = (heading: string) =>
	heading
		.trim()
		.toLowerCase()
		.replace(/[^\p{L}\p{N} -]/gu, "")
		.replace(/ /g, "-");

const anchors = (text: string) =>
	new Set([...text.matchAll(/^#{1,6} (.+)$/gm)].map((m) => slug(m[1])));

function block(level: string, name: string) {
	const start = doc.search(new RegExp(`^${level} ${name}$`, "m"));
	assert.ok(start >= 0, `${name} section is missing`);
	const rest = doc.slice(start + level.length + 1);
	const end = rest.search(new RegExp(`^#{1,${level.length}} `, "m"));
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

const codes = (cell: string) =>
	[...cell.matchAll(/`([a-z_]+)`/g)].map((m) => m[1]);

const states = [
	"draft",
	"in_review",
	"changes_requested",
	"approved",
	"published",
	"superseded",
	"withdrawn",
	"rejected",
];

test("the content pipeline design covers every required topic", () => {
	for (const name of [
		"Summary",
		"Scope",
		"Content types",
		"Review states",
		"Data model",
		"Import pipeline",
		"PYQ papers and answer keys",
		"Worksheets",
		"Reports and corrections",
		"Search and embeddings",
		"API",
		"Security",
		"Retention, export and deletion",
		"Delivery plan",
		"Owner decisions",
		"Sources",
	]) {
		block("##", name);
	}
	assert.ok(doc.split("\n").length < 600, "split the design before it grows");
});

test("review states are closed, only published is visible and terminals end", () => {
	const table = rows(block("##", "Review states").split("### ")[0]);
	assert.deepEqual(
		table.map(([name]) => codes(name)[0]),
		states,
	);
	const next = new Map<string, string[]>();
	for (const [name, , visible, , following] of table) {
		const state = codes(name)[0];
		assert.equal(visible === "Yes", state === "published", state);
		for (const target of codes(following)) {
			assert.ok(states.includes(target), `${state} -> ${target}`);
		}
		next.set(state, codes(following));
	}
	for (const terminal of ["superseded", "withdrawn", "rejected"]) {
		assert.deepEqual(next.get(terminal), [], terminal);
	}
	const reached = new Set(["draft"]);
	for (let grew = true; grew; ) {
		grew = false;
		for (const state of [...reached]) {
			for (const target of next.get(state) ?? []) {
				if (!reached.has(target)) {
					reached.add(target);
					grew = true;
				}
			}
		}
	}
	assert.deepEqual([...reached].sort(), [...states].sort());
});

test("transitions match the state table and approval needs a second person", () => {
	const table = rows(block("##", "Review states").split("### ")[0]);
	const allowed = new Set(
		table.flatMap(([name, , , , following]) =>
			codes(following).map((to) => `${codes(name)[0]}>${to}`),
		),
	);
	const transitions = rows(block("###", "Transitions"));
	const seen = new Set<string>();
	for (const [action, from, to, , guard] of transitions) {
		for (const source of codes(from)) {
			const edge = `${source}>${codes(to)[0]}`;
			assert.ok(allowed.has(edge), `${action} uses ${edge}`);
			seen.add(edge);
		}
		if (["`approve`", "`reject`"].includes(action)) {
			assert.match(guard, /neither the author nor an editor/, action);
		}
	}
	assert.deepEqual([...seen].sort(), [...allowed].sort());
});

test("every external link is https and listed under sources", () => {
	const sources = block("##", "Sources");
	assert.match(sources, /Checked on \d{1,2} \w+ \d{4}/);
	const listed = new Set(
		[...sources.matchAll(/\]\((https:[^)]+)\)/g)].map((m) => m[1]),
	);
	assert.ok(listed.size >= 12, "too few sources");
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
	const cited = new Set(doc.match(/\b(?!UTF-|SHA-)[A-Z]{3}-\d+\b/g));
	for (const id of ["CON-1", "CON-2", "CON-3", "ADM-1"]) {
		assert.ok(cited.has(id), `${id} is not cited`);
	}
	for (const id of cited) {
		assert.ok(backlog.includes(`### ${id}: `), `${id} is not in the backlog`);
	}
});
