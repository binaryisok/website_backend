import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import { Pool } from "pg";
import { parse } from "yaml";
import {
	analyse,
	queries,
	scrapeJobs,
} from "../deploy/observability/check.mjs";
import { buildApp } from "../src/app.js";
import { migrate } from "../src/db.js";

// OBS-2: the alert rules, their promtool cases and the alerts dashboard must
// select metric names, labels and label values that the services really
// expose, under scrape job names Prometheus uses. The backend's exposition is
// scraped live; llm_orchestration's comes from a fixture its own code wrote.
const dir = "deploy/observability/";
const laneConfig = "deploy/lane/compose/observability/prometheus.yml";
// Pinned to the version deploy/lane/compose/docker-compose.yml runs.
const prometheusImage = "prom/prometheus:v3.17.0";

type Labels = Map<string, Set<string>>;
type Exposition = Map<string, Labels>;
type Rule = {
	alert: string;
	expr: string;
	labels: Record<string, string>;
	annotations: Record<string, string>;
};
type RuleTest = {
	input_series: { series: string }[];
	alert_rule_test: { alertname: string; exp_alerts: unknown[] }[];
};

function exposition(text: string): Exposition {
	const metrics: Exposition = new Map();
	for (const line of text.split("\n")) {
		const match = /^([A-Za-z_:][\w:]*)(?:\{(.*)\})?\s+\S+/.exec(line);
		if (!match || line.startsWith("#")) continue;
		const labels = metrics.get(match[1]) ?? new Map();
		metrics.set(match[1], labels);
		for (const [, name, value] of (match[2] ?? "").matchAll(
			/(\w+)="((?:[^"\\]|\\.)*)"/g,
		))
			labels.set(name, (labels.get(name) ?? new Set()).add(value));
	}
	return metrics;
}

function check(expr: string, jobs: Map<string, Exposition>, where: string) {
	const { selectors, grouping, bare } = analyse(expr);
	assert.deepEqual(bare, [], `${where}: bare metric names`);
	assert.doesNotMatch(expr, /\$/, `${where}: Grafana variable`);
	assert(selectors.length, `${where}: no selector`);
	const available = new Set(["job", "instance"]);
	for (const { name, matchers } of selectors) {
		const job = matchers.find((m) => m.label === "job");
		assert.equal(job?.op, "=", `${where}: ${name} needs job="..."`);
		const metrics = jobs.get(job.value);
		assert(metrics, `${where}: ${job.value} is not a scrape job`);
		if (name === "up") continue;
		const labels = metrics.get(name);
		assert(labels, `${where}: ${job.value} does not expose ${name}`);
		for (const label of labels.keys()) available.add(label);
		for (const { label, op, value } of matchers) {
			if (label === "job" || label === "instance") continue;
			const seen = labels.get(label);
			assert(seen, `${where}: ${name} has no label ${label}`);
			if (op === "!~" || (op === "=~" && !/^[\w|/:.-]+$/.test(value))) continue;
			for (const option of op === "=~" ? value.split("|") : [value])
				assert(
					seen.has(option),
					`${where}: ${name}{${label}} is never ${option}`,
				);
		}
	}
	for (const label of grouping)
		assert(available.has(label), `${where}: grouping label ${label}`);
}

function promtool(args: string[], input?: string) {
	const options = { cwd: dir, input, encoding: "utf8" as const };
	let run = spawnSync(process.env.PROMTOOL ?? "promtool", args, options);
	if (run.error)
		run = spawnSync(
			"docker",
			[
				"run",
				"--rm",
				"-i",
				"-v",
				`${resolve(dir)}:/w:ro`,
				"-w",
				"/w",
				"--entrypoint",
				"promtool",
				prometheusImage,
				...args,
			],
			options,
		);
	assert.equal(
		run.status,
		0,
		`promtool ${args.join(" ")}\n${run.error ?? ""}${run.stdout}${run.stderr}`,
	);
	return run.stdout;
}

const ruleFiles = readdirSync(`${dir}rules`).map((f) => `rules/${f}`);
const rules: Rule[] = ruleFiles.flatMap((file) =>
	parse(readFileSync(dir + file, "utf8")).groups.flatMap(
		(g: { rules: Rule[] }) => g.rules,
	),
);
const testFiles = readdirSync(`${dir}tests`).map((f) => `tests/${f}`);
const ruleTests: RuleTest[] = testFiles.flatMap(
	(file) => parse(readFileSync(dir + file, "utf8")).tests,
);
const dashboard = JSON.parse(
	readFileSync(`${dir}dashboards/alerts.json`, "utf8"),
);

