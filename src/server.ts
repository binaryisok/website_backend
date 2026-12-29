import { startPurge } from "./workers/purge.js";
import { gradingIdentity } from "./auth.js";
import { worker } from "./workers/jobs.js";
import { buildApp } from "./app.js";
import { Pool } from "pg";
const { DATABASE_URL, JWT_SECRET } = process.env;
if (!DATABASE_URL || !JWT_SECRET)
	throw new Error("DATABASE_URL and JWT_SECRET required");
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
const app = buildApp({ pool, secret: JWT_SECRET, llm });
app.addHook("onClose", async () => pool.end());
app.addHook("onClose", startPurge(pool));
const stopWorker = worker(pool, {
	llm: llm && { ...llm, identity: gradingIdentity(JWT_SECRET) },
	pdf,
});
app.addHook("onClose", stopWorker);
for (const signal of ["SIGINT", "SIGTERM"])
	process.once(signal, () => app.close());
await app.listen({ host: "0.0.0.0", port: Number(process.env.PORT ?? 3000) });
