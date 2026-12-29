import { Counter, Histogram, Registry, Gauge } from "prom-client";
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";

const events = new Registry();
function counter(name: string, help: string) {
	return new Counter({ name, help, registers: [events] });
}
export const failures = counter(
	"job_failures_total",
	"Jobs committed as failed",
);
export const accountsPurged = counter(
	"accounts_purged_total",
	"Deleted accounts",
);
export const artifactsPurged = counter(
	"artifacts_purged_total",
	"Expired jobs and media removed",
);
export const notificationsDelivered = counter(
	"notifications_delivered_total",
	"Outbox notifications accepted by the receiver",
);
export const notificationFailures = counter(
	"notification_failures_total",
	"Failed notification delivery attempts",
);
export const rejected = counter(
	"budget_rejections_total",
	"Job and tutor quota denials",
);

export function metrics(app: FastifyInstance, pool: Pool) {
	const registry = new Registry();
	const options = {
		registers: [registry],
		labelNames: ["method", "route", "outcome"],
	};
	const requests = new Counter({
		...options,
		name: "http_requests_total",
		help: "Completed HTTP requests",
	});
	const duration = new Histogram({
		...options,
		name: "http_request_duration_seconds",
		help: "HTTP response time in seconds",
	});
	app.addHook("onResponse", async (req, reply) => {
		const labels = {
			method: req.method,
			route: req.routeOptions.url ?? "unmatched",
			outcome: Math.floor(reply.statusCode / 100) + "xx",
		};
		requests.inc(labels);
		duration.observe(labels, reply.elapsedTime / 1000);
	});
	new Gauge({
		registers: [registry],
		name: "job_queue_depth",
		help: "Jobs available for claim including expired leases",
		async collect() {
			const query = {
				text: "SELECT count(*) FROM job_queue WHERE available_at<=now()",
				query_timeout: 2000,
			};
			const result = await pool.query(query);
			this.set(Number(result.rows[0].count));
		},
	});
	app.get("/metrics", { schema: { hide: true } }, async (_, reply) => {
		reply.type(registry.contentType);
		return (await registry.metrics()) + (await events.metrics());
	});
}
