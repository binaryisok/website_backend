import assert from "node:assert/strict";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import test from "node:test";
import { parse } from "yaml";

const dir = ".github/workflows/";
type Job = {
	permissions?: { packages?: string };
	if?: string;
	steps?: { uses?: string; with?: Record<string, unknown>; run?: string }[];
};
const workflows = readdirSync(dir)
	.filter((name) => /\.ya?ml$/.test(name))
	.map(
		(name) =>
			parse(readFileSync(dir + name, "utf8")) as {
				permissions?: Job["permissions"];
				jobs: Record<string, Job>;
			},
	);
const jobs = workflows.flatMap((w) => Object.values(w.jobs));
test("only tag pushes can write packages", () => {
	for (const workflow of workflows)
		assert.notEqual(workflow.permissions?.packages, "write");
	for (const job of jobs)
		if (job.permissions?.packages === "write")
			assert.equal(
				job.if,
				"github.event_name == 'push' && startsWith(github.ref, 'refs/tags/v')",
			);
});
test("checkout never persists credentials", () => {
	const steps = jobs
		.flatMap((j) => j.steps ?? [])
		.filter((s) => s.uses?.startsWith("actions/checkout@"));
	assert(steps.length);
	for (const step of steps)
		assert.equal(step.with?.["persist-credentials"], false);
});
test("release attaches existing runbook and compose assets", () => {
	const command = jobs
		.flatMap((j) => j.steps ?? [])
		.find((s) => s.run?.includes("gh release create"))?.run;
	assert(command);
	const assets = command.split("--notes-file ")[1].trim().split(/\s+/);
	assert(assets.includes("docs/runbook.md"));
	for (const path of assets)
		if (path !== "image.env") assert(existsSync(path), path);
});

test("Compose API environment matches the backend template", () => {
	const template = readFileSync(".env.example", "utf8");
	const names = Array.from(
		template.matchAll(/^([A-Z_]+)=/gm),
		(match) => match[1],
	).sort();
	const stack = parse(readFileSync("deploy/docker-compose.yml", "utf8"));
	assert.deepEqual(Object.keys(stack.services.api.environment).sort(), names);
	// The migrate job replays the erasure ledger, so it needs the pepper too.
	assert.deepEqual(Object.keys(stack.services.migrate.environment), [
		"DATABASE_URL",
		"ERASURE_PEPPER",
	]);
	assert.equal(
		stack.services.api.depends_on.migrate.condition,
		"service_completed_successfully",
	);
});

test("CI gates on documented routes having OpenAPI entries", () => {
	const ci = parse(readFileSync(`${dir}ci.yml`, "utf8")) as {
		jobs: Record<string, Job & { needs?: string[] }>;
	};
	const job = ci.jobs["documented-routes"];
	assert(job?.steps?.some((s) => s.run === "npm run test:routes"));
	assert(ci.jobs.verify.needs?.includes("documented-routes"));
	const scripts = JSON.parse(readFileSync("package.json", "utf8")).scripts;
	assert.equal(
		scripts["test:routes"],
		"tsx --test test/documented-routes.test.ts",
	);
});
