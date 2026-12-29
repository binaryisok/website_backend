# OpenTelemetry wiring

All services send OTLP (http/protobuf) to the collector configured in `collector-config.yaml`.
The collector forwards traces to `OTELCOL_TRACES_ENDPOINT` (Jaeger in the compose observability
profile) and exposes metrics on `:8889` for Prometheus. The dashboards in `../dashboards` only work
if services follow the [metric contract](#metric-contract) below.

```
browser ─┐                                    ┌─> pdf_katex (Node)
         ├─> website_frontend (Next.js) ─┐    │
Android ─┘   (SSR / route handlers)      └─> website_backend (Fastify) ─> llm_orchestration (FastAPI) ─> LLM providers
   └──────────── direct API + tutor WebSocket ──┘
```

The three hops that carry one `request_id` are **Next.js (or the Android app) → Fastify → FastAPI**.
`pdf_katex` and the job workers receive the same id the same way Fastify passes it to FastAPI.

## Common settings

Every app container gets `env/shared.env` (see `../compose/.env.example`):

| Variable | Value |
|---|---|
| `OTEL_EXPORTER_OTLP_ENDPOINT` | `http://otel-collector:4318` |
| `OTEL_EXPORTER_OTLP_PROTOCOL` | `http/protobuf` |
| `OTEL_SEMCONV_STABILITY_OPT_IN` | `http` (emit the stable `http.server.request.duration` in seconds; dashboards query nothing else) |
| `OTEL_PROPAGATORS` | `tracecontext,baggage` |
| `OTEL_TRACES_SAMPLER` / `_ARG` | `parentbased_traceidratio` / `1` locally, `0.1` to start in production |

`service.name` is hard-coded in each service's telemetry bootstrap, not read from env, because the
dashboards filter on it: `website_frontend`, `website_backend`, `llm_orchestration`, `pdf_katex`,
`android_app`. Set `service.version` to the git SHA the image was built from.

In Prometheus, `service.name` arrives as the `service_name` label (and as `job`),
`deployment.environment.name` as `deployment_environment_name`. Other resource attributes stay on
`target_info` so restarts do not fork series.

## request_id rules

The contract (`contracts/openapi.yaml`) says: `request_id` in the error envelope equals the
`X-Request-Id` response header; clients may send their own UUID, otherwise the server assigns one.
To make that id findable in every service:

1. **Edge accepts or mints.** The first service that receives a request (Next.js for SSR, Fastify for
   browser and Android API calls) uses the inbound `X-Request-Id` only if it is a UUID, otherwise it
   generates a UUIDv4. Anything else is replaced, never echoed (log injection).
2. **Forward explicitly.** Every internal outbound call (Next.js → Fastify, Fastify → FastAPI,
   Fastify → pdf_katex) sets `X-Request-Id` to the current id. `traceparent` is injected
   automatically by the HTTP client instrumentation. Calls to third parties (LLM providers,
   Supabase) do not get `X-Request-Id`.
3. **Record it on the server span** as `app.request_id`, and on every log line as `request_id`
   next to `trace_id` and `span_id`. Searching Jaeger by tag `app.request_id=<id>` then finds the
   whole chain; the trace id links the spans, the request id links what support gets from a user.
4. **Echo it.** Each service sets the `X-Request-Id` response header and puts the same value in the
   error envelope. Downstream services receive the edge's id, so a 502 from Fastify and the 500 from
   FastAPI behind it carry the same `request_id`.
5. **Not in baggage, not in metrics.** Baggage is propagated to third-party hosts by the auto
   instrumentations; request ids on metrics would create one series per request.
6. **Tutor WebSocket.** The upgrade request gets a request id like any HTTP call (store it as the
   connection id). Each client frame that triggers work (`text`, `audio_utterance`, `hint_request`,
   ...) gets a fresh UUIDv4 request id, forwarded to FastAPI as `X-Request-Id`, recorded with
   `tutor.client_message_id` and `tutor.connection_request_id`, and returned in any `error` frame's
   `error.request_id`.
7. **Jobs.** When a POST creates a job, store the request id and the `traceparent` on the job row.
   The worker logs both `job_id` and the stored `request_id`, sends it as `X-Request-Id` on its own
   internal calls, and starts its span with a *link* to the stored trace context (not as a child: the
   creating trace ended long ago).

Sampling: `parentbased_traceidratio` lets a caller's `traceparent` force sampling. If public clients
abuse that, switch only `website_backend` to `traceidratio`; the trace id is still continued, so the
chain stays connected, but the backend makes its own sampling decision.

## FastAPI (llm_orchestration)

Packages: `opentelemetry-sdk`, `opentelemetry-exporter-otlp-proto-http`,
`opentelemetry-instrumentation-fastapi`, `opentelemetry-instrumentation-httpx`,
`opentelemetry-instrumentation-asyncpg` (or `-sqlalchemy`), `opentelemetry-instrumentation-redis`.

```python
# app/telemetry.py
import logging, re, uuid, contextvars
from opentelemetry import metrics, trace
from opentelemetry.exporter.otlp.proto.http.metric_exporter import OTLPMetricExporter
from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter
from opentelemetry.instrumentation.fastapi import FastAPIInstrumentor
from opentelemetry.instrumentation.httpx import HTTPXClientInstrumentor
from opentelemetry.sdk.metrics import MeterProvider
from opentelemetry.sdk.metrics.export import PeriodicExportingMetricReader
from opentelemetry.sdk.resources import Resource
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import BatchSpanProcessor

request_id_var: contextvars.ContextVar[str | None] = contextvars.ContextVar("request_id", default=None)
_UUID = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", re.I)

def setup(app, version: str) -> None:
    # Resource.create() also reads OTEL_RESOURCE_ATTRIBUTES; the sampler and endpoint come from env.
    resource = Resource.create({"service.name": "llm_orchestration", "service.version": version})
    tp = TracerProvider(resource=resource)
    tp.add_span_processor(BatchSpanProcessor(OTLPSpanExporter()))
    trace.set_tracer_provider(tp)
    metrics.set_meter_provider(MeterProvider(resource=resource,
        metric_readers=[PeriodicExportingMetricReader(OTLPMetricExporter())]))
    app.add_middleware(RequestIdMiddleware)
    # instrument_app wraps the whole middleware stack, so the server span is already
    # current when RequestIdMiddleware runs.
    FastAPIInstrumentor.instrument_app(app, excluded_urls="healthz")
    HTTPXClientInstrumentor().instrument()

class RequestIdMiddleware:
    """Pure ASGI (BaseHTTPMiddleware buffers and breaks SSE)."""
    def __init__(self, app): self.app = app
    async def __call__(self, scope, receive, send):
        if scope["type"] not in ("http", "websocket"):
            return await self.app(scope, receive, send)
        raw = dict(scope["headers"]).get(b"x-request-id", b"").decode("latin-1")
        rid = raw.lower() if _UUID.match(raw) else str(uuid.uuid4())
        token = request_id_var.set(rid)
        trace.get_current_span().set_attribute("app.request_id", rid)
        async def send_with_id(message):
            if message["type"] == "http.response.start":
                message["headers"] = [*message.get("headers", []), (b"x-request-id", rid.encode())]
            await send(message)
        try:
            await self.app(scope, receive, send_with_id)
        finally:
            request_id_var.reset(token)

class LogContext(logging.Filter):
    """Add request_id/trace_id/span_id to every record; include them in your JSON formatter."""
    def filter(self, record):
        ctx = trace.get_current_span().get_span_context()
        record.request_id = request_id_var.get()
        record.trace_id = format(ctx.trace_id, "032x") if ctx.is_valid else None
        record.span_id = format(ctx.span_id, "016x") if ctx.is_valid else None
        return True
```

The error handler builds the envelope with `request_id=request_id_var.get()`. Workers started by
uvicorn `--workers` import the app per process, so module-level `setup()` is fine; with gunicorn
`--preload`, call `setup()` in a `post_fork` hook instead. Model spend (see contract):

```python
meter = metrics.get_meter("llm_orchestration")
llm_cost = meter.create_counter("llm.cost.usd", unit="{USD}", description="Estimated model spend")
llm_tokens = meter.create_counter("llm.tokens", unit="{token}")

def record_usage(user_id, model, plan, feature, input_tokens, output_tokens, usd):
    attrs = {"user.id": user_id, "gen_ai.request.model": model, "app.plan": plan, "app.feature": feature}
    llm_cost.add(usd, attrs)
    llm_tokens.add(input_tokens, {**attrs, "gen_ai.token.type": "input"})
    llm_tokens.add(output_tokens, {**attrs, "gen_ai.token.type": "output"})
```

`user_id`, `plan` and `feature` come from the backend on each internal call (headers or body);
FastAPI never sees the user's JWT.

## Fastify (website_backend, and pdf_katex the same way)

Packages: `@opentelemetry/sdk-node`, `@opentelemetry/api`, `@opentelemetry/core`,
`@opentelemetry/exporter-trace-otlp-proto`, `@opentelemetry/exporter-metrics-otlp-proto`,
`@opentelemetry/sdk-metrics`, `@opentelemetry/instrumentation-http`,
`@opentelemetry/instrumentation-undici`, `@opentelemetry/instrumentation-pg`,
`@opentelemetry/instrumentation-ioredis`, `@opentelemetry/instrumentation-runtime-node`,
`@fastify/otel`.

```ts
// src/telemetry.ts — loaded before the app: node --import ./dist/telemetry.js dist/server.js
// ESM services: also call module.register('@opentelemetry/instrumentation/hook.mjs', import.meta.url) first.
import { NodeSDK } from '@opentelemetry/sdk-node';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-proto';
import { OTLPMetricExporter } from '@opentelemetry/exporter-metrics-otlp-proto';
import { PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics';
import { HttpInstrumentation } from '@opentelemetry/instrumentation-http';
import { UndiciInstrumentation } from '@opentelemetry/instrumentation-undici';
import { PgInstrumentation } from '@opentelemetry/instrumentation-pg';
import { IORedisInstrumentation } from '@opentelemetry/instrumentation-ioredis';
import { RuntimeNodeInstrumentation } from '@opentelemetry/instrumentation-runtime-node';
import FastifyOtelInstrumentation from '@fastify/otel';

export const fastifyOtel = new FastifyOtelInstrumentation({ registerOnInitialization: true });
const sdk = new NodeSDK({
  resource: resourceFromAttributes({ 'service.name': 'website_backend', 'service.version': process.env.GIT_SHA ?? 'dev' }),
  traceExporter: new OTLPTraceExporter(),
  metricReader: new PeriodicExportingMetricReader({ exporter: new OTLPMetricExporter() }),
  instrumentations: [
    new HttpInstrumentation({ ignoreIncomingRequestHook: (req) => req.url === '/v1/healthz' }),
    new UndiciInstrumentation(), new PgInstrumentation(), new IORedisInstrumentation(),
    new RuntimeNodeInstrumentation(), fastifyOtel,
  ],
});
sdk.start();
process.once('SIGTERM', () => { void sdk.shutdown(); });
```

```ts
// src/app.ts
import Fastify from 'fastify';
import { randomUUID } from 'node:crypto';
import { context, trace } from '@opentelemetry/api';
import { getRPCMetadata, RPCType } from '@opentelemetry/core';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const app = Fastify({
  requestIdHeader: false,                       // validate ourselves instead of trusting the header
  genReqId: (req) => {
    const h = req.headers['x-request-id'];
    return typeof h === 'string' && UUID.test(h) ? h.toLowerCase() : randomUUID();
  },
  requestIdLogLabel: 'request_id',
  logger: {
    mixin() {
      const sc = trace.getActiveSpan()?.spanContext();
      return sc ? { trace_id: sc.traceId, span_id: sc.spanId } : {};
    },
  },
});

app.addHook('onRequest', async (req, reply) => {
  reply.header('x-request-id', req.id);
  const md = getRPCMetadata(context.active());
  if (md?.type === RPCType.HTTP) {
    md.span.setAttribute('app.request_id', req.id);   // the http server span
    // Feeds http.route into http.server.request.duration (same mechanism the Express
    // instrumentation uses). Without it the per-route panels are empty.
    if (req.routeOptions.url) md.route = req.routeOptions.url;
  }
});

app.setErrorHandler((err, req, reply) => {
  // map err to the closed ErrorCode enum ...
  reply.status(500).send({ code: 'internal_error', message: 'Internal error', details: {}, request_id: req.id });
});

// Internal clients take the id explicitly; traceparent is added by the undici instrumentation.
export function orchestrationHeaders(requestId: string): Record<string, string> {
  return { 'x-request-id': requestId, authorization: `Bearer ${process.env.LLM_ORCHESTRATION_TOKEN}` };
}
```

Fastify route templates look like `/v1/questions/:question_id`; FastAPI's look like
`/questions/{question_id}`. The dashboards group by whatever string the service reports.

Tutor socket metrics, emitted by the WebSocket handler:

```ts
import { metrics } from '@opentelemetry/api';
const meter = metrics.getMeter('website_backend');
export const wsOpen = meter.createUpDownCounter('tutor.ws.connections', { unit: '{connection}' });
export const wsCloses = meter.createCounter('tutor.ws.closes', { unit: '{close}' });
export const wsResumes = meter.createCounter('tutor.ws.resumes', { unit: '{resume}' });
export const firstToken = meter.createHistogram('tutor.turn.first_token', { unit: 's',
  advice: { explicitBucketBoundaries: [0.25, 0.5, 1, 2, 3, 5, 8, 13, 20, 30] } });
// on open: wsOpen.add(1); on close: wsOpen.add(-1); wsCloses.add(1, { 'ws.close_code': code, 'ws.error_code': wsCode ?? '' });
// on resume: wsResumes.add(1, { outcome: replayed ? 'resumed' : 'unavailable' });
```

Graceful drain on SIGTERM (needed by `../runbooks/deploy.md`): stop accepting upgrades, fail
`/v1/healthz` with 503 so the proxy stops routing, send each socket close code `1012` (service restart)
within `TUTOR_WS_DRAIN_TIMEOUT_SECONDS`, then `sdk.shutdown()` to flush telemetry.

## Next.js (website_frontend)

Next.js creates its own spans once a tracer provider is registered. Use the same Node SDK as Fastify
in the Node runtime only:

```ts
// instrumentation.ts
export async function register() {
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    await import('./instrumentation.node');   // NodeSDK as in telemetry.ts above, with
  }                                           // service.name 'website_frontend', no pg/ioredis
}
```

Request id at the edge (`proxy.ts` on Next.js 16, `middleware.ts` on 15):

```ts
import { NextResponse, type NextRequest } from 'next/server';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function proxy(req: NextRequest) {            // `middleware` on Next.js 15
  const inbound = req.headers.get('x-request-id');
  const rid = inbound && UUID.test(inbound) ? inbound.toLowerCase() : crypto.randomUUID();
  const headers = new Headers(req.headers);
  headers.set('x-request-id', rid);                  // visible to server components and route handlers
  const res = NextResponse.next({ request: { headers } });
  res.headers.set('x-request-id', rid);
  return res;
}
```

Server-side calls to the backend forward it:

```ts
import { headers } from 'next/headers';
export async function api(path: string, init: RequestInit = {}) {
  const rid = (await headers()).get('x-request-id') ?? crypto.randomUUID();
  return fetch(`${process.env.API_INTERNAL_BASE_URL}${path}`, {
    ...init, headers: { ...init.headers, 'x-request-id': rid },
  });
}
```

Browser-side calls go straight to the backend, which mints the id; show `request_id` from the error
envelope in error UI so users can quote it. The Node HTTP metric on the frontend has no `http.route`
(Next.js does not feed it), so frontend rows on the HTTP dashboard are per service only; Next.js
puts the route on spans as `next.route`.

## Kotlin (Android app)

The Android app is the first hop for its own calls. The generated client (`contracts/gen-kotlin.sh`,
`jvm-okhttp4`) accepts an `OkHttpClient`, so both pieces go there.

```kotlin
// X-Request-Id on every call; keep it for the "report a problem" screen.
class RequestIdInterceptor : Interceptor {
    override fun intercept(chain: Interceptor.Chain): Response {
        val rid = chain.request().header("X-Request-Id") ?: UUID.randomUUID().toString()
        val response = chain.proceed(chain.request().newBuilder().header("X-Request-Id", rid).build())
        Log.d("api", "${chain.request().method} ${chain.request().url.encodedPath} ${response.code} request_id=$rid")
        return response
    }
}

// Tracing (io.opentelemetry BOM + io.opentelemetry.instrumentation:opentelemetry-okhttp-3.0):
val otel = OpenTelemetrySdk.builder()
    .setTracerProvider(SdkTracerProvider.builder()
        .setResource(Resource.getDefault().merge(Resource.create(Attributes.of(
            ServiceAttributes.SERVICE_NAME, "android_app",
            ServiceAttributes.SERVICE_VERSION, BuildConfig.VERSION_NAME))))
        .setSampler(Sampler.traceIdRatioBased(0.05))
        .addSpanProcessor(BatchSpanProcessor.builder(clientSpanExporter).build())
        .build())
    .setPropagators(ContextPropagators.create(W3CTraceContextPropagator.getInstance()))
    .build()

val okHttp = OkHttpClient.Builder().addInterceptor(RequestIdInterceptor()).build()
val callFactory: Call.Factory = OkHttpTelemetry.builder(otel).build().newCallFactory(okHttp)
```

- `clientSpanExporter` must point at a public, authenticated OTLP ingest, never at the internal
  collector. Until one exists, use a no-op exporter: the app still sends `traceparent`, so backend
  traces carry the app's trace id and the request id still links everything.
- The tutor WebSocket is not covered by the `Call.Factory` wrapper. Set `X-Request-Id` (and, if
  wanted, `traceparent`) on the upgrade `Request` yourself.
- When an error envelope arrives, log and surface `request_id` from the body, which equals the header.

## Metric contract

Names are OTel instrument names; the Prometheus names are what the collector exposes and what the
dashboards query (checked against collector `0.167.0`). Every series also carries `service_name`,
`deployment_environment_name`, `job` and `instance`.

| Instrument (unit) | Prometheus | Attributes | Emitted by | Dashboard |
|---|---|---|---|---|
| `http.server.request.duration` (s) | `http_server_request_duration_seconds_*` | `http.route`, `http.request.method`, `http.response.status_code` | all HTTP services (instrumentation) | HTTP |
| `http.client.request.duration` (s) | `http_client_request_duration_seconds_*` | `server.address`, `http.response.status_code` | undici / httpx instrumentation | Tutor |
| `jobs.queue.depth` ({job}, gauge) | `jobs_queue_depth` | `job.kind`, `job.state` (waiting, active, delayed) | each queue's owner | Jobs |
| `jobs.queue.oldest_age` (s, gauge) | `jobs_queue_oldest_age_seconds` | `job.kind` | each queue's owner | Jobs |
| `jobs.completed` ({job}) | `jobs_completed_total` | `job.kind`, `job.status` (succeeded, failed, canceled) | workers | Jobs |
| `jobs.duration` (s) | `jobs_duration_seconds_*` | `job.kind`, `job.status` | workers | Jobs |
| `llm.cost.usd` ({USD}) | `llm_cost_usd_total` | `user.id`, `gen_ai.request.model`, `app.plan`, `app.feature` | llm_orchestration | Spend |
| `llm.tokens` ({token}) | `llm_tokens_total` | as above + `gen_ai.token.type` (input, output) | llm_orchestration | Spend |
| `tutor.ws.connections` ({connection}, up-down) | `tutor_ws_connections` | none | website_backend | Tutor |
| `tutor.ws.closes` ({close}) | `tutor_ws_closes_total` | `ws.close_code`, `ws.error_code` (WsErrorCode or empty) | website_backend | Tutor |
| `tutor.ws.resumes` ({resume}) | `tutor_ws_resumes_total` | `outcome` (resumed, unavailable) | website_backend | Tutor |
| `tutor.turn.first_token` (s) | `tutor_turn_first_token_seconds_*` | none | website_backend | Tutor |
| runtime-node event loop | `nodejs_eventloop_delay_p99_seconds` | none | Node services | Tutor |

Rules:

- `job.kind` uses the `JobKind` enum from the contract (`pdf.export`, `lesson.generate`, ...).
- Queue gauges describe the shared queue, so every replica reports the same number; dashboards take
  `max`. Report them from an observable gauge whose callback reads a value cached by a background
  poll (do not hit Redis inside the callback).
- `user.id` (the Supabase `sub`) is allowed on `llm.*` only. That is one series per active user per
  model, which is fine into the tens of thousands of users; past that, move per-user spend to a
  Postgres ledger and keep only `app.plan` on the metric.
- Never put request ids, job ids, session ids or raw URLs on metrics.

## Check that it works

```sh
cd compose && docker compose --profile observability up -d --wait
# Metric names as Prometheus will see them:
docker compose exec prometheus wget -qO- http://otel-collector:8889/metrics | grep -E '^(http_server|jobs_|llm_|tutor_)' | head
# A request that reaches llm_orchestration (a tutor message), then search Jaeger
# (http://127.0.0.1:16686) for tag app.request_id=<id>:
RID=$(uuidgen)
curl -s -X POST -H "X-Request-Id: $RID" -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d "{\"client_message_id\":\"$(uuidgen)\",\"parts\":[{\"type\":\"text\",\"text\":\"ping\"}]}" \
  "http://127.0.0.1:8080/v1/tutor/sessions/$SESSION_ID/messages" -D - -o /dev/null | grep -i x-request-id
```

A good result: one trace containing `website_backend` and `llm_orchestration` spans, all with the
same `app.request_id`, and the same id in both services' logs (`docker compose logs | grep <id>`).
