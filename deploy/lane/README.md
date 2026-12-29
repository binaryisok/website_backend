# Cross-cutting lane artifacts

Produced by the Kiro lanes (Opus 5.5 medium) so every repo can adopt them.

- compose/: full local stack (Postgres+pgvector, Redis, MinIO, backend, llm service, pdf renderer, web) with healthchecks and depends_on conditions, plus .env.example and render-env.sh.
- otel/: collector config and wiring notes for FastAPI, Fastify, Next.js and Kotlin, with request_id propagation across the three hops.
- dashboards/: Grafana JSON for request rate, p95 latency, error rate per route, job queue depth and age, model spend per user.
- runbooks/: deploy, rollback, backup-and-restore drill, tutor socket drain check.
- ci-templates/: reusable workflow_call workflows for python, node, next and android, plus a nightly full-stack build and per-repo callers.
- ci-fixtures/: testcontainers helpers for Python and TypeScript (Postgres, Redis, MinIO).
- ci-scripts/: k6 load profile for the backend and a health smoke script across services.

These are lane deliverables, not yet wired into each repo's own CI or deploy path; that adoption is per-repo work.
