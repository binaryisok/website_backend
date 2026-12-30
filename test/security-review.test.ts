// Keeps docs/security-review.md complete and in step with the code: every
// ASVS 5.0.0 Level 1 and 2 requirement in scope has one row, gap rows link to
// a filed gap, and the facts the review relies on still hold.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { auditEvents } from "../src/audit.js";
import { heartbeatInterval } from "../src/tutor/v2-liveness.js";

const doc = readFileSync("docs/security-review.md", "utf8");
const read = (file: string) => readFileSync(file, "utf8");

const range = (prefix: string, from: number, to: number, level: number) =>
	Array.from(
		{ length: to - from + 1 },
		(_, i) => [`${prefix}.${from + i}`, level] as const,
	);

// ASVS 5.0.0 Level 1 and 2 requirements in V6, V7 and V9, plus the related
// requirements the review covers. The value is the requirement's level.
const scope = new Map<string, number>([
	["6.1.1", 1],
	...range("6.1", 2, 3, 2),
	...range("6.2", 1, 8, 1),
	...range("6.2", 9, 12, 2),
	...range("6.3", 1, 2, 1),
	...range("6.3", 3, 4, 2),
	...range("6.4", 1, 2, 1),
	...range("6.4", 3, 4, 2),
	...range("6.5", 1, 5, 2),
	...range("6.6", 1, 3, 2),
	...range("6.8", 1, 4, 2),
	...range("7.1", 1, 3, 2),
	...range("7.2", 1, 4, 1),
	...range("7.3", 1, 2, 2),
	...range("7.4", 1, 2, 1),
	...range("7.4", 3, 5, 2),
	...range("7.5", 1, 2, 2),
	...range("7.6", 1, 2, 2),
	...range("9.1", 1, 3, 1),
	["9.2.1", 1],
	...range("9.2", 2, 4, 2),
	["4.4.1", 1],
	...range("4.4", 2, 4, 2),
	["11.1.1", 2],
	["11.2.2", 2],
	["11.4.2", 2],
	["13.3.1", 2],
	["16.2.5", 2],
	["16.3.1", 2],
]);
const results = ["Pass", "Partial", "Gap", "N/A", "Not assessed"];
const severities = ["High", "Medium", "Low"];

// GitHub heading anchors keep letters, digits, underscores and hyphens.
const slug = (heading: string) =>
	heading
		.trim()
		.toLowerCase()
		.replace(/[^\p{L}\p{N}_ -]/gu, "")
		.replace(/ /g, "-");

