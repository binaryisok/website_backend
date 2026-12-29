// Checks a Grafana dashboard against a Prometheus server that is scraping the services.
//
//   node deploy/observability/check.mjs [--require-samples] [--jobs a,b] <prometheus-url> [dashboard.json]
//
// For every panel query it checks that:
//   - every scrape job in prometheus.yml (or --jobs) has all targets up;
//   - every metric the query selects is emitted by the job it selects (target metadata);
//   - every label the query matches on or groups by exists on that metric's series;
//   - the query evaluates, and returns data whenever all its metrics have samples.
// A labelled metric that has not been incremented yet (for example llm_provider_errors_total before the
// first provider failure) has metadata but no series. That query is reported as PENDING, which fails
// only with --require-samples.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const here = fileURLToPath(new URL(".", import.meta.url));
export const defaultDashboard = `${here}dashboards/platform.json`;
export const defaultConfig = `${here}prometheus.yml`;

// Series Prometheus writes for every target itself; they have no metadata.
const synthetic = new Set([
	"up",
	"scrape_duration_seconds",
	"scrape_samples_scraped",
	"scrape_samples_post_metric_relabeling",
	"scrape_series_added",
]);
const keywords = new Set([
	"by",
	"without",
	"on",
	"ignoring",
	"group_left",
	"group_right",
	"bool",
	"and",
	"or",
	"unless",
	"offset",
]);
const grafanaVariables = {
	$__rate_interval: "1m",
	$__interval: "30s",
	$__range: "1h",
};

/** Panel queries of a dashboard, with Grafana variables replaced by fixed durations. */
export function queries(dashboard) {
	const out = [];
	const walk = (panels) => {
		for (const panel of panels ?? []) {
			walk(panel.panels);
			for (const target of panel.targets ?? [])
				out.push({
					panel: panel.title,
					refId: target.refId,
					expr: target.expr.replace(
						/\$__(rate_interval|interval|range)/g,
						(v) => grafanaVariables[v],
					),
				});
		}
	};
	walk(dashboard.panels);
	return out;
}

/**
 * Metric selectors and grouping labels of a PromQL expression. Every metric must be written as
 * name{matchers}; a bare metric name is returned in `bare` so callers can reject it.
 */
export function analyse(expr) {
	const strings = [];
	let rest = expr.replace(/"(?:[^"\\]|\\.)*"/g, (s) => {
		strings.push(JSON.parse(s));
		return `"${strings.length - 1}"`;
	});
	const selectors = [];
	rest = rest.replace(/([a-zA-Z_:][\w:]*)\{([^}]*)\}/g, (_, name, body) => {
		const matchers = [];
		for (const m of body.matchAll(/([a-zA-Z_]\w*)\s*(=~|!~|!=|=)\s*"(\d+)"/g))
			matchers.push({ label: m[1], op: m[2], value: strings[Number(m[3])] });
		selectors.push({ name, matchers });
		return " ";
	});
	const grouping = new Set();
	rest = rest.replace(/\b(by|without)\s*\(([^)]*)\)/g, (_, _kw, labels) => {
		for (const label of labels.split(",").map((s) => s.trim()))
			if (label) grouping.add(label);
		return " ";
	});
	const bare = [];
	for (const m of rest
		.replace(/"\d+"/g, " ")
		.replace(/\[[^\]]*\]/g, " ")
		.matchAll(/([a-zA-Z_:][\w:]*)\s*(\()?/g)) {
		if (m[2] || keywords.has(m[1])) continue;
		bare.push(m[1]);
	}
	return { selectors, grouping: [...grouping], bare };
}

/** Metric family name for a sample name (histogram and summary series share their family). */
export function family(name, metadata) {
	if (metadata.has(name)) return name;
	const base = name.replace(/_(bucket|count|sum)$/, "");
	return metadata.has(base) ? base : undefined;
}

function jobOf(selector) {
	return selector.matchers.find((m) => m.label === "job" && m.op === "=")
		?.value;
}

export function scrapeJobs(configPath = defaultConfig) {
	// Plain list items only, so this script runs without npm dependencies.
	return [
		...readFileSync(configPath, "utf8").matchAll(/^\s*-\s*job_name:\s*(\S+)\s*$/gm),
	].map((m) => m[1]);
}

async function api(base, path, params = {}) {
	const url = new URL(`api/v1/${path}`, base.endsWith("/") ? base : `${base}/`);
	for (const [key, value] of Object.entries(params))
		for (const v of [value].flat()) url.searchParams.append(key, v);
	const res = await fetch(url);
	const body = await res.json();
	if (body.status !== "success")
		throw new Error(`${path}: ${body.errorType ?? res.status} ${body.error ?? ""}`);
	return body.data;
}

