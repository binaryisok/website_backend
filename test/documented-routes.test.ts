// Contract test: every /v1 route the backend's Markdown documentation names
// must have an entry in the committed openapi.json. Routes are matched with
// path parameters normalized, so `{id}` and `{session_id}` are the same slot.
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

const methods = ["get", "post", "put", "patch", "delete"] as const;

// Never scanned: dependencies, build output and the clones of other services
// that deploy/platform/run.sh checks out (they document their own APIs).
const skippedDirs = new Set([
	".git",
	"node_modules",
	"dist",
	"deploy/platform/src",
]);

// Scanned for nothing because they describe routes that are not served yet.
const notServed: Record<string, string> = {
	"docs/design": "proposed designs, no code",
	"docs/IMPROVEMENTS.md": "ranked backlog, no code",
	"contracts/protocol.md":
		"draft protocol for contracts/openapi.contract.yaml, not openapi.json",
	"deploy/lane": "lane stack written against the draft contract",
};

// Documented /v1 operations that belong to another service's API.
const foreign: Record<string, string> = {
	"POST /v1/renders": "pdf_katex render API called by the PDF worker",
	"GET /v1/renders/{}": "pdf_katex render API called by the PDF worker",
};

type Mention = {
	file: string;
	line: number;
	method?: string;
	path: string;
};

const normalize = (path: string) => path.replace(/\{[^}]*\}/g, "{}");

// Finds `/v1/...` paths that start a path (not `/internal/v1/...`), with the
// HTTP method when one directly precedes them, across spaces, a line break
// or a Markdown code span. Query strings and trailing punctuation are dropped.
function mentions(file: string, text: string): Mention[] {
	const lines = text.split("\n");
	const kept = lines
		// Plan rows with a Proposed status describe designs, not served routes.
		.map((line) => (/^\|[^|]+\|\s*Proposed\b/.test(line) ? "" : line))
		.join("\n");
	const found: Mention[] = [];
	const pattern =
		/(?:\b(GET|POST|PUT|PATCH|DELETE)[ \t]*\n?[ \t]*`?)?(?<![\w/{}.-])(\/v1(?:\/[A-Za-z0-9_.{}-]+)*)/g;
	for (const match of kept.matchAll(pattern)) {
		const path = match[2].replace(/\.+$/, "");
		const line = kept.slice(0, match.index).split("\n").length;
		found.push({ file, line, method: match[1], path: normalize(path) });
	}
	return found;
}

function missing(
	spec: { paths: Record<string, Record<string, unknown>> },
	found: Mention[],
): Mention[] {
	const operations = new Set<string>();
	const paths: string[] = [];
	for (const [path, item] of Object.entries(spec.paths)) {
		paths.push(normalize(path));
		for (const method of methods)
			if (item[method])
				operations.add(`${method.toUpperCase()} ${normalize(path)}`);
	}
	return found.filter((m) => {
		if (m.method) {
			const key = `${m.method} ${m.path}`;
			return !operations.has(key) && !(key in foreign);
		}
		// A bare path may name a route or a documented prefix such as /v1/admin.
		return !paths.some((p) => p === m.path || p.startsWith(`${m.path}/`));
	});
}

function documents(dir = "."): string[] {
	const files: string[] = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const path = dir === "." ? entry.name : join(dir, entry.name);
		if (skippedDirs.has(path) || path in notServed) continue;
		if (entry.isDirectory()) files.push(...documents(path));
		else if (entry.name.endsWith(".md")) files.push(path);
	}
	return files.sort();
}

const spec = JSON.parse(readFileSync("openapi.json", "utf8"));
const files = documents();
const found = files.flatMap((file) =>
	mentions(file, readFileSync(file, "utf8")),
);

test("every documented /v1 route has an OpenAPI entry", () => {
	for (const file of ["README.md", "docs/plan.md", "docs/RUNBOOK.md"])
		assert(files.includes(file), `${file} is scanned`);
	assert(found.length > 50, `found ${found.length} route mentions`);
	const gaps = missing(spec, found).map(
		(m) => `${m.file}:${m.line} ${m.method ?? "(path)"} ${m.path}`,
	);
	assert.deepEqual(gaps, [], "documented routes without an OpenAPI entry");
});

test("route exemptions stay current", () => {
	for (const key of Object.keys(foreign)) {
		const [method, path] = key.split(" ");
		assert(
			found.some((m) => m.method === method && m.path === path),
			`${key} is no longer documented`,
		);
		assert(
			!spec.paths[path]?.[method.toLowerCase()],
			`${key} is now in openapi.json`,
		);
	}
	for (const path of Object.keys(notServed))
		assert(existsSync(path), `${path} still exists`);
});

test("the route scanner catches missing operations and paths", () => {
	const doc = [
		"POST /v1/jobs creates a job. Poll GET",
		"/v1/jobs/{job_id}?wait=1 until done, or DELETE `/v1/jobs/{id}`.",
		"See `/v1/widgets` and /internal/v1/grading. Prefix /v1/jobs.",
		"| Packs | Proposed, no code | POST /v1/packs/attempts |",
		"| Packs | Complete | POST /v1/packs/attempts |",
	].join("\n");
	const scanned = mentions("doc.md", doc);
	assert.deepEqual(
		scanned.map((m) => `${m.line} ${m.method ?? "-"} ${m.path}`),
		[
			"1 POST /v1/jobs",
			"1 GET /v1/jobs/{}",
			"2 DELETE /v1/jobs/{}",
			"3 - /v1/widgets",
			"3 - /v1/jobs",
			"5 POST /v1/packs/attempts",
		],
	);
	const fake = {
		paths: { "/v1/jobs": { post: {} }, "/v1/jobs/{id}": { get: {} } },
	};
	assert.deepEqual(
		missing(fake, scanned).map((m) => `${m.method ?? "-"} ${m.path}`),
		["DELETE /v1/jobs/{}", "- /v1/widgets", "POST /v1/packs/attempts"],
	);
});
