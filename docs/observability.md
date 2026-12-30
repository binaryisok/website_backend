# Observability

This page describes how the platform is watched in production: the metrics
each service exposes, the alerts built on them, the dashboards that show
them, and the runbook section an on-call engineer opens for each alert. It
summarizes files that already exist. When this page and those files
disagree, the files are right and this page is out of date:

| What | Source of truth |
| --- | --- |
| Backend metric names and labels | [src/metrics.ts](../src/metrics.ts) |
| Scrape targets and job names | [deploy/observability/prometheus.yml](../deploy/observability/prometheus.yml) |
| Alert rules | [deploy/observability/rules/](../deploy/observability/rules/backend.yml) (`backend.yml`, `platform.yml`) |
| Alert rule tests | [deploy/observability/tests/](../deploy/observability/tests/backend.test.yml) (`promtool test rules`) |
| Dashboards | [deploy/observability/dashboards/](../deploy/observability/dashboards/platform.json) (`platform.json`, `alerts.json`) |
| Incident steps | [RUNBOOK.md](RUNBOOK.md#incidents) |

`test/observability-doc.test.ts` keeps this page in step with those files.
It fails when an alert, its severity or its `for` duration changes without
this page, when a backend metric is missing here, when a named dashboard
panel no longer exists, or when a runbook link points at a missing heading.

## Signals

The services produce three kinds of signal.

- Metrics. Prometheus scrapes `GET /metrics` on `website_backend`,
  `llm_orchestration` and `pdf_katex` every 15 seconds. All alerts and both
  dashboards use these metrics.
- Logs. The backend writes one JSON line to stdout per request and per job
  attempt. Use the logs to find the failing request after an alert fires.
- Traces. OpenTelemetry tracing is off unless `OTEL_TRACES_ENABLED=true`.
  The [README](../README.md#tracing) describes the spans and exporter
  settings. No alert depends on traces.

## Metrics

Prometheus reaches each service by its Compose service name and container
port on the stack's internal network. The scrape job name equals the
service name, and every query selects on `job`.

`/metrics` is unauthenticated on every service. Keep it off public ingress.
The release stack (`deploy/docker-compose.yml`) and the platform stack
publish the backend port, and with it `/metrics`, only on 127.0.0.1.

### website_backend

| Metric | Type | Labels | How to aggregate |
| --- | --- | --- | --- |
| `http_requests_total` | counter | `method`, `route`, `outcome` | `sum by (route)` of `rate` |
| `http_request_duration_seconds` | histogram | `method`, `route`, `outcome` | `histogram_quantile` over `sum by (le, route)` |
| `job_queue_depth` | gauge | none | `max` across instances |
| `job_failures_total` | counter | none | `sum` of `increase` |
| `budget_rejections_total` | counter | none | `sum` of `increase` |
| `accounts_purged_total` | counter | none | `sum` of `increase` |
| `artifacts_purged_total` | counter | none | `sum` of `increase` |
| `notifications_delivered_total` | counter | none | `sum` of `increase` |
| `notification_failures_total` | counter | none | `sum` of `increase` |

- `route` is the Fastify route template, such as `/v1/jobs/:id`, or
  `unmatched` for unknown paths. It never holds a raw path, so its
  cardinality is bounded by the route table.
- `outcome` is the status class, `2xx` to `5xx`.
- Tutor socket upgrades do not pass through Fastify's `onResponse` hook, so
  the backend counts no socket traffic. The socket alerts use
  llm_orchestration's metrics instead (see below).
- `job_queue_depth` counts claimable rows in the shared `job_queue` table,
  including expired leases. Every replica reports the same number, which is
  why queries take the `max`. The gauge runs a query against PostgreSQL on
  each scrape, with a 2-second timeout. When the database is unreachable the
  whole scrape fails and `up` drops to 0.
- The `*_total` counters other than the HTTP pair are per process and reset
  on restart. `increase` and `rate` handle the reset.

### llm_orchestration and pdf_katex

These services own their metrics. The backend repository records the names
they emit so its dashboards and alerts can be checked.

| Job | Metric | Labels |
| --- | --- | --- |
| `llm_orchestration` | `llm_requests_total`, `llm_request_duration_seconds` | `protocol` (`http`, `websocket`), `outcome` |
| `llm_orchestration` | `llm_active_streams` | none |
| `llm_orchestration` | `llm_provider_errors_total` | `code` |
| `llm_orchestration` | `llm_budget_rejections_total` | `metric` |
| `pdf_katex` | `pdf_renders_total` | `status` (`succeeded`, `failed`) |
| `pdf_katex` | `pdf_render_queue_depth`, `pdf_render_active`, `pdf_render_capacity` | none |

For websocket sessions, `outcome` is `accepted` (closed by the peer), the
server's close code (`1008`, `1009`, `1011`, `1013`) or `error`. Every
backend tutor socket opens exactly one signed websocket to
llm_orchestration, so these session outcomes stand in for backend socket
health.

`deploy/observability/fixtures/llm_orchestration.prom` is a scrape written
by llm_orchestration's own code. Regenerate it when that service changes its
metrics, as described in the
[observability README](../deploy/observability/README.md#alert-rules-obs-2).

### Logs

Each request log line carries `request_id`, `trace_id`, `method`, `route`,
`account_id`, `duration_ms`, `code` (the error envelope code, if any) and
`status`. Job attempt lines carry the same fields, with the job kind in
`route`. `account_id` is null before authentication and for system-wide
cleanup. The `request_id` matches the `X-Request-Id` response header and the
`request_id` field of the error envelope, so a user's error report leads
straight to its log line. The request line holds no path parameters, query
string, headers or body.

One log line has no metric and therefore no Prometheus alert:
`{"log":"audit_write_failed",...}` on stderr means an audit row was not
stored. Alert on it in the log store
([RUNBOOK.md, Audit log](RUNBOOK.md#audit-log)).

## Alerts

Prometheus loads `rules/*.yml`. Each rule has a `severity` label and a
`service` label.

- `page` means users are affected now. It should wake someone.
- `ticket` means something is degraded or building up. Handle it in working
  hours unless it turns into a page.

| Alert | Severity | For | Fires when | Alerts dashboard panel | Runbook |
| --- | --- | --- | --- | --- | --- |
| `BackendUnavailable` | page | 2m | `up{job="website_backend"} == 0`: the process is down or cannot reach PostgreSQL | BackendUnavailable: backend scrape up | [1. API down or not ready](RUNBOOK.md#1-api-down-or-not-ready) |
| `BackendHighErrorRatio` | page | 5m | A route's 5xx share is above 5% over 5 minutes, with at least 15 requests in that window, `/metrics` excluded | BackendHighErrorRatio: 5xx ratio by route | [3. 5xx responses on some routes](RUNBOOK.md#3-5xx-responses-on-some-routes) |
| `JobQueueBacklog` | ticket | 15m | `max(job_queue_depth) > 50` | JobQueueBacklog: claimable jobs | [4. Jobs pile up or fail](RUNBOOK.md#4-jobs-pile-up-or-fail) |
| `JobFailuresIncreasing` | ticket | 5m | 5 or more jobs committed as failed in 15 minutes | JobFailuresIncreasing: failed jobs in 15 minutes | [4. Jobs pile up or fail](RUNBOOK.md#4-jobs-pile-up-or-fail) |
| `TutorUpstreamDown` | page | 2m | `up{job="llm_orchestration"} == 0` | TutorUpstreamDown: llm_orchestration scrape up | [5. Tutor turns fail](RUNBOOK.md#5-tutor-turns-fail) |
| `TutorSocketErrors` | page | 10m | More than 5% of tutor sessions end with `1011` or `error` over 10 minutes, with at least 12 sessions | TutorSocketErrors: sessions ending in 1011 or error | [5. Tutor turns fail](RUNBOOK.md#5-tutor-turns-fail) |
| `TutorSocketBusy` | ticket | 15m | More than 20% of tutor sessions end with `1013` over 15 minutes, with at least 18 sessions | TutorSocketBusy: sessions refused with 1013 | [5. Tutor turns fail](RUNBOOK.md#5-tutor-turns-fail) |
| `OtelCollectorDown` | ticket | 5m | `up{job="otel-collector"} == 0`. Only the lane stack scrapes the collector, so this rule is silent on the platform stack. | none | [OpenTelemetry wiring, Check that it works](../deploy/lane/otel/README.md#check-that-it-works) |

The thresholds are starting values. Tune them after a week of production
traffic, and change the rule, its promtool case, its dashboard panel and
this table in the same commit.

`BackendUnavailable` and `TutorUpstreamDown` can fire together when the
whole host is down. Start with incident 1: its first check,
`GET /v1/status`, reports the database, tutor and renderer in one call.

## Dashboards

Both dashboards are Grafana JSON with a `datasource` variable, so they
import into any Grafana that has a Prometheus data source pointing at the
scrape config above.

### JEE platform services (`jee-platform-services`)

`dashboards/platform.json` is the overview to open first. It has one row per
service:

- Scrape targets: "Targets up" for all three jobs.
- website_backend: request rate, "5xx ratio", "Claimable jobs",
  "p95 latency", then time series of requests by status class and by route,
  p95 latency by route, "Job failures and quota denials",
  "Notification delivery" and "Purged per hour".
- llm_orchestration: request rate, HTTP 5xx ratio, "Active provider
  streams", "Requests by protocol and outcome", p95 duration by protocol,
  "Provider errors by code" and "Budget rejections by limit".
- pdf_katex: "Renders by status", "Render queue depth" and
  "Browser pool use".

### Alerts: backend and tutor sockets (`jee-alerts`)

`dashboards/alerts.json` has one panel per alert, titled with the alert name
and drawn with the alert's own expression and threshold. When an alert
fires, open its panel (named in the alerts table above) to see how long the
condition has held and whether it is getting worse. "Tutor sessions per
minute by outcome" shows the raw session outcomes behind the two socket
alerts.

### Lane dashboards

The dashboards in `deploy/lane/dashboards/` query OpenTelemetry metric names
(`http_server_request_duration_seconds` with `http_route`) that no service
emits yet. They return no data on the platform stack. Do not use them on
call until OBS-3 adds OTel metrics.

## On-call runbook linkage

The path from a page to a fix is:

1. The alert names the failing service in its `service` label and, for
   `BackendHighErrorRatio`, the failing `route`.
2. Find the alert in the table above, or in the incident table at the top of
   [RUNBOOK.md](RUNBOOK.md#incidents), which maps the same alerts and their
   user-visible symptoms to the same incidents.
3. Open the alert's panel on `jee-alerts` to confirm the condition and its
   trend, then `jee-platform-services` for context on the other services.
4. Follow the incident's steps. Each one starts with
   `study_stack ps -a` and `curl $B/v1/status`, and gives the expected output
   of every command.
5. Use the `request_id` or `route` from the dashboards and the logs to find
   the failing requests or job attempts.

Every alert except `OtelCollectorDown` has a numbered incident in
RUNBOOK.md, and `test/runbook.test.ts` fails if a new alert has none. The
collector only carries traces and pushed metrics, so its outage affects no
user. It is a ticket, handled with the checks in the OpenTelemetry wiring
guide.

The rules carry no `runbook_url` annotation yet, and no Alertmanager is
configured, so the linkage lives in this page and in RUNBOOK.md. When a
receiver is set up, route `severity="page"` to the on-call channel and
`severity="ticket"` to the team queue, keep the receiver's webhook URL in the
environment or a vault rather than in the repository, and add
`runbook_url` annotations that point at the RUNBOOK.md anchors above.

## Checking the setup

- `npm test` runs `test/observability.test.ts` (scrape targets and dashboard
  queries against a live Prometheus and test backend),
  `test/alerts.test.ts` (every selector against real scrapes, then
  `promtool check config`, `promtool test rules` and `promtool check rules`),
  `test/runbook.test.ts` and `test/observability-doc.test.ts`.
- `deploy/observability/verify.sh` runs Prometheus on a running platform
  stack (`KEEP_STACK=1 deploy/platform/run.sh`) and fails unless every
  target is up, every dashboard query evaluates and every rule has health
  `ok`.

## Gaps

- Backup age. `deploy/backup-offsite.sh` writes
  `backup_last_success_timestamp` to a node_exporter textfile, but no stack
  runs node_exporter, so there is no backup alert.
- Queue age. `job_queue_depth` is a count. An alert on the age of the oldest
  claimable job needs a new gauge.
- Email. The mail worker has no metrics, so failed verification and reset
  mail is visible only in the logs and the outbox dead letters.
- Alertmanager routing and `runbook_url` annotations, described above.
- Grafana provisioning for the two dashboards on the platform stack. Import
  them by hand for now.
