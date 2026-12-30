import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";

const path = new URL("../docs/design/payments-india.md", import.meta.url);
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

test("the payments design covers every required topic", () => {
	for (const name of [
		"Provider choice",
		"Products and prices",
		"Data model",
		"Subscription lifecycle",
		"Webhook processing",
		"API",
		"GST invoices and credit notes",
		"Refunds",
		"Disputes",
		"Reconciliation",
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
	assert.ok(cited.has("PAY-1") && cited.has("PAY-2"));
	for (const id of cited) {
		assert.ok(backlog.includes(`### ${id}: `), `${id} is not in the backlog`);
	}
});

test("provider fees cite pricing pages and the worked costs add up", () => {
	const choice = section("Provider choice");
	for (const page of [
		"https://razorpay.com/pricing/",
		"https://www.cashfree.com/payment-gateway-charges/",
		"https://stripe.com/in/pricing",
	]) {
		assert.ok(choice.includes(`](${page})`), `${page} is not cited`);
	}
	const fees = choice.slice(choice.indexOf("### Fees"));
	const cost = (percent: number, fixed = 0) =>
		(((499 * percent) / 100 + fixed) * 1.18).toFixed(2);
	for (const expected of [
		cost(2),
		cost(1.95),
		cost(2 + 0.9),
		cost(1.95, 7.5),
		cost(2 + 0.7),
		cost(1.95, 5),
		cost(0, 7.5),
	]) {
		assert.ok(fees.includes(`₹${expected}`), `₹${expected} is missing`);
	}
});

test("Razorpay and Cashfree capabilities cite their own docs", () => {
	const rows = section("Provider choice")
		.split("\n")
		.filter((line) => line.startsWith("| ") && !line.startsWith("| ---"))
		.slice(1)
		.map((line) => line.split(" | "));
	assert.ok(rows.length >= 8, "provider table is missing rows");
	for (const [name, razorpay, cashfree] of rows) {
		for (const [cell, site] of [
			[razorpay, "https://razorpay.com/"],
			[cashfree, "https://www.cashfree.com/"],
		]) {
			assert.doesNotMatch(cell, /Not checked/, `${name} is not checked`);
			if (cell.includes("](")) {
				assert.ok(cell.includes(`](${site}`), `${name} cites ${cell}`);
			}
		}
	}
	const sources = section("Sources");
	assert.match(
		sources,
		/Razorpay and Cashfree pages re-checked on \d{1,2} \w+ \d{4}/,
	);
});
