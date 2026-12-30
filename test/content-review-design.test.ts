import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { auditEvents } from "../src/audit.js";
import { errorCatalogue } from "../src/errors.js";

const path = new URL("../docs/design/content-review.md", import.meta.url);
const doc = readFileSync(path, "utf8");
const read = (file: string) =>
	readFileSync(new URL(file, import.meta.url), "utf8");

const slug = (heading: string) =>
	heading
		.trim()
		.toLowerCase()
		.replace(/[^\p{L}\p{N} -]/gu, "")
		.replace(/ /g, "-");

const anchors = (text: string) =>
	new Set([...text.matchAll(/^#{1,6} (.+)$/gm)].map((m) => slug(m[1])));

function block(level: string, name: string, text = doc) {
	const start = text.search(new RegExp(`^${level} ${name}$`, "m"));
	assert.ok(start >= 0, `${name} section is missing`);
	const rest = text.slice(start + level.length + 1);
	const end = rest.search(new RegExp(`^#{1,${level.length}} `, "m"));
	return end < 0 ? rest : rest.slice(0, end);
}

// Table rows whose first cell starts with a code span or a number.
function rows(text: string, first = /^\| `/) {
	return text
		.split("\n")
		.filter((line) => first.test(line))
		.map((line) =>
			line
				.split("|")
				.slice(1, -1)
				.map((cell) => cell.trim()),
		);
}

const codes = (cell: string) =>
	[...cell.matchAll(/`([a-z_.]+)`/g)].map((m) => m[1]);

type Machine = {
	states: string[];
	next: Map<string, string[]>;
	transitions: string[][];
};

function machine(states: string, transitions: string, nextColumn: number) {
	const table = rows(block("###", states));
	const next = new Map<string, string[]>();
	for (const row of table) next.set(codes(row[0])[0], codes(row[nextColumn]));
	return {
		states: [...next.keys()],
		next,
		transitions: rows(block("###", transitions)),
	} satisfies Machine;
}

// Every edge in the state table is used by a transition and no transition
// uses an edge the table lacks. Terminal states end, and all are reachable.
function checkMachine(m: Machine, initial: string[], terminal: string[]) {
	for (const [state, targets] of m.next)
		for (const target of targets)
			assert.ok(m.states.includes(target), `${state} -> ${target}`);
	for (const state of terminal) assert.deepEqual(m.next.get(state), [], state);
	const allowed = new Set(
		[...m.next].flatMap(([from, targets]) =>
			targets.map((t) => `${from}>${t}`),
		),
	);
	const seen = new Set<string>();
	const created = new Set<string>();
	for (const [action, from, to] of m.transitions) {
		const target = codes(to)[0];
		assert.ok(m.states.includes(target), `${action} ends in ${target}`);
		if (/\bnone\b/.test(from)) created.add(target);
		for (const source of codes(from)) {
			const edge = `${source}>${target}`;
			assert.ok(allowed.has(edge), `${action} uses ${edge}`);
			seen.add(edge);
		}
	}
	assert.deepEqual([...seen].sort(), [...allowed].sort());
	assert.deepEqual([...created].sort(), [...initial].sort());
	const reached = new Set(initial);
	for (let grew = true; grew; ) {
		grew = false;
		for (const state of [...reached])
			for (const target of m.next.get(state) ?? [])
				if (!reached.has(target)) {
					reached.add(target);
					grew = true;
				}
	}
	assert.deepEqual([...reached].sort(), [...m.states].sort());
}

const actions = (m: Machine) =>
	[...new Set(m.transitions.map(([action]) => codes(action)[0]))].sort();

const reports = machine("Report states", "Report transitions", 4);
const grading = machine(
	"Grading review states",
	"Grading review transitions",
	4,
);

test("the content review design covers every required topic", () => {
	for (const name of [
		"Summary",
		"Scope",
		"What exists today",
		"Changes to the parent design",
		"Review queue",
		"Roles and separation of duties",
		"Content reports",
		"Grading reviews",
		"Audit requirements",
		"Data model",
		"API",
		"Security",
		"Retention, export and deletion",
		"Observability",
		"Delivery plan",
		"Owner decisions",
		"Sources",
	])
		block("##", name);
	assert.ok(doc.split("\n").length < 600, "split the design before it grows");
});

test("report states are closed, match the parent design and end", () => {
	assert.deepEqual(reports.states, [
		"open",
		"triaged",
		"resolved",
		"dismissed",
	]);
	const parent = rows(
		block(
			"##",
			"Reports and corrections",
			read("../docs/design/content-pipeline.md"),
		),
	).map(([state]) => codes(state)[0]);
	assert.deepEqual(reports.states, parent);
	checkMachine(reports, ["open"], ["resolved", "dismissed"]);
	for (const [action, , , who, guard] of reports.transitions) {
		if (action === "`dismiss`") {
			assert.equal(who, "Staff");
			assert.match(guard, /not the reporter/);
		}
		if (["`reopen`", "`resolve`"].includes(action))
			assert.match(who, /^System/, action);
	}
});

test("grading review states are closed and scripts are read only with consent", () => {
	assert.deepEqual(grading.states, [
		"flagged",
		"requested",
		"in_review",
		"overridden",
		"confirmed",
		"cancelled",
	]);
	checkMachine(
		grading,
		["flagged", "requested"],
		["overridden", "confirmed", "cancelled"],
	);
	const readable = rows(block("###", "Grading review states"))
		.filter(([, , , script]) => script.startsWith("Yes"))
		.map(([state]) => codes(state)[0]);
	assert.deepEqual(readable, ["requested", "in_review"]);
	const queued = rows(block("##", "Review queue")).find(
		([kind]) => kind === "`grading_review`",
	);
	assert.ok(queued);
	assert.deepEqual(codes(queued[1]), readable);
	for (const [action, , , who, guard] of grading.transitions) {
		const name = codes(action)[0];
		if (name === "flag") assert.match(who, /^System/);
		if (["request", "cancel"].includes(name))
			assert.equal(who, "The evaluation owner");
		if (name === "request") assert.match(guard, /`consent` is true/);
		if (name === "claim") assert.match(guard, /not the evaluation owner/);
		if (["override", "confirm"].includes(name)) {
			assert.equal(who, "The claimant");
			assert.match(guard, /note is required/);
		}
	}
});

test("queue states exist in the state machines they come from", () => {
	const revisionStates = rows(
		block(
			"##",
			"Review states",
			read("../docs/design/content-pipeline.md"),
		).split("### ")[0],
	).map(([state]) => codes(state)[0]);
	const sources: Record<string, string[]> = {
		"`content_revision`": revisionStates,
		"`content_report`": reports.states,
		"`grading_review`": grading.states,
	};
	const queue = rows(block("##", "Review queue"));
	assert.deepEqual(
		queue.map(([kind]) => kind),
		Object.keys(sources),
	);
	// A flagged review stays out of the queue until the student asks.
	const outside: Record<string, string[]> = { "`grading_review`": ["flagged"] };
	for (const [kind, enters, leaves] of queue) {
		const all = sources[kind];
		for (const state of [...codes(enters), ...codes(leaves)])
			assert.ok(all.includes(state), `${kind} ${state}`);
		if (!/Any other state/.test(leaves))
			assert.deepEqual(
				[...codes(enters), ...codes(leaves), ...(outside[kind] ?? [])].sort(),
				[...all].sort(),
				kind,
			);
	}
	assert.match(block("##", "Review queue"), /`flagged` grading review is not/);
});

test("every action has exactly one audit event and audit rows hold no content", () => {
	const table = rows(block("###", "Audit events"));
	const events = table.map(([event]) => codes(event)[0]);
	assert.equal(new Set(events).size, events.length);
	const existing = new Set<string>(auditEvents);
	for (const event of events) {
		assert.match(event, /^[a-z]+\.[a-z_]+$/);
		if (event === "admin.read") assert.ok(existing.has(event));
		else assert.ok(!existing.has(event), `${event} already exists`);
	}
	const byEvent = new Map(
		table.map(([e, a]) => [codes(e)[0], codes(a).sort()]),
	);
	assert.deepEqual(byEvent.get("content.report_transition"), actions(reports));
	assert.deepEqual(byEvent.get("grading.review_transition"), actions(grading));
	// Revision actions are the ones the CON-1 schema allows in review_events.
	const sql = read("../migrations/020_question_bank.sql");
	const check = sql.match(/action text NOT NULL CHECK \(action IN \(([^)]+)\)/);
	assert.ok(check);
	assert.deepEqual(
		byEvent.get("content.revision_transition"),
		[...check[1].matchAll(/'([a-z_]+)'/g)].map((m) => m[1]).sort(),
	);
	const forbidden =
		/^(note|.*_note|script|feedback|marks|total|.*_total|email|token|label)$/;
	for (const [event, , , , details] of table)
		for (const field of codes(details))
			assert.doesNotMatch(field, forbidden, `${event} logs ${field}`);
	const rules = block("###", "Rules");
	assert.match(rules, /Same transaction/);
	assert.match(rules, /rolls the change\s+back/);
	assert.match(rules, /Refusals/);
});

test("the worked example re-totals from per-question marks", () => {
	const example = block("###", "Override and re-total");
	const table = rows(example, /^\| \d+ \|/).map((row) =>
		row.map((cell) => (cell === "" ? null : Number(cell))),
	);
	assert.ok(table.length >= 4);
	let model = 0;
	let total = 0;
	let max = 0;
	let changed = 0;
	for (const [, high, low, modelMarks, override, marks] of table) {
		assert.ok(high !== null && low !== null && modelMarks !== null);
		assert.equal(marks, override ?? modelMarks);
		for (const value of [modelMarks, marks ?? Number.NaN]) {
			assert.ok(value >= low && value <= high, `${value} out of bounds`);
			assert.equal(value * 4, Math.round(value * 4), "quarter steps");
		}
		if (override !== null && override !== modelMarks) changed++;
		model += modelMarks;
		total += marks ?? 0;
		max += high;
	}
	assert.ok(changed > 0);
	const stated = example.match(
		/Model total ([\d.]+), total after override ([\d.]+), out of (\d+)/,
	);
	assert.ok(stated, "the example states its totals");
	assert.deepEqual(stated.slice(1).map(Number), [model, total, max]);
	assert.match(
		block("##", "Delivery plan"),
		new RegExp(`re-totals to ${total}\\b`),
	);
});

test("every error named after a status is in the closed enum", () => {
	const catalogue: Record<string, { statuses: readonly number[] }> =
		errorCatalogue;
	const named = [...doc.matchAll(/\b([45]\d\d)\s+`([A-Z_]+)`/g)];
	assert.ok(named.some((m) => m[2] === "CONFLICT"));
	for (const [, status, c] of named)
		assert.ok(
			catalogue[c]?.statuses.includes(Number(status)),
			`${status} ${c} is not in the error catalogue`,
		);
});

test("every external link is https and listed under sources", () => {
	const sources = block("##", "Sources");
	assert.match(sources, /Checked on \d{1,2} \w+ \d{4}/);
	const listed = new Set(
		[...sources.matchAll(/\]\((https:[^)]+)\)/g)].map((m) => m[1]),
	);
	assert.ok(listed.size >= 1);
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
		if (hash)
			assert.ok(anchors(readFileSync(file, "utf8")).has(hash), `#${hash}`);
	}
});

test("backlog items named in the design exist", () => {
	const backlog = read("../docs/IMPROVEMENTS.md");
	const cited = new Set(doc.match(/\b(?!UTF-|SHA-)[A-Z]{3}-\d+\b/g));
	for (const id of ["CON-1", "CON-3", "ADM-1"])
		assert.ok(cited.has(id), `${id} is not cited`);
	for (const id of cited)
		assert.ok(backlog.includes(`### ${id}: `), `${id} is not in the backlog`);
});
