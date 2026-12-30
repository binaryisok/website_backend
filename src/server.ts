import { startPurge } from "./workers/purge.js";

import { worker } from "./workers/jobs.js";
import { jobMaxAttempts } from "./queue.js";
import { notifier, notifyService } from "./workers/notify.js";
import { mailer } from "./workers/mail.js";
import { emailConfig } from "./clients/email.js";
import { buildApp } from "./app.js";
import { Pool } from "pg";
import { erasurePepper } from "./erasure.js";
import { startTracing } from "./tracing.js";
import { tutorIdleTimeout } from "./tutor/v2-liveness.js";
const { DATABASE_URL, JWT_SECRET } = process.env;
if (!DATABASE_URL || !JWT_SECRET)
	throw new Error("DATABASE_URL and JWT_SECRET required");
erasurePepper(); // fail fast on a malformed ERASURE_PEPPER before purging
const maxAttempts = jobMaxAttempts(process.env.JOB_MAX_ATTEMPTS);
const idleTimeout = tutorIdleTimeout(process.env.TUTOR_IDLE_TIMEOUT_SECONDS);
const pool = new Pool({
	connectionString: DATABASE_URL,
	connectionTimeoutMillis: 2000,
});
pool.on("error", () => console.error("Idle database connection lost"));
function service(url?: string, secret?: string) {
	if (!url && !secret) return;
	if (!url || !secret) throw Error("Service URL and HMAC secret required");
	return { url, secret };
}
const llm = service(process.env.LLM_URL, process.env.LLM_HMAC_SECRET);
const renderer = service(process.env.PDF_URL, process.env.PDF_HMAC_SECRET);
const bearer = process.env.PDF_AUTH_KEY;
if (renderer && !bearer) throw Error("PDF_AUTH_KEY required");
const pdf = renderer && bearer ? { ...renderer, bearer } : undefined;
const notify = notifyService(
	process.env.NOTIFY_URL,
	process.env.NOTIFY_HMAC_SECRET,
);
const email = emailConfig();
const telemetry = startTracing();
const app = buildApp({
	pool,
	secret: JWT_SECRET,
	llm,
	pdf,
	tracer: telemetry?.tracer,
	idleTimeout,
});
app.addHook("onResponse", async () => {
	if (closing) setImmediate(() => app.server.closeIdleConnections());
});
const stopPurge = startPurge(pool);
const stopWorker = worker(pool, { llm, pdf }, maxAttempts);
const stopNotifier = notify ? notifier(pool, notify) : async () => {};
const stopMailer = email ? mailer(pool, email) : async () => {};
let closing = false;
async function shutdown() {
	if (closing) return;
	closing = true;
	// Compose allows four minutes. Leave room for the longest upstream timeout.
	setTimeout(() => {
		console.error(JSON.stringify({ event: "shutdown.timeout" }));
		process.exit(1);
	}, 220000).unref();
	// Fastify waits for preClose socket hooks before closing the listener.
	app.server.close();
	console.info(JSON.stringify({ event: "shutdown.started" }));
	await Promise.allSettled([
		stopWorker(),
		stopNotifier(),
		stopMailer(),
		stopPurge(),
		// Flush the last request spans after the listener has drained.
		app.close().then(() =>
			telemetry?.provider.shutdown().catch(() => {
				console.error(JSON.stringify({ event: "tracing.shutdown_failed" }));
			}),
		),
	]).then((results) => {
		if (results.some((result) => result.status === "rejected"))
			process.exitCode = 1;
	});
	await pool.end();
}
for (const signal of ["SIGINT", "SIGTERM"])
	process.on(signal, () =>
		shutdown().catch(() => {
			process.exitCode = 1;
		}),
	);
await app.listen({ host: "0.0.0.0", port: Number(process.env.PORT ?? 3000) });
console.info(
	JSON.stringify({
		event: "listening",
		port: app.addresses().find((a) => typeof a !== "string")?.port,
	}),
);
