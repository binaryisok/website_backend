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
