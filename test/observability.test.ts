import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import {
	chmodSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import { Pool } from "pg";
import { parse, stringify } from "yaml";
import {
	analyse,
	check,
	queries,
	scrapeJobs,
} from "../deploy/observability/check.mjs";
import { buildApp } from "../src/app.js";
import { migrate } from "../src/db.js";

const configPath = "deploy/observability/prometheus.yml";
const config = parse(readFileSync(configPath, "utf8")) as {
	global: Record<string, string>;
	scrape_configs: {
		job_name: string;
		metrics_path: string;
		static_configs: { targets: string[] }[];
	}[];
};
const dashboard = JSON.parse(
	readFileSync("deploy/observability/dashboards/platform.json", "utf8"),
);
const stack = parse(
	readFileSync("deploy/platform/stack/docker-compose.yml", "utf8"),
) as {
	services: Record<
		string,
		{ environment?: Record<string, string>; expose?: string[] }
	>;
};
// Pinned to the version deploy/lane/compose/docker-compose.yml runs.
const prometheusImage = "prom/prometheus:v3.17.0";

test("scrape jobs target each platform service on its container port", () => {
	assert.deepEqual(scrapeJobs(configPath), [
		"website_backend",
		"llm_orchestration",
		"pdf_katex",
	]);
	for (const job of config.scrape_configs) {
		assert.equal(job.metrics_path, "/metrics");
		const service = stack.services[job.job_name];
		assert.ok(service, `${job.job_name} is a platform service`);
		const port = service.environment?.PORT ?? service.expose?.[0];
		assert.deepEqual(job.static_configs, [
			{ targets: [`${job.job_name}:${port}`] },
		]);
	}
});

test("every panel query selects a scraped job through the datasource variable", () => {
	const jobs = scrapeJobs(configPath);
	assert.ok(
		dashboard.templating.list.some(
			(v: { name: string; type: string; query: string }) =>
				v.name === "datasource" &&
				v.type === "datasource" &&
				v.query === "prometheus",
		),
	);
	const panels = dashboard.panels.filter(
		(p: { type: string }) => p.type !== "row",
	);
	const ids = dashboard.panels.map((p: { id: number }) => p.id);
	assert.equal(new Set(ids).size, ids.length);
	const covered = new Set<string>();
	for (const panel of panels) {
		assert.equal(panel.datasource.uid, "${datasource}", panel.title);
		assert.ok(panel.targets.length > 0, panel.title);
		for (const target of panel.targets)
			assert.equal(target.datasource.uid, "${datasource}", panel.title);
	}
	for (const q of queries(dashboard)) {
		const { selectors, bare } = analyse(q.expr);
		assert.deepEqual(bare, [], q.expr);
		assert.ok(selectors.length > 0, q.expr);
		for (const s of selectors) {
			const job = s.matchers.find((m) => m.label === "job");
			assert.ok(job, `${s.name} in ${q.panel} selects a job`);
			for (const name of jobs)
				if (new RegExp(`^(?:${job.value})$`).test(name)) covered.add(name);
			if (job.op === "=") assert.ok(jobs.includes(job.value), q.expr);
		}
	}
	assert.deepEqual([...covered].sort(), [...jobs].sort());
});

test("backend panels cover the families and labels of GET /metrics", async (t) => {
	const pool = new Pool({ connectionString: process.env.DATABASE_URL });
	const app = buildApp({ pool, secret: randomUUID() });
	t.after(async () => {
		await app.close();
		await pool.end();
	});
	await migrate(pool);
	await app.inject("/v1/health");
	const body = (await app.inject("/metrics")).body;
	const families = new Map<string, string>();
	for (const m of body.matchAll(/^# TYPE (\S+) (\S+)$/gm))
		families.set(m[1], m[2]);
	const labels = new Map<string, Set<string>>();
	for (const m of body.matchAll(/^([a-zA-Z_:][\w:]*)(?:\{([^}]*)\})? /gm)) {
		const set = labels.get(m[1]) ?? new Set();
		for (const l of (m[2] ?? "").matchAll(/(\w+)="/g)) set.add(l[1]);
		labels.set(m[1], set.add("job").add("instance"));
	}
	const used = new Set<string>();
	for (const q of queries(dashboard)) {
		const { selectors, grouping } = analyse(q.expr);
		const own = selectors.filter((s) =>
			s.matchers.some(
				(m) => m.label === "job" && m.value === "website_backend",
			),
		);
		if (own.length === 0) continue;
		const seen = new Set<string>();
		for (const s of own) {
			const base = s.name.replace(/_(bucket|count|sum)$/, "");
			assert.ok(
				families.has(s.name) || families.get(base) === "histogram",
				`${s.name} is emitted`,
			);
			const series = labels.get(s.name);
			assert.ok(series, `${s.name} has samples`);
			for (const m of s.matchers) {
				assert.ok(series.has(m.label), `${s.name} has label ${m.label}`);
				if (m.label === "outcome") assert.match(m.value, /^[1-5]xx$/);
			}
			for (const l of series) seen.add(l);
			used.add(families.has(s.name) ? s.name : base);
		}
		for (const l of grouping)
			assert.ok(seen.has(l), `${q.expr} groups by ${l}`);
	}
	// Every family the backend emits has a panel.
	assert.deepEqual([...used].sort(), [...families.keys()].sort());
});

async function freePort() {
	const server = createServer().listen(0, "127.0.0.1");
	await once(server, "listening");
	const { port } = server.address() as AddressInfo;
	server.close();
	await once(server, "close");
	return port;
}

function startPrometheus(dir: string, port: number) {
	const args = [
		"--config.file=" + join(dir, "prometheus.yml"),
		"--storage.tsdb.path=" + join(dir, "data"),
		`--web.listen-address=127.0.0.1:${port}`,
	];
	// PROMETHEUS_BIN runs a local binary, for hosts that cannot pull the image.
	if (process.env.PROMETHEUS_BIN)
		return spawn(process.env.PROMETHEUS_BIN, args, { stdio: "ignore" });
	const name = `obs-test-${randomUUID()}`;
	const child = spawn(
		"docker",
		[
			"run",
			"--rm",
			"--name",
			name,
			"--network",
			"host",
			"-v",
			`${dir}/prometheus.yml:/etc/prometheus/prometheus.yml:ro`,
			"--tmpfs",
			"/prometheus:mode=1777",
			prometheusImage,
			"--config.file=/etc/prometheus/prometheus.yml",
			"--storage.tsdb.path=/prometheus",
			`--web.listen-address=127.0.0.1:${port}`,
		],
		{ stdio: "ignore" },
	);
	return Object.assign(child, { container: name });
}

async function stopPrometheus(child: ChildProcess & { container?: string }) {
	if (child.exitCode !== null) return;
	if (child.container)
		spawn("docker", ["rm", "-f", child.container], { stdio: "ignore" });
	else child.kill("SIGTERM");
	await once(child, "exit");
}

test("Prometheus scraping a test backend returns data for every backend panel", async (t) => {
	const pool = new Pool({ connectionString: process.env.DATABASE_URL });
	const app = buildApp({ pool, secret: randomUUID() });
	await migrate(pool);
	await app.listen({ host: "127.0.0.1", port: 0 });
	const backend = `127.0.0.1:${(app.server.address() as AddressInfo).port}`;
	const dir = mkdtempSync(join(tmpdir(), "obs-"));
	chmodSync(dir, 0o755); // the image runs as nobody
	// Same job definition as the committed file, pointed at the test backend and scraped every second.
	const job = config.scrape_configs.find(
		(c) => c.job_name === "website_backend",
	);
	writeFileSync(
		join(dir, "prometheus.yml"),
		stringify({
			global: { ...config.global, scrape_interval: "1s", scrape_timeout: "1s" },
			scrape_configs: [{ ...job, static_configs: [{ targets: [backend] }] }],
		}),
		{ mode: 0o644 },
	);
	const port = await freePort();
	const prometheus = startPrometheus(dir, port);
	t.after(async () => {
		await stopPrometheus(prometheus);
		await app.close();
		await pool.end();
		rmSync(dir, { recursive: true, force: true });
	});
	const url = `http://127.0.0.1:${port}`;
	for (let i = 0; ; i++) {
		if (prometheus.exitCode !== null)
			assert.fail(`Prometheus exited with ${prometheus.exitCode}`);
		const ready = await fetch(`${url}/-/ready`).then(
			(r) => r.ok,
			() => false,
		);
		if (ready) break;
		assert.ok(i < 360, "Prometheus became ready"); // includes the image pull
		await sleep(500);
	}
	// Only panels that read the backend (or the synthetic up series) can have data here.
	// The OBS-2 alerts dashboard (deploy/observability/dashboards/alerts.json) is checked the same way.
	const alerts = JSON.parse(
		readFileSync("deploy/observability/dashboards/alerts.json", "utf8"),
	);
	const backendOnly = {
		panels: [...dashboard.panels, ...alerts.panels].filter(
			(p: { targets?: { expr: string }[] }) =>
				p.targets?.every(
					(target) =>
						!/job="(?!website_backend")/.test(target.expr) &&
						(/job="website_backend"/.test(target.expr) ||
							/^sum by \(job\) \(up\{/.test(target.expr)),
				),
		),
	};
	assert.ok(backendOnly.panels.length >= 14);
	let report: Awaited<ReturnType<typeof check>> | undefined;
	for (let i = 0; i < 40; i++) {
		await fetch(`http://${backend}/v1/health`);
		await fetch(`http://${backend}/no-such-route`);
		report = await check({
			prometheus: url,
			dashboard: backendOnly,
			jobs: ["website_backend"],
			requireSamples: true,
		});
		if (report.failures.length === 0) break;
		await sleep(500);
	}
	assert.deepEqual(report?.failures, []);
	assert.equal(
		report?.results.filter((r) => r.status === "OK").length,
		queries(backendOnly).length + 1,
	);
	// The names and labels the old lane dashboards used are rejected.
	const wrong = await check({
		prometheus: url,
		jobs: ["website_backend"],
		dashboard: {
			panels: [
				{
					title: "wrong",
					targets: [
						{
							refId: "A",
							expr: 'sum(rate(http_server_request_duration_seconds_count{job="website_backend"}[1m]))',
						},
						{
							refId: "B",
							expr: 'sum by (http_route) (rate(http_requests_total{job="website_backend"}[1m]))',
						},
						{
							refId: "C",
							expr: 'sum(rate(http_requests_total{job="website_backend",status="200"}[1m]))',
						},
						{ refId: "D", expr: "sum(rate(http_requests_total[1m]))" },
					],
				},
			],
		},
	});
	assert.deepEqual(
		wrong.failures.map((r) => r.why),
		[
			"http_server_request_duration_seconds_count is not emitted by website_backend",
			"no metric in the query has label http_route",
			"http_requests_total has no label status",
			"bare names http_requests_total; no metric selector",
		],
	);
});
