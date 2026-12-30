// Checks docs/observability.md against the files it summarizes: every alert
// rule with its severity and `for`, every backend metric family, the
// dashboard uids and panel titles it names, and every link it makes.
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { parse } from "yaml";

const docPath = "docs/observability.md";
const doc = readFileSync(docPath, "utf8");

type Rule = { alert: string; for: string; labels: { severity: string } };
const rulesDir = "deploy/observability/rules/";
const rules: Rule[] = readdirSync(rulesDir).flatMap((file) =>
	parse(readFileSync(rulesDir + file, "utf8")).groups.flatMap(
		(group: { rules: Rule[] }) => group.rules,
	),
);

type Dashboard = { uid: string; title: string; panels: { title: string }[] };
const dashboard = (name: string): Dashboard =>
	JSON.parse(
		readFileSync(`deploy/observability/dashboards/${name}.json`, "utf8"),
	);
const platform = dashboard("platform");
const alerts = dashboard("alerts");

// GitHub heading anchors: lowercase, punctuation dropped, spaces to hyphens.
const anchor = (heading: string) =>
	heading
		.toLowerCase()
		.replace(/[^\p{L}\p{N} -]/gu, "")
		.replace(/ /g, "-");
const anchors = (path: string) =>
	new Set(
		Array.from(readFileSync(path, "utf8").matchAll(/^#{1,6} (.+)$/gm), (m) =>
			anchor(m[1].trim()),
		),
	);

const alertRows = new Map(
	Array.from(doc.matchAll(/^\| `([A-Za-z]+)` \| (.+)$/gm), (m) => [
		m[1],
		m[2].split(" | ").map((cell) => cell.trim()),
	]),
);

test("every alert rule has a row with its severity and duration", () => {
	assert(rules.length >= 8, `found ${rules.length} rules`);
	for (const rule of rules) {
		const row = alertRows.get(rule.alert);
		assert(row, `${rule.alert} has a row`);
		assert.equal(row[0], rule.labels.severity, `${rule.alert} severity`);
		assert.equal(row[1], rule.for, `${rule.alert} for`);
	}
	const names = new Set(rules.map((rule) => rule.alert));
	for (const [name, row] of alertRows)
		if (/^(page|ticket)$/.test(row[0]))
			assert(names.has(name), `${name} is a rule`);
});

test("every alert row names its alerts dashboard panel and a runbook", () => {
	const titles = new Set(alerts.panels.map((panel) => panel.title));
	for (const rule of rules) {
		const row = alertRows.get(rule.alert) ?? [];
		const panel = row[3];
		if (panel !== "none") {
			assert(titles.has(panel), `${rule.alert} panel "${panel}" exists`);
			assert(panel.startsWith(`${rule.alert}:`), `${rule.alert} panel`);
		}
		assert.match(row[4] ?? "", /\]\([^)]+#[^)]+\)/, `${rule.alert} runbook`);
	}
	for (const panel of alerts.panels)
		if (/^[A-Za-z]+: /.test(panel.title))
			assert(doc.includes(panel.title), `"${panel.title}" is named`);
});

test("alerts link to the RUNBOOK incident that RUNBOOK maps them to", () => {
	const runbook = readFileSync("docs/RUNBOOK.md", "utf8");
	const sections = runbook.split(/\n(?=### )/);
	const table = Array.from(
		runbook.matchAll(/^\| (.+) \| \[[^\]]+\]\(#([^)]+)\) \|$/gm),
	);
	assert(table.length >= 5, "RUNBOOK has its incident table");
	for (const rule of rules) {
		const link = alertRows
			.get(rule.alert)?.[4]
			.match(/\]\(RUNBOOK\.md#(.+)\)/)?.[1];
		if (!link) continue;
		const section = sections.find(
			(s) => s.startsWith("### ") && anchor(s.split("\n")[0].slice(4)) === link,
		);
		assert(section, `#${link} is an incident`);
		const mapped = table.filter(([, symptom]) => symptom.includes(rule.alert));
		if (mapped.length > 0)
			assert(
				mapped.some(([, , target]) => target === link),
				`RUNBOOK maps ${rule.alert} to #${link}`,
			);
		else assert(section.includes(rule.alert), `#${link} names ${rule.alert}`);
	}
});

test("every backend metric family is described", () => {
	const source = readFileSync("src/metrics.ts", "utf8");
	const names = Array.from(
		source.matchAll(/"([a-z_]+(?:_total|_seconds|_depth))"/g),
		(m) => m[1],
	);
	assert(names.length >= 9, `found ${names.length} metrics`);
	for (const name of names)
		assert.match(doc, new RegExp(`\\| \`${name}\` \\|`), `${name} has a row`);
});

test("the dashboards are named by uid and their quoted panels exist", () => {
	for (const board of [platform, alerts]) {
		assert(doc.includes(`(\`${board.uid}\`)`), `${board.uid} is named`);
		assert(doc.includes(`### ${board.title}`), `${board.title} heading`);
	}
	const all = new Set(
		[...platform.panels, ...alerts.panels].map((panel) => panel.title),
	);
	const section = doc.slice(doc.indexOf("\n## Dashboards\n"));
	const quoted = Array.from(section.matchAll(/"([A-Z][^"]+)"/g), (m) =>
		m[1].replace(/\s+/g, " "),
	);
	assert(quoted.length >= 10, `found ${quoted.length} quoted panels`);
	for (const title of quoted) assert(all.has(title), `panel "${title}"`);
});

test("every relative link resolves to a file and heading", () => {
	const links = Array.from(
		doc.matchAll(/\]\((?!https?:)([^)#]*)(?:#([^)]+))?\)/g),
	);
	assert(links.length >= 10, `found ${links.length} links`);
	for (const [, file, hash] of links) {
		const path = file ? join(dirname(docPath), file) : docPath;
		assert(existsSync(path), `${path} exists`);
		if (hash) assert(anchors(path).has(hash), `${path}#${hash}`);
	}
});
