import { accountExportRoutes } from "./account-exports.js";
import { adminRoutes } from "./admin.js";
import { adminJobRoutes } from "./admin-jobs.js";
import { analyticsRoutes } from "./analytics.js";
import { metrics } from "./metrics.js";
import { usageRoute } from "./usage.js";
import { documentQuota, quota, quotaComponents } from "./quota.js";
import { usageLedgerRoute } from "./usage-ledger.js";
import { voiceRoutes } from "./tutor/voice.js";
import { tutorRoutes } from "./tutor/routes.js";
import { migrationFiles } from "./db.js";
import { requestId } from "./request-id.js";
import { type Trace, traceContext } from "./trace-context.js";
import { passwordBudget } from "./admission.js";
import { fault } from "./errors.js";
import { jobs } from "./jobs.js";
import { auth } from "./auth.js";
import { recoveryRoutes } from "./recovery.js";
import { selfServiceRoutes } from "./self-service.js";
import { statusRoute, type StatusOptions } from "./status.js";
import Fastify from "fastify";
import type { Tracer } from "@opentelemetry/api";
import { tracing } from "./tracing.js";
import swagger from "@fastify/swagger";
import { errorCatalogue, errors } from "./errors.js";
import { gateway, type Options } from "./tutor/transport.js";
declare module "fastify" {
	interface FastifyRequest {
		accountId: string | null;
		errorCode?: string;
		acceptedPdf?: string;
		trace: Trace;
	}
}
export function buildApp({
	pool,
	secret,
	pdf,
	status,
	tracer,
	...options
}: Omit<Options, "access"> & {
	secret: string;
	pdf?: { url: string };
	status?: Pick<StatusOptions, "limit" | "cacheMs">;
	tracer?: Tracer;
}) {
	const app = Fastify({
		requestIdHeader: false,
		genReqId: (req) => requestId(req.headers["x-request-id"]),
		ajv: { customOptions: { removeAdditional: false, coerceTypes: false } },
	});
	app.decorateRequest("accountId", null);
	app.decorateRequest("trace", null as unknown as Trace);
	if (tracer) tracing(app, tracer);
	app.addHook("onRequest", async (req, reply) => {
		req.trace ??= traceContext(req.headers);
		reply.header("x-request-id", req.id);
	});
	app.addHook("onResponse", async (req, reply) => {
		console.info(
			JSON.stringify({
				request_id: req.id,
				trace_id: req.trace?.trace_id,
				method: req.method,
				route: req.routeOptions.url ?? "unmatched",
				account_id: req.accountId,
				duration_ms: reply.elapsedTime,
				code: req.errorCode,
				...(req.acceptedPdf
					? { event: "pdf.accepted", job_id: req.acceptedPdf }
					: {}),
				status: reply.statusCode,
			}),
		);
	});
	errors(app);
	metrics(app, pool);
	quota(app, pool, options.limits);
	const allowed = passwordBudget();
	app.addHook("onRequest", async (req) => {
		if (
			req.method === "POST" &&
			[
				"/v1/auth/login",
				"/v1/auth/register",
				"/v1/account/export",
				"/v1/account/restore",
				...recoveryRoutes,
				...selfServiceRoutes,
			].includes(req.routeOptions.url ?? "") &&
			!allowed(req.ip)
		)
			throw fault(429, "CONFLICT", "Too many password attempts");
	});
	app.register(swagger, {
		openapi: {
			openapi: "3.1.0",
			...{ "x-error-codes": errorCatalogue },
			components: {
				headers: quotaComponents(),
				securitySchemes: {
					bearerAuth: { type: "http", scheme: "bearer", bearerFormat: "JWT" },
				},
			},
			info: {
				title: "Study API",
				version: "1.0.0",
				description:
					"Send an optional lowercase UUID in X-Request-Id. Responses echo valid IDs or supply a generated UUID. An optional W3C traceparent (with tracestate) is continued on the internal calls a request or job makes; an invalid one starts a new trace. Job artifacts, transcripts and tutor audio expire after the configured retention period (90 days by default). Chat text stays until deletion.",
			},
		},
		transformObject: (document) =>
			"openapiObject" in document
				? documentQuota(document.openapiObject)
				: document.swaggerObject,
		refResolver: {
			buildLocalReference(json, _base, _fragment, i) {
				return String(json.$id ?? i);
			},
		},
	});
	app.register(async (api) => {
		const access = await auth(api, pool, secret);

		tutorRoutes(api, pool);
		voiceRoutes(api, { pool, ...options });
		gateway(api, { pool, access, ...options });
		usageRoute(api, { pool, ...options });
		usageLedgerRoute(api, pool);
		accountExportRoutes(api, pool);
		analyticsRoutes(api, pool);
		adminRoutes(api, pool);
		adminJobRoutes(api, pool);
		await jobs(api, pool, options.llm);
		const files = await migrationFiles();
		const probe = {
			schema: {
				response: {
					200: {
						type: "object",
						required: ["status"],
						properties: { status: { type: "string", enum: ["ok"] } },
					},
				},
			},
		};
		api.get("/v1/health", probe, async () => ({ status: "ok" }));
		api.get("/v1/ready", probe, async () => {
			try {
				const query = {
					text: "SELECT name FROM migrations WHERE name = ANY($1::text[])",
					values: [files],
					query_timeout: 2000,
				};
				const result = await pool.query(query);
				if (result.rowCount === files.length) return { status: "ok" };
			} catch {
				// Keep database details private.
			}
			throw fault(503, "INTERNAL_ERROR", "Database not ready");
		});
		statusRoute(api, {
			pool,
			migrations: files,
			llm: options.llm,
			pdf,
			...status,
		});
	});
	return app;
}
