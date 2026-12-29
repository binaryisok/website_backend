# Observability: Prometheus scrape config and platform dashboard

- `prometheus.yml` scrapes `GET /metrics` from the three services that expose it, by Compose
  service name and container port on the stack's internal network: `website_backend:8080`,
  `llm_orchestration:8000` and `pdf_katex:3001`. The frontend exposes no metrics. `/metrics` is
  unauthenticated everywhere, so keep it off public ingress (see `docs/plan.md`).
- `dashboards/platform.json` is a Grafana dashboard with a `datasource` variable. Every query selects
  one of the scrape jobs above by its `job` label and uses only the metric names and labels the
  services emit:

| Job | Metrics | Labels |
| --- | --- | --- |
| `website_backend` (src/metrics.ts) | `http_requests_total`, `http_request_duration_seconds` | `method`, `route` (template or `unmatched`), `outcome` (`2xx` to `5xx`) |
| | `job_queue_depth` (claimable jobs across replicas, so take the max) | none |
| | `job_failures_total`, `budget_rejections_total`, `accounts_purged_total`, `artifacts_purged_total`, `notifications_delivered_total`, `notification_failures_total` (per process, so sum) | none |
| `llm_orchestration` (app/metrics.py) | `llm_requests_total`, `llm_request_duration_seconds` | `protocol` (`http`, `websocket`), `outcome` (HTTP status, `accepted` or close code) |
| | `llm_active_streams` | none |
| | `llm_provider_errors_total` | `code` |
| | `llm_budget_rejections_total` | `metric` |
| `pdf_katex` (src/app.ts) | `pdf_renders_total` | `status` (`succeeded`, `failed`) |
| | `pdf_render_queue_depth`, `pdf_render_active`, `pdf_render_capacity` | none |

The dashboards in `deploy/lane/dashboards/` query OpenTelemetry names (`http_server_request_duration_seconds`
with `service_name` and `http_route`) that no service emits yet. They stay as they are until OBS-3 adds traces
and OTel metrics.

## Checking against a running stack

    KEEP_STACK=1 deploy/platform/run.sh
    deploy/observability/verify.sh

`verify.sh` starts Prometheus (`prom/prometheus:v3.17.0`) with `prometheus.yml` on the stack network, waits for
three scrapes and runs `check.mjs`. The check fails when a target is down, when a query selects a metric its
job does not emit, matches or groups by a label the series do not have, does not parse, or returns nothing
although all its metrics have samples. A labelled counter that has not been incremented yet (provider errors
and budget rejections in a healthy stack) has metadata but no series. Its panel is reported as `PENDING`,
which fails only with `REQUIRE_SAMPLES=1`. Set `PROMETHEUS_BIN` to run a local binary when the image cannot
be pulled. `check.mjs` needs only Node 22.

`test/observability.test.ts` runs in `npm test`. It checks the scrape targets against
`deploy/platform/stack/docker-compose.yml`, checks that every backend family has a panel and every backend
query uses its real labels, and runs Prometheus (the image, or `PROMETHEUS_BIN`) against a test backend
to require data for every backend panel and to reject the lane dashboards' names and labels.

## Alert rules (OBS-2)

`prometheus.yml` loads `rules/*.yml`. `dashboards/alerts.json` (`jee-alerts`) has one panel per alert with
its expression and threshold. `tests/*.test.yml` are `promtool test rules` cases in which each alert fires
and a quiet case stays quiet.

| Alert | Condition | Severity |
| --- | --- | --- |
| `BackendHighErrorRatio` | A route's 5xx share of `http_requests_total` is above 5% over 5 minutes, with at least 15 requests in 5 minutes and `/metrics` excluded, for 5 minutes | page |
| `BackendUnavailable` | `up{job="website_backend"} == 0` for 2 minutes. The scrape reads `job_queue_depth` from PostgreSQL, so it also fails when `/v1/ready` would fail because the database is unreachable or unmigrated. | page |
| `JobQueueBacklog` | `max(job_queue_depth) > 50` for 15 minutes. Use `max` because every replica counts the same shared queue. | ticket |
| `JobFailuresIncreasing` | `sum(increase(job_failures_total[15m])) >= 5` for 5 minutes. The counters are per process, and `increase` handles restarts. | ticket |
| `TutorSocketErrors` | More than 5% of llm_orchestration websocket sessions end with `1011` or `error` over 10 minutes, with at least 12 sessions, for 10 minutes | page |
| `TutorSocketBusy` | More than 20% of those sessions end with `1013` over 15 minutes, with at least 18 sessions, for 15 minutes | ticket |
| `TutorUpstreamDown` | `up{job="llm_orchestration"} == 0` for 2 minutes | page |
| `OtelCollectorDown` | `up{job="otel-collector"} == 0` for 5 minutes. Only the lane stack's Prometheus (`deploy/lane/compose/observability/prometheus.yml`) scrapes the collector, so this rule stays silent on the platform stack. | ticket |

The backend has no socket metrics of its own, because tutor upgrades bypass Fastify's `onResponse` hook.
Every backend tutor socket opens one signed websocket to llm_orchestration, which records each session in
`llm_requests_total{protocol="websocket",outcome}`. The socket alerts use that metric. The thresholds are
starting values. Tune them after a week of production traffic.

Not covered yet:

- Backup age. `deploy/backup-offsite.sh` writes `backup_last_success_timestamp` to a node_exporter textfile
  (BAK-2), but neither stack runs node_exporter, so nothing scrapes it yet.
- Queue age. The backend exposes `job_queue_depth`, a count, and not the age of the oldest claimable job.
- Alertmanager routing. Route `severity="page"` to the on-call channel where the receiver is configured,
  and keep its webhook URL out of the repo.

`test/alerts.test.ts` runs in `npm test`. It scrapes a live backend before and after migration, reads
`fixtures/llm_orchestration.prom` (written by llm_orchestration's own `app/metrics.py` at 34e135b), and checks
that every selector in the rules, the alerts dashboard and the promtool cases names a scrape job, a metric that
job exposes, label names it carries and label values it emits. It then runs `promtool check config`,
`promtool test rules` and `promtool check rules` on the dashboard queries, using `$PROMTOOL`, `promtool` on
`PATH` or the `prom/prometheus:v3.17.0` image. `verify.sh` also mounts `rules/`, checks every dashboard in
`dashboards/` and fails unless every rule has evaluated with health `ok`. Regenerate the fixture when
llm_orchestration changes `app/metrics.py`, `app/tracing.py` or the label values in `app/gateway.py` and
`app/ledger.py`.