async function backendExposition(t: test.TestContext) {
	const url = new URL(process.env.DATABASE_URL ?? "");
	const admin = new Pool({ connectionString: url.href });
	const name = `alerts_${randomBytes(8).toString("hex")}`;
	await admin.query(`CREATE DATABASE ${name} TEMPLATE template0`);
	url.pathname = `/${name}`;
	const pool = new Pool({ connectionString: url.href });
	const app = buildApp({ pool, secret: randomBytes(32).toString("hex") });
	t.after(async () => {
		await app.close();
		await pool.end();
		await admin.query(`DROP DATABASE ${name} WITH (FORCE)`);
		await admin.end();
	});
	// Before migration /v1/ready is 503 and the scrape itself fails, which is
	// what BackendUnavailable relies on.
	assert.equal((await app.inject("/v1/ready")).statusCode, 503);
	assert((await app.inject("/metrics")).statusCode >= 500);
	await migrate(pool);
	assert.equal((await app.inject("/v1/ready")).statusCode, 200);
	await app.inject("/v1/health");
	await app.inject("/no-such-route");
	const res = await app.inject("/metrics");
	assert.equal(res.statusCode, 200);
	const metrics = exposition(res.body);
	// Any published path can appear as a route label once it is called.
	const { paths } = JSON.parse(readFileSync("openapi.json", "utf8"));
	for (const labels of metrics.values())
		for (const path of Object.keys(paths))
			labels.get("route")?.add(path.replace(/\{(\w+)\}/g, ":$1"));
	return metrics;
}

test("alerts, promtool cases and the alerts dashboard use emitted metrics", async (t) => {
	const jobs = new Map<string, Exposition>(
		[...scrapeJobs(`${dir}prometheus.yml`), ...scrapeJobs(laneConfig)].map(
			(job) => [job, new Map()],
		),
	);
	assert(jobs.has("otel-collector"), "the lane scrapes the collector");
	jobs.set("website_backend", await backendExposition(t));
	jobs.set(
		"llm_orchestration",
		exposition(readFileSync(`${dir}fixtures/llm_orchestration.prom`, "utf8")),
	);
	for (const rule of rules) check(rule.expr, jobs, rule.alert);
	for (const q of queries(dashboard)) check(q.expr, jobs, `panel ${q.panel}`);
	for (const { input_series } of ruleTests)
		for (const { series } of input_series) check(series, jobs, series);
});

test("the value checks reject labels and values the backend never emits", async (t) => {
	const jobs = new Map([["website_backend", await backendExposition(t)]]);
	for (const [expr, why] of [
		[
			'rate(http_requests_total{job="website_backend",outcome="5XX"}[5m])',
			/never 5XX/,
		],
		[
			'rate(http_requests_total{job="website_backend",status="500"}[5m])',
			/no label status/,
		],
		['max(job_queue_depth{job="llm_orchestration"})', /not a scrape job/],
		[
			'sum by (http_route) (rate(http_requests_total{job="website_backend"}[5m]))',
			/grouping label/,
		],
		['job_queue_age_seconds{job="website_backend"}', /does not expose/],
	] as const)
		assert.throws(() => check(expr, jobs, "case"), why);
});

test("every alert is labelled, annotated, tested and on the dashboard", () => {
	const fired = new Set(
		ruleTests.flatMap((c) =>
			c.alert_rule_test
				.filter((a) => a.exp_alerts.length)
				.map((a) => a.alertname),
		),
	);
	const titles = dashboard.panels.map((p: { title: string }) => p.title);
	for (const rule of rules) {
		assert(["page", "ticket"].includes(rule.labels.severity), rule.alert);
		assert(rule.labels.service, rule.alert);
		assert(
			rule.annotations.summary && rule.annotations.description,
			rule.alert,
		);
		assert(fired.has(rule.alert), `${rule.alert} never fires in a test`);
		if (rule.alert !== "OtelCollectorDown")
			assert(
				titles.some((title: string) => title.startsWith(`${rule.alert}:`)),
				`${rule.alert} has a panel`,
			);
	}
	const ids = dashboard.panels.map((p: { id: number }) => p.id);
	assert.equal(new Set(ids).size, ids.length);
	for (const panel of dashboard.panels) {
		assert.equal(panel.datasource.uid, "$" + "{datasource}", panel.title);
		for (const target of panel.targets)
			assert.equal(target.datasource.uid, "$" + "{datasource}", panel.title);
	}
});

test("promtool accepts the config, rules, rule tests and dashboard queries", () => {
	assert.match(
		promtool(["check", "config", "prometheus.yml"]),
		new RegExp(`${ruleFiles.length} rule files found`),
	);
	promtool(["test", "rules", ...testFiles]);
	const records = queries(dashboard).map((q, i) => ({
		record: `dashboard:query_${i}`,
		expr: q.expr,
	}));
	promtool(
		["check", "rules", "--lint=none"],
		JSON.stringify({ groups: [{ name: "dashboard", rules: records }] }),
	);
});
