# infra: integration and observability

Runs the five-repo JEE study platform as one stack and makes it observable.

| Path | What |
|---|---|
| `compose/docker-compose.yml` | Postgres (pgvector), Redis, MinIO, website_backend, llm_orchestration, pdf_katex, website_frontend, plus one-shot `minio-init` and per-service migrate jobs. `--profile observability` adds the OTel collector, Prometheus, Grafana and Jaeger. |
| `compose/.env.example` | Every variable, grouped by the env file it lands in. No values. |
| `compose/render-env.sh` | Splits a filled `stack.env` into `.env` and `env/<service>.env`, so each container only sees its own variables. Fails on missing or empty keys. |
| `otel/collector-config.yaml` | Collector pipelines: OTLP in; traces to Jaeger, metrics to Prometheus, logs to stdout. |
| `otel/README.md` | Wiring OTel in FastAPI, Fastify, Next.js and Kotlin; request_id propagation; the metric contract the dashboards depend on. |
| `dashboards/` | Grafana dashboards: HTTP (rate, p95, errors per route), Jobs (queue depth, job age), Model spend per user, Tutor socket. Provisioned automatically by the observability profile. |
| `runbooks/` | `deploy.md`, `rollback.md`, `backup-restore-drill.md`, `tutor-socket-drain.md`. |
| `STATUS.md` | Done, failed, next. |

Quick start:

```sh
cd compose
cp .env.example stack.env && $EDITOR stack.env
./render-env.sh stack.env
docker compose up -d --wait
docker compose --profile observability up -d --wait   # Grafana on http://127.0.0.1:3030
```

The app images must exist (built from sibling checkouts `../../<repo>` or pulled from
`IMAGE_REGISTRY`). What each repo has to provide is listed in `STATUS.md` under "Next".
