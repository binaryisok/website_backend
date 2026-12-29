import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { buildApp } from "../src/app.js";
import { migrate } from "../src/db.js";

test("Prometheus exposes bounded labels, histogram and worker metrics", async (t) => {
	const pool = new Pool({ connectionString: process.env.DATABASE_URL });
	const app = buildApp({ pool, secret: randomUUID() });
	t.after(async () => {
		await app.close();
		await pool.end();
	});
	await migrate(pool);
	await app.inject("/v1/health");
	await app.inject("/unknown-private-value");
	const res = await app.inject("/metrics");
	assert.match(
		String(res.headers["content-type"]),
		/text\/plain; version=0.0.4/,
	);
	assert.match(
		res.body,
		/http_requests_total\{method="GET",route="\/v1\/health",outcome="2xx"\} 1/,
	);
	assert.doesNotMatch(res.body, /unknown-private-value/);
	assert.match(res.body, /http_request_duration_seconds_bucket.*4xx.* 1/);
	for (const name of [
		"job_queue_depth",
		"job_failures_total",
		"accounts_purged_total",
		"artifacts_purged_total",
		"budget_rejections_total",
		"notifications_delivered_total",
		"notification_failures_total",
	])
		assert.match(res.body, new RegExp("\\n" + name + " [0-9]+"));
});
