import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { randomBytes, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { createInterface } from "node:readline";
import { Pool } from "pg";
import { buildApp } from "../src/app.js";
import { migrate } from "../src/db.js";
import { sampler, startTracing } from "../src/tracing.js";

type Value = { stringValue?: string; intValue?: number | string };
type OtlpSpan = {
	traceId: string;
	spanId: string;
	parentSpanId?: string;
	name: string;
	kind: number;
	status?: { code?: number };
	attributes: { key: string; value: Value }[];
};
type Export = {
	resourceSpans: {
		resource: { attributes: { key: string; value: Value }[] };
		scopeSpans: { spans: OtlpSpan[] }[];
	}[];
};

// A local OTLP/HTTP JSON receiver, standing in for the collector on :4318.
async function receiver() {
	const bodies: { type?: string; path?: string; body: Export }[] = [];
	const server = createServer(async (req: IncomingMessage, res) => {
		let text = "";
		for await (const chunk of req) text += chunk;
		bodies.push({
			type: req.headers["content-type"],
			path: req.url,
			body: JSON.parse(text),
		});
		res.writeHead(200, { "content-type": "application/json" }).end("{}");
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const port = (server.address() as AddressInfo).port;
	const raw = () => JSON.stringify(bodies.map((b) => b.body));
	const spans = () =>
		bodies.flatMap(({ body }) =>
			body.resourceSpans.flatMap((r) =>
				r.scopeSpans.flatMap((s) =>
					s.spans.map((span) => ({ span, resource: r.resource })),
				),
			),
		);
	return { server, bodies, spans, raw, url: `http://127.0.0.1:${port}` };
}

function attrs(list: { key: string; value: Value }[]) {
	return Object.fromEntries(
		list.map(({ key, value }) => [
			key,
			value.stringValue ?? Number(value.intValue),
		]),
	);
}

test("tracing is off unless OTEL_TRACES_ENABLED=true and rejects bad settings", () => {
	assert.equal(startTracing({}), undefined);
	assert.equal(startTracing({ OTEL_TRACES_ENABLED: "" }), undefined);
	assert.equal(startTracing({ OTEL_TRACES_ENABLED: "false" }), undefined);
	assert.equal(
		startTracing({ OTEL_TRACES_ENABLED: "true", OTEL_SDK_DISABLED: "true" }),
		undefined,
	);
	assert.throws(
		() => startTracing({ OTEL_TRACES_ENABLED: "1" }),
		/true or false/,
	);
	assert.throws(
		() =>
			startTracing({ OTEL_TRACES_ENABLED: "true", OTEL_TRACES_SAMPLER: "x" }),
		/not supported/,
	);
	assert.throws(
		() =>
			sampler({
				OTEL_TRACES_SAMPLER: "traceidratio",
				OTEL_TRACES_SAMPLER_ARG: "2",
			}),
		/0 to 1/,
	);
	assert.match(sampler({}).toString(), /ParentBased.*AlwaysOn/);
	assert.match(
		sampler({
			OTEL_TRACES_SAMPLER: "parentbased_traceidratio",
			OTEL_TRACES_SAMPLER_ARG: "0.1",
		}).toString(),
		/ParentBased.*TraceIdRatioBased\{0.1\}/,
	);
	const off = startTracing({
		OTEL_TRACES_ENABLED: "true",
		OTEL_TRACES_SAMPLER: "always_off",
	});
	assert.ok(off);
	assert.equal(off.tracer.startSpan("x").isRecording(), false);
});

test("an enabled app exports one OTLP server span per request", async (t) => {
	const otlp = await receiver();
	process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT = `${otlp.url}/v1/traces`;
	const telemetry = startTracing({ OTEL_TRACES_ENABLED: "true" });
	assert.ok(telemetry);
	const pool = new Pool({ connectionString: process.env.DATABASE_URL });
	const app = buildApp({
		pool,
		secret: randomUUID(),
		tracer: telemetry.tracer,
	});
	t.after(async () => {
		await app.close();
		await telemetry.provider.shutdown();
		await pool.end();
		otlp.server.close();
		delete process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT;
	});
	const traceId = randomBytes(16).toString("hex");
	const parentId = randomBytes(8).toString("hex");
	const health = await app.inject({
		url: "/v1/health",
		headers: { traceparent: `00-${traceId}-${parentId}-01` },
	});
	assert.equal(health.statusCode, 200);
	const missing = await app.inject("/unknown-private-value?email=a@b.example");
	assert.equal(missing.statusCode, 404);
	await telemetry.provider.forceFlush();

	assert.ok(otlp.bodies.length > 0, "no OTLP export arrived");
	for (const { type, path } of otlp.bodies) {
		assert.equal(path, "/v1/traces");
		assert.match(String(type), /^application\/json/);
	}
	const spans = otlp.spans();
	assert.equal(spans.length, 2);
	const [first, second] = spans;
	assert.equal(
		attrs(first.resource.attributes)["service.name"],
		"website_backend",
	);
	assert.equal(first.span.name, "GET /v1/health");
	assert.equal(first.span.kind, 2, "SPAN_KIND_SERVER");
	assert.equal(first.span.traceId, traceId);
	assert.equal(first.span.parentSpanId, parentId);
	assert.deepEqual(attrs(first.span.attributes), {
		"http.request.method": "GET",
		"http.route": "/v1/health",
		"url.scheme": "http",
		"app.request_id": health.headers["x-request-id"],
		"http.response.status_code": 200,
	});

	assert.equal(second.span.name, "GET");
	assert.notEqual(second.span.traceId, traceId);
	assert.equal(second.span.parentSpanId ?? "", "");
	const unmatched = attrs(second.span.attributes);
	assert.equal(unmatched["http.response.status_code"], 404);
	assert.equal(unmatched["app.error_code"], "NOT_FOUND");
	assert.equal(unmatched["http.route"], undefined);
	assert.doesNotMatch(otlp.raw(), /unknown-private-value|a@b\.example/);
});

test("the server exports request spans when started with the flag and flushes them on SIGTERM", {
	timeout: 15000,
}, async (t) => {
	const otlp = await receiver();
	const pool = new Pool({ connectionString: process.env.DATABASE_URL });
	await migrate(pool);
	const child = spawn(process.execPath, ["--import", "tsx", "src/server.ts"], {
		env: {
			...process.env,
			JWT_SECRET: randomUUID(),
			PORT: "0",
			OTEL_TRACES_ENABLED: "true",
			OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: `${otlp.url}/v1/traces`,
		},
		stdio: ["ignore", "pipe", "inherit"],
	});
	const exited = once(child, "exit");
	t.after(async () => {
		child.kill("SIGKILL");
		await pool.end();
		otlp.server.close();
	});
	const lines = createInterface({ input: child.stdout })[
		Symbol.asyncIterator
	]();
	let port: number | undefined;
	while (port === undefined) {
		const line = await lines.next();
		if (line.done) throw Error("Server exited early");
		port = JSON.parse(line.value).port;
	}
	const res = await fetch(`http://127.0.0.1:${port}/v1/health`);
	assert.equal(res.status, 200);
	// The batch processor waits 5 s by default, so this span leaves only on shutdown.
	assert.equal(otlp.spans().length, 0);
	child.kill("SIGTERM");
	assert.deepEqual(await exited, [0, null]);
	const spans = otlp.spans().map(({ span }) => span);
	assert.deepEqual(
		spans.map((s) => s.name),
		["GET /v1/health"],
	);
	assert.equal(
		attrs(spans[0].attributes)["app.request_id"],
		res.headers.get("x-request-id"),
	);
});
