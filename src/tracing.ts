import {
	defaultTextMapGetter,
	ROOT_CONTEXT,
	type Span,
	SpanKind,
	SpanStatusCode,
	type Tracer,
} from "@opentelemetry/api";
import { W3CTraceContextPropagator } from "@opentelemetry/core";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import {
	defaultResource,
	envDetector,
	detectResources,
	resourceFromAttributes,
} from "@opentelemetry/resources";
import {
	AlwaysOffSampler,
	AlwaysOnSampler,
	BatchSpanProcessor,
	ParentBasedSampler,
	type Sampler,
	TraceIdRatioBasedSampler,
	TracerProvider,
} from "@opentelemetry/sdk-trace";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { traceContext } from "./trace-context.js";

type Env = Record<string, string | undefined>;

// The dashboards and the collector filter on this name (deploy/lane/otel/README.md).
const SERVICE_NAME = "website_backend";

function flag(env: Env) {
	const value = env.OTEL_TRACES_ENABLED ?? "";
	if (value !== "" && value !== "true" && value !== "false")
		throw Error("OTEL_TRACES_ENABLED must be true or false");
	return value === "true" && env.OTEL_SDK_DISABLED !== "true";
}

function ratio(env: Env) {
	const raw = env.OTEL_TRACES_SAMPLER_ARG ?? "";
	if (raw === "") return 1;
	const value = Number(raw);
	if (!Number.isFinite(value) || value < 0 || value > 1)
		throw Error("OTEL_TRACES_SAMPLER_ARG must be a number from 0 to 1");
	return value;
}

// The OTel specification's sampler variables. The SDK no longer reads them itself.
export function sampler(env: Env): Sampler {
	const name = env.OTEL_TRACES_SAMPLER || "parentbased_always_on";
	const root: Record<string, () => Sampler> = {
		always_on: () => new AlwaysOnSampler(),
		always_off: () => new AlwaysOffSampler(),
		traceidratio: () => new TraceIdRatioBasedSampler(ratio(env)),
	};
	const base = name.replace(/^parentbased_/, "");
	if (!(base in root))
		throw Error(`OTEL_TRACES_SAMPLER ${JSON.stringify(name)} is not supported`);
	return name.startsWith("parentbased_")
		? new ParentBasedSampler({ root: root[base]() })
		: root[base]();
}

// Returns undefined unless OTEL_TRACES_ENABLED=true. The OTLP/HTTP exporter
// reads OTEL_EXPORTER_OTLP_TRACES_ENDPOINT or OTEL_EXPORTER_OTLP_ENDPOINT,
// headers and timeout from the process environment.
export function startTracing(env: Env = process.env) {
	if (!flag(env)) return;
	const resource = defaultResource()
		.merge(detectResources({ detectors: [envDetector] }))
		.merge(resourceFromAttributes({ "service.name": SERVICE_NAME }));
	const provider = new TracerProvider({
		resource,
		sampler: sampler(env),
		spanProcessors: [
			new BatchSpanProcessor({ exporter: new OTLPTraceExporter() }),
		],
	});
	return { provider, tracer: provider.getTracer(SERVICE_NAME) };
}

// One SERVER span per HTTP request, named by method and route template.
// Attributes carry no path, query, body, account or email. Tutor socket
// upgrades are handled on the raw server and do not reach these hooks.
export function tracing(app: FastifyInstance, tracer: Tracer) {
	const propagator = new W3CTraceContextPropagator();
	const spans = new WeakMap<FastifyRequest, Span>();
	function end(req: FastifyRequest, status?: number) {
		const span = spans.get(req);
		if (!span) return;
		spans.delete(req);
		if (status === undefined) {
			span.setAttribute("error.type", "aborted");
		} else {
			span.setAttribute("http.response.status_code", status);
			if (req.errorCode) span.setAttribute("app.error_code", req.errorCode);
			if (status >= 500) {
				span.setAttribute("error.type", String(status));
				span.setStatus({ code: SpanStatusCode.ERROR });
			}
		}
		span.end();
	}
	app.addHook("onRequest", async (req) => {
		const route = req.routeOptions.url;
		const parent = propagator.extract(
			ROOT_CONTEXT,
			req.headers,
			defaultTextMapGetter,
		);
		const span = tracer.startSpan(
			route ? `${req.method} ${route}` : req.method,
			{
				kind: SpanKind.SERVER,
				attributes: {
					"http.request.method": req.method,
					"url.scheme": req.protocol,
					"app.request_id": req.id,
					...(route ? { "http.route": route } : {}),
				},
			},
			parent,
		);
		spans.set(req, span);
		req.trace = traceContext(req.headers, span.spanContext());
	});
	app.addHook("onResponse", async (req, reply) => end(req, reply.statusCode));
	app.addHook("onRequestAbort", async (req) => end(req));
}
