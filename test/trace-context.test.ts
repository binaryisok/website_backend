import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingHttpHeaders } from "node:http";
import { test } from "node:test";
import {
	InMemorySpanExporter,
	SimpleSpanProcessor,
	TracerProvider,
} from "@opentelemetry/sdk-trace";
import { Pool } from "pg";
import WebSocket, { WebSocketServer } from "ws";
import { buildApp } from "../src/app.js";
import { migrate } from "../src/db.js";
import {
	storedTrace,
	traceContext,
	traceHeaders,
} from "../src/trace-context.js";
import { processOne } from "../src/workers/jobs.js";

const json = (line: string) => {
	try {
		return JSON.parse(line);
	} catch {
		return {};
	}
};
const hex = (bytes: number) => randomBytes(bytes).toString("hex");
const header = /^00-([0-9a-f]{32})-([0-9a-f]{16})-0[01]$/;
const parts = (value: unknown) => {
	assert.equal(typeof value, "string");
	const match = header.exec(value as string);
	assert(match, `not a traceparent: ${value}`);
	return {
		trace: match[1],
		span: match[2],
		flags: (value as string).slice(-2),
	};
};

test("trace context keeps a valid inbound trace and replaces anything else", () => {
	const trace = hex(16),
		span = hex(8);
	const kept = traceContext({
		traceparent: `00-${trace}-${span}-00`,
		tracestate: "vendor=a,other=b",
	});
	assert.equal(kept.trace_id, trace);
	const sent = parts(kept.traceparent);
	assert.equal(sent.trace, trace);
	assert.notEqual(sent.span, span);
	assert.equal(sent.flags, "00");
	assert.deepEqual(traceHeaders(kept), {
		traceparent: kept.traceparent,
		tracestate: "vendor=a,other=b",
	});
	for (const bad of [
		undefined,
		"",
		"garbage",
		`00-${"0".repeat(32)}-${span}-01`,
		`00-${trace}-${"0".repeat(16)}-01`,
		`ff-${trace}-${span}-01`,
		`00-${trace.toUpperCase()}-${span}-01`,
		`00-${trace}-${span}-01-extra`,
	]) {
		const fresh = traceContext({ traceparent: bad, tracestate: "vendor=a" });
		assert.notEqual(fresh.trace_id, trace);
		assert.equal(parts(fresh.traceparent).flags, "01");
		assert.equal(fresh.tracestate, undefined, "tracestate needs a parent");
		assert.notEqual(traceContext({}).trace_id, fresh.trace_id);
	}
	assert.deepEqual(traceHeaders(undefined), {});
	assert.equal(storedTrace(null), undefined);
	assert.equal(storedTrace("00-x"), undefined);
	assert.equal(storedTrace(kept.traceparent)?.trace_id, trace);
});

