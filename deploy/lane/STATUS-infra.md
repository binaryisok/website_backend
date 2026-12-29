# STATUS: infra lane

## Done

- **compose/docker-compose.yml**: postgres (`pgvector/pgvector:1.0.0-pg17`), redis (`8.4-alpine`),
  minio, website_backend, llm_orchestration, pdf_katex, website_frontend. Every long-running
  service has a healthcheck (except the distroless collector); every dependency uses a `depends_on`
  condition (`service_healthy`, `service_completed_successfully` for `minio-init` and the two
  migrate jobs, `required: false` for the optional collector). Containers get configuration only
  through `env_file`; the compose file contains no values.
  Added beyond the brief because the runbooks need them: `minio-init` (versioned buckets, an app user
  limited to the two buckets), `website_backend_migrate` and `llm_orchestration_migrate`, and an
  `observability` profile (collector, Prometheus, Grafana with provisioned dashboards, Jaeger).
- **compose/.env.example**: every variable, commented, no values, grouped by the env file it lands in.
  **compose/render-env.sh** splits a filled `stack.env` into `.env` and `env/<service>.env` (mode 0600),
  so the frontend never sees LLM keys or database passwords. It fails on missing, unknown or empty
  non-optional keys.
- **otel/collector-config.yaml** and **otel/README.md**: setup for FastAPI, Fastify, Next.js and Kotlin;
  request_id rules across Next.js/Android → Fastify → FastAPI, including the tutor socket and jobs;
  a metric contract table the dashboards depend on.
- **dashboards/**: `http-overview.json` (request rate, p95, 5xx and 4xx per route, a summary table),
  `jobs.json` (queue depth, oldest job age, outcomes, run time), `model-spend.json` (top-N users,
  per-user drill-down, by model/plan/feature), `tutor-socket.json` (companion to the drain runbook).
- **runbooks/**: `deploy.md`, `rollback.md`, `backup-restore-drill.md`, `tutor-socket-drain.md`.
- **Postgres init**: one role and schema per service (`app` owned by website_backend,
  `orchestration` owned by llm_orchestration), `vector` extension.

### Verified

- `docker compose config -q` passes with and without the observability profile, using a stack.env
  filled with dummy values. render-env.sh negative cases (empty secret, missing key, unknown key) fail as intended.
- The collector config passes `otelcol-contrib validate` on 0.167.0.
- Live run of postgres, redis, minio, minio-init, otel-collector and prometheus: all reached healthy;
  minio-init succeeded and re-ran idempotently; the app user can write to its bucket and cannot create
  buckets; the per-service DB roles connect with the right `search_path` and can use `vector`; Redis
  rejects unauthenticated clients and runs `noeviction`.
- Synthetic OTLP for every metric in the contract was sent to the collector. The exposed Prometheus
  names and labels match what the dashboards query. Every dashboard query (41) ran against Prometheus
  without errors, and the per-user spend queries returned the expected user and plan. Panel ids are
  unique and the panels do not overlap. Grafana 13.0.16 provisioned all four dashboards and both datasources.
- Runbook commands run for real: pg_dump and roles dump, restore into a scratch DB with a row-count
  diff, the rename-swap restore from rollback.md, a new-host `pg_restore --clean --if-exists` (data
  and the vector column survived), MinIO mirror to disk and back into scratch buckets with `mc diff`,
  and recovering an object by version id after overwrite and delete.

## Failed / not verified

- **Grafana panels not rendered against data.** Disk space ran out mid-session and later freed up.
  After that, Grafana 13.0.16 started with this repo's provisioning: all four dashboards loaded into the
  "JEE platform" folder, and both datasources (Prometheus, Jaeger) were provisioned without errors. It
  ran without Prometheus attached, so nobody has looked at the panels with live data (variables,
  the table `merge` transform, layout).
- **Jaeger was not run.** The disk was full (other lanes' images and build cache, untouched by me) and its image was removed to free space, so the trace
  pipeline's export is unverified end to end (the config validates).
- **The app services did not run.** The four repos are not in this workspace, so their images,
  `/healthz` endpoints, `npm run migrate` / `alembic upgrade head` commands and OTel code are
  assumptions (listed under Next). The OTel code snippets in otel/README.md were not compiled.
- **MinIO image**: Docker Hub `minio/minio` and `minio/mc` no longer exist, and quay.io needs auth.
  The default is `cgr.dev/chainguard/minio:latest`, which only has a moving `latest` tag. Pin a
  digest through `MINIO_IMAGE` before staging or production.
- `mc ls --rewind` gave empty listings in testing. The runbook uses explicit version ids instead.
- `contracts/protocol.md` did not exist yet when this was written. The close codes used in the
  runbook come from openapi.yaml (4401 for revoked auth, the `WsErrorCode` values) and RFC 6455 (1012 for a server restart)
  and need checking once protocol.md lands.

## Next

What each repo must provide for this stack to come up and the dashboards to fill:

- **All app repos**: a Dockerfile at the repo root; `GET /healthz` (pdf_katex :3001, llm_orchestration :8000),
  `GET /v1/healthz` (website_backend :8080), `GET /api/healthz` (website_frontend :3000);
  `node` or `python` in the runtime image for the healthchecks; OTel setup per otel/README.md with
  the exact `service.name`; `X-Request-Id` handling per the rules there.
- **website_backend**: `npm run migrate` (schema `app`, expand-only); graceful SIGTERM drain with
  1012 within `TUTOR_WS_DRAIN_TIMEOUT_SECONDS`; the `tutor.ws.*` and `tutor.turn.first_token` metrics;
  the queue gauges and job metrics for the jobs it runs; the `getRPCMetadata` route hook, or the per-route
  panels stay empty.
- **llm_orchestration**: `alembic upgrade head` (schema `orchestration`); `llm.cost.usd` and
  `llm.tokens` with `user.id`, `app.plan`, `app.feature` passed by the backend; a price table;
  `EMBEDDING_DIMENSIONS` matching its vector column. If it needs to read `app` tables directly,
  website_backend migrations must GRANT that explicitly.
- **website_frontend**: `NEXT_PUBLIC_*` passed as build args in CI (they are baked in at build time).
- **android**: request-id interceptor; a public OTLP ingest before client span export is turned on.
- **This lane**: open the dashboards in Grafana with live data and fix any panel issues; add Prometheus alert
  rules (5xx ratio, oldest job age, abnormal socket closes, `up{job="otel-collector"}`); add a log
  backend (Loki) in place of the collector's debug exporter; a nightly backup timer (systemd or cron)
  that runs the backup block and the off-host copy; pin the MinIO image digest.