const rows = doc
	.split("\n")
	.filter((line) => /^\| `\d+\.\d+\.\d+` \|/.test(line))
	.map((line) => {
		const [id, level, result, evidence] = line
			.split("|")
			.slice(1, -1)
			.map((cell) => cell.trim());
		return {
			id: id.replaceAll("`", ""),
			level: Number(level),
			result,
			links: [...evidence.matchAll(/\]\(#(sec-\d+[^)]*)\)/g)].map((m) => m[1]),
		};
	});

const gaps = [...doc.matchAll(/^### (SEC-(\d+) .+)$/gm)].map((match) => {
	const start = (match.index ?? 0) + match[0].length;
	const rest = doc.slice(start);
	const end = rest.search(/^#{2,3} /m);
	const body = end < 0 ? rest : rest.slice(0, end);
	return { number: Number(match[2]), anchor: slug(match[1]), body };
});

test("every requirement in scope has exactly one row with its level", () => {
	const ids = rows.map((row) => row.id);
	assert.deepEqual(
		ids.filter((id, i) => ids.indexOf(id) !== i),
		[],
		"duplicate rows",
	);
	assert.deepEqual([...ids].sort(), [...scope.keys()].sort());
	for (const row of rows)
		assert.equal(row.level, scope.get(row.id), `${row.id} level`);
});

test("results come from the closed set and gaps are filed", () => {
	const anchors = new Set(gaps.map((gap) => gap.anchor));
	for (const row of rows) {
		assert.ok(results.includes(row.result), `${row.id}: ${row.result}`);
		if (row.result === "Gap" || row.result === "Partial")
			assert.ok(row.links.length, `${row.id} links no gap`);
		for (const link of row.links)
			assert.ok(anchors.has(link), `${row.id} links missing #${link}`);
	}
});

test("each gap is numbered in order, complete and matches its rows", () => {
	assert.deepEqual(
		gaps.map((gap) => gap.number),
		gaps.map((_, i) => i + 1),
	);
	for (const gap of gaps) {
		const field = (name: string) =>
			gap.body.match(new RegExp(`^- \\*\\*${name}:\\*\\* (.+)$`, "m"))?.[1];
		const severity = field("Severity");
		assert.ok(
			severity && severities.includes(severity),
			`${gap.anchor} severity`,
		);
		assert.ok(field("Finding"), `${gap.anchor} finding`);
		assert.ok(field("Remediation"), `${gap.anchor} remediation`);
		const listed = [...(field("Requirements") ?? "").matchAll(/`([\d.]+)`/g)]
			.map((m) => m[1])
			.sort();
		const failing = rows
			.filter(
				(row) =>
					(row.result === "Gap" || row.result === "Partial") &&
					row.links.includes(gap.anchor),
			)
			.map((row) => row.id)
			.sort();
		assert.ok(listed.length, `${gap.anchor} lists no requirement`);
		assert.deepEqual(listed, failing, `${gap.anchor} requirements`);
	}
});

test("links resolve and sources use https", () => {
	for (const [, target] of doc.matchAll(/\]\(([^)#]+)(?:#[^)]*)?\)/g)) {
		if (/^[a-z]+:/.test(target))
			assert.match(target, /^https:\/\//, `${target} is not https`);
		else
			assert.ok(
				existsSync(new URL(target, new URL("../docs/", import.meta.url))),
				`${target} is missing`,
			);
	}
});

// Facts the review states. When one fails, update the review with the code.
test("the reviewed token, session and password settings still hold", () => {
	const auth = read("src/auth.ts");
	assert.match(auth, /sign\("access"\)\.setExpirationTime\("15m"\)/);
	assert.match(auth, /algorithms: \["HS256"\]/);
	assert.match(auth, /N: 32768, r: 8, p: 3/);
	assert.match(auth, /minLength: 12,\s+maxLength: 128/);
	assert.match(
		read("migrations/001_auth.sql"),
		/expires_at timestamptz NOT NULL DEFAULT now\(\) \+ interval '30 days'/,
	);
	assert.match(read("src/admission.ts"), /buckets\.size >= 10000/);
	assert.equal(heartbeatInterval, 20000);
	for (const fact of [
		"15 minutes",
		"30 days",
		"N=32768, r=8, p=3",
		"12 to 128 characters",
		"10,000 keys",
		"20-second heartbeat",
	])
		assert.ok(doc.includes(fact), `review no longer states ${fact}`);
});

test("the filed gaps are still open", () => {
	// SEC-2: the backend trusts no proxy, so web sign-ins share one address.
	assert.doesNotMatch(read("src/app.ts"), /trustProxy/);
	// SEC-7: no authentication event is audited.
	assert.deepEqual(
		auditEvents.filter((event) =>
			/^(auth|session|password|email)\./.test(event),
		),
		[],
	);
	// SEC-8: the v1 socket upgrade does not read Origin.
	assert.doesNotMatch(read("src/tutor/transport.ts"), /origin/i);
	// SEC-5 and SEC-6: no session list or revoke operation is published.
	const spec = JSON.parse(read("openapi.json")) as {
		paths: Record<string, unknown>;
	};
	assert.deepEqual(
		Object.keys(spec.paths).filter((path) =>
			/^\/v1\/(auth|admin)\/.*session/.test(path),
		),
		[],
	);
	// SEC-9: tokens carry no key ID.
	assert.doesNotMatch(read("src/auth.ts"), /kid/);
});