test("traceparent reaches internal calls from HTTP, the tutor socket and jobs", {
	timeout: 20000,
}, async (t) => {
	const pool = new Pool({ connectionString: process.env.DATABASE_URL });
	await migrate(pool);
	const seen: { url: string; headers: IncomingHttpHeaders }[] = [];
	const renders = new Map<string, string>();
	const upstream = createServer(async (req, res) => {
		for await (const _ of req);
		seen.push({ url: req.url ?? "", headers: req.headers });
		if (req.url === "/internal/v1/usage") {
			res.end(
				JSON.stringify({
					requests: 0,
					tokens: 0,
					request_limit: 60,
					token_limit: 1000,
					resets_at: Math.ceil(Date.now() / 60000) * 60,
				}),
			);
			return;
		}
		if (req.url === "/v1/renders") {
			const id = randomUUID();
			renders.set(id, req.headers["idempotency-key"] as string);
			res
				.writeHead(202)
				.end(JSON.stringify({ id, kind: "render", status: "queued" }));
			return;
		}
		const id = req.url?.split("/")[3] ?? "";
		res.end(
			req.headers.accept === "application/pdf"
				? "%PDF-1.7"
				: JSON.stringify({ id, kind: "render", status: "succeeded" }),
		);
	});
	const tutor = new WebSocketServer({
		server: upstream,
		path: "/internal/v2/tutor",
	});
	tutor.on("connection", (ws, req) => {
		seen.push({ url: req.url ?? "", headers: req.headers });
		ws.on("message", (raw) => {
			const data = JSON.parse(raw.toString());
			if (data.type === "auth")
				return ws.send(JSON.stringify({ type: "ready", version: 2 }));
			const frame = { client_message_id: data.client_message_id };
			ws.send(
				JSON.stringify({ ...frame, event_id: 1, type: "delta", data: "4" }),
			);
			ws.send(
				JSON.stringify({ ...frame, event_id: 2, type: "done", data: "" }),
			);
		});
	});
	upstream.listen(0, "127.0.0.1");
	await once(upstream, "listening");
	const address = upstream.address();
	assert(address && typeof address !== "string");
	const url = `http://127.0.0.1:${address.port}`;
	const llm = { url, secret: hex(32) };
	const pdf = { url, secret: hex(32), bearer: hex(32) };
	const exporter = new InMemorySpanExporter();
	const provider = new TracerProvider({
		spanProcessors: [new SimpleSpanProcessor({ exporter })],
	});
	const plain = buildApp({ pool, secret: hex(32), llm });
	const traced = buildApp({
		pool,
		secret: hex(32),
		llm,
		tracer: provider.getTracer("test"),
	});
	const logs: string[] = [];
	const info = console.info;
	console.info = (line: unknown) => logs.push(String(line));
	t.after(async () => {
		console.info = info;
		await plain.close();
		await traced.close();
		tutor.close();
		upstream.close();
		await provider.shutdown();
		await pool.end();
	});
	async function signIn(app: typeof plain) {
		const payload = {
			email: `${randomUUID()}@example.org`,
			password: randomUUID(),
		};
		await app.inject({
			method: "POST",
			url: "/v1/auth/register",
			payload: { ...payload, age_attested: true, client_surface: "web" },
		});
		const login = await app.inject({
			method: "POST",
			url: "/v1/auth/login",
			payload,
		});
		return login.json().access_token as string;
	}
	const token = await signIn(plain);
	const last = (path: string) => {
		const hit = [...seen].reverse().find((s) => s.url.startsWith(path));
		assert(hit, `no call to ${path}`);
		return hit.headers;
	};

	await t.test("HTTP request without the tracer", async () => {
		const trace = hex(16),
			span = hex(8);
		const rid = randomUUID();
		const res = await plain.inject({
			url: "/v1/usage",
			headers: {
				authorization: `Bearer ${token}`,
				"x-request-id": rid,
				traceparent: `00-${trace}-${span}-01`,
				tracestate: "vendor=a",
			},
		});
		assert.equal(res.statusCode, 200);
		const sent = last("/internal/v1/usage");
		assert.equal(sent["x-request-id"], rid);
		assert.equal(parts(sent.traceparent).trace, trace);
		assert.notEqual(parts(sent.traceparent).span, span);
		assert.equal(sent.tracestate, "vendor=a");
		const line = logs
			.map(json)
			.find((l) => l.request_id === rid && l.route === "/v1/usage");
		assert.equal(line?.trace_id, trace);

		await plain.inject({
			url: "/v1/usage",
			headers: { authorization: `Bearer ${token}`, traceparent: "bogus" },
		});
		const fresh = parts(last("/internal/v1/usage").traceparent);
		assert.notEqual(fresh.trace, trace);
		assert.equal(fresh.flags, "01");
		assert.equal(last("/internal/v1/usage").tracestate, undefined);
	});

	await t.test(
		"HTTP request with the tracer: the server span is the parent",
		async () => {
			const traceToken = await signIn(traced);
			const trace = hex(16);
			await traced.inject({
				url: "/v1/usage",
				headers: {
					authorization: `Bearer ${traceToken}`,
					traceparent: `00-${trace}-${hex(8)}-01`,
				},
			});
			const sent = parts(last("/internal/v1/usage").traceparent);
			const span = exporter
				.getFinishedSpans()
				.find((s) => s.name === "GET /v1/usage");
			assert(span);
			assert.equal(span.spanContext().traceId, trace);
			assert.equal(sent.trace, trace);
			assert.equal(sent.span, span.spanContext().spanId);
		},
	);

	await t.test("tutor socket upgrade and its usage check", async () => {
		const trace = hex(16);
		const base = await plain.listen({ port: 0, host: "127.0.0.1" });
		const ws = new WebSocket(new URL("/v1/tutor", base), {
			headers: { traceparent: `00-${trace}-${hex(8)}-01` },
		});
		await once(ws, "open");
		const frames: Record<string, unknown>[] = [];
		const done = new Promise<void>((resolve) =>
			ws.on("message", (raw) => {
				const frame = JSON.parse(raw.toString());
				frames.push(frame);
				if (frame.type === "ready")
					ws.send(
						JSON.stringify({
							type: "text",
							client_message_id: "t1",
							text: "2+2",
						}),
					);
				if (frame.type === "done" || frame.type === "error") resolve();
			}),
		);
		ws.send(
			JSON.stringify({
				type: "auth",
				access_token: token,
				conversation_id: randomUUID(),
			}),
		);
		await done;
		ws.close();
		assert.equal(frames.at(-1)?.type, "done");
		assert.equal(parts(last("/internal/v1/usage").traceparent).trace, trace);
		assert.equal(parts(last("/internal/v2/tutor").traceparent).trace, trace);
		const upgrade = logs
			.map(json)
			.find((l) => l.route === "/v1/tutor" && l.status === 101);
		assert.equal(upgrade?.trace_id, trace);
	});

	await t.test(
		"a PDF job carries the creating request's traceparent",
		async () => {
			const traceparent = `00-${hex(16)}-${hex(8)}-01`;
			const created = await plain.inject({
				method: "POST",
				url: "/v1/pdfs",
				headers: {
					authorization: `Bearer ${token}`,
					"idempotency-key": randomUUID(),
					traceparent,
				},
				payload: { html: "<p>x</p>" },
			});
			assert.equal(created.statusCode, 202);
			const job = created.json().id as string;
			const stored = await pool.query(
				"SELECT traceparent FROM job_queue WHERE job_id=$1",
				[job],
			);
			const forwarded = stored.rows[0].traceparent as string;
			assert.equal(parts(forwarded).trace, parts(traceparent).trace);
			await assert.rejects(
				pool.query("UPDATE job_queue SET traceparent='bad' WHERE job_id=$1", [
					job,
				]),
				/job_queue_traceparent_check/,
			);
			for (let i = 0; i < 20; i++) {
				const { rows } = await pool.query(
					"SELECT status FROM jobs WHERE id=$1",
					[job],
				);
				if (rows[0].status === "succeeded") break;
				await processOne(pool, { pdf });
			}
			const calls = seen.filter(
				(s) =>
					s.url.startsWith("/v1/renders") &&
					(s.headers["idempotency-key"] === job ||
						[...renders].some(
							([id, key]) => key === job && s.url.includes(id),
						)),
			);
			assert(calls.length >= 3, "POST, status GET and PDF GET");
			for (const call of calls)
				assert.equal(call.headers.traceparent, forwarded);
			const line = logs
				.map(json)
				.find((l) => l.job_id === job && l.status === "succeeded");
			assert.equal(line?.trace_id, parts(traceparent).trace);
		},
	);
});