/** Runs every check. Returns { results, failures, pending } and never throws for a failed check. */
export async function check({
	prometheus,
	dashboard,
	jobs,
	requireSamples = false,
}) {
	const results = [];
	const fail = (subject, why) => results.push({ status: "FAIL", subject, why });
	const ok = (subject, why = "") => results.push({ status: "OK", subject, why });
	const pending = (subject, why) =>
		results.push({ status: requireSamples ? "FAIL" : "PENDING", subject, why });

	const targets = (await api(prometheus, "targets", { state: "active" }))
		.activeTargets;
	const metadata = new Map();
	for (const job of jobs) {
		const own = targets.filter((t) => t.labels.job === job);
		if (own.length === 0) fail(`target ${job}`, "no active target");
		for (const t of own)
			if (t.health === "up") ok(`target ${job}`, t.scrapeUrl);
			else fail(`target ${job}`, `${t.scrapeUrl} is ${t.health}: ${t.lastError}`);
		const names = new Set(
			(
				await api(prometheus, "targets/metadata", {
					match_target: `{job="${job}"}`,
				})
			).map((m) => m.metric),
		);
		metadata.set(job, names);
	}

	const labelCache = new Map();
	async function seriesLabels(selector) {
		const key = `${selector.name}{job="${jobOf(selector)}"}`;
		if (!labelCache.has(key)) {
			const series = await api(prometheus, "series", { "match[]": key });
			labelCache.set(
				key,
				new Set(series.flatMap((s) => Object.keys(s))),
			);
		}
		return labelCache.get(key);
	}

	for (const q of queries(dashboard)) {
		const subject = `${q.panel} / ${q.refId}`;
		const { selectors, grouping, bare } = analyse(q.expr);
		const problems = [];
		if (bare.length) problems.push(`bare names ${bare.join(", ")}`);
		if (selectors.length === 0) problems.push("no metric selector");
		let empty = false;
		const labels = new Set(["__name__"]);
		for (const s of selectors) {
			const job = jobOf(s);
			const jobMatcher = s.matchers.find((m) => m.label === "job");
			if (!job && !(synthetic.has(s.name) && jobMatcher)) {
				problems.push(`${s.name} has no job="..." matcher`);
				continue;
			}
			if (job && !jobs.includes(job)) {
				problems.push(`${s.name} selects job ${job}, which is not scraped`);
				continue;
			}
			if (job && !synthetic.has(s.name) && !family(s.name, metadata.get(job))) {
				problems.push(`${s.name} is not emitted by ${job}`);
				continue;
			}
			const seen = synthetic.has(s.name)
				? new Set(["__name__", "job", "instance"])
				: await seriesLabels(s);
			if (seen.size === 0) empty = true;
			for (const l of seen) labels.add(l);
			if (seen.size)
				for (const m of s.matchers)
					if (!seen.has(m.label))
						problems.push(`${s.name} has no label ${m.label}`);
		}
		if (!empty)
			for (const l of grouping)
				if (!labels.has(l)) problems.push(`no metric in the query has label ${l}`);
		let result;
		try {
			result = await api(prometheus, "query", { query: q.expr });
		} catch (error) {
			problems.push(`query failed: ${error.message}`);
		}
		if (problems.length) fail(subject, problems.join("; "));
		else if (empty) pending(subject, "a metric has no samples yet");
		else if (result.result.length === 0)
			fail(subject, "empty result although every metric has samples");
		else ok(subject, `${result.result.length} series`);
	}
	return {
		results,
		failures: results.filter((r) => r.status === "FAIL"),
		pending: results.filter((r) => r.status === "PENDING"),
	};
}

async function main(argv) {
	const args = argv.filter((a) => !a.startsWith("--"));
	const flag = (name) => argv.find((a) => a.startsWith(`--${name}`));
	const jobsFlag = flag("jobs=");
	const [prometheus, dashboardPath = defaultDashboard] = args;
	if (!prometheus) {
		console.error(
			"usage: check.mjs [--require-samples] [--jobs=a,b] <prometheus-url> [dashboard.json]",
		);
		return 2;
	}
	const jobs = jobsFlag ? jobsFlag.split("=")[1].split(",") : scrapeJobs();
	const { results, failures, pending } = await check({
		prometheus,
		dashboard: JSON.parse(readFileSync(dashboardPath, "utf8")),
		jobs,
		requireSamples: Boolean(flag("require-samples")),
	});
	for (const r of results)
		console.log(`${r.status.padEnd(7)} ${r.subject}${r.why ? `: ${r.why}` : ""}`);
	console.log(
		`check.mjs: ${results.length - failures.length - pending.length} ok, ${pending.length} pending, ${failures.length} failed`,
	);
	return failures.length ? 1 : 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1])
	process.exitCode = await main(process.argv.slice(2));
