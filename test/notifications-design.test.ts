import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";

const path = new URL("../docs/design/notifications.md", import.meta.url);
const doc = readFileSync(path, "utf8");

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

test("the notifications design covers every required topic", () => {
	for (const name of [
		"Summary",
		"Scope",
		"Categories and kinds",
		"Consent",
		"Quiet hours and caps",
		"Data model",
		"Delivery pipeline",
		"Email",
		"Push",
		"WhatsApp",
		"API",
		"Security",
		"Retention, export and deletion",
		"Delivery plan",
		"Owner decisions",
		"Sources",
	]) {
		section(name);
	}
	assert.ok(doc.split("\n").length < 600, "split the design before it grows");
});

test("only security ignores quiet hours and every other optional category starts off", () => {
	const categories = rows(section("Categories and kinds"));
	assert.deepEqual(
		categories.map(([name]) => name),
		["`security`", "`account`", "`job_results`", "`reminders`", "`updates`"],
	);
	for (const [name, , basis, channels, initial, quiet] of categories) {
		assert.equal(quiet === "Ignored", name === "`security`", name);
		if (basis === "Consent") {
			assert.equal(initial, "Off", name);
		} else {
			assert.match(basis, /^Legitimate use, s\. 7\(a\)$/, name);
			assert.equal(channels, "Email", name);
		}
	}
});

test("every withdrawal path records its own ledger source", () => {
	const consent = section("Consent");
	const start = consent.indexOf("### Withdrawing consent");
	assert.ok(start >= 0);
	const paths = consent
		.slice(start)
		.split("\n")
		.filter((line) => /^\| [^-|]/.test(line) && !line.startsWith("| Path"));
	const sources = paths.flatMap((line) =>
		[...line.split("|")[2].matchAll(/`([a-z_]+)`/g)].map((m) => m[1]),
	);
	assert.ok(sources.includes("email_one_click"));
	assert.ok(sources.includes("whatsapp_stop"));
	assert.equal(new Set(sources).size, sources.length, "sources repeat");
});

test("every external link is https and listed under sources", () => {
	const sources = section("Sources");
	assert.match(sources, /Checked on \d{1,2} \w+ \d{4}/);
	const listed = new Set(
		[...sources.matchAll(/\]\((https:[^)]+)\)/g)].map((m) => m[1]),
	);
	assert.ok(listed.size >= 15, "too few sources");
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
	assert.ok(cited.has("NOT-1") && cited.has("NOT-2"));
	for (const id of cited) {
		assert.ok(backlog.includes(`### ${id}: `), `${id} is not in the backlog`);
	}
});
