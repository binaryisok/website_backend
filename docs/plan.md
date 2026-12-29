# Website backend delivery plan

This repository publishes /v1 over Fastify 5 and owns its PostgreSQL schema.
The upstream TotalEducationn project stays read-only. Other services consume
versioned contracts over HTTP. Each row below is one task and one commit on
main, in order. Include this plan with M0. Run the entire accumulated suite,
build the image, push each commit and check CI. M3 includes evaluation and PDF submission and workers.

## M0 — chore: bootstrap API and contract checks

Ship Node 22 TypeScript, lint, formatting, strict checks, reproducible npm
install, environment template, non-root container and push/PR workflow.
Serve GET /v1/health as process liveness. Generate OpenAPI 3.1 from schemas
and standardize validation, missing route and internal errors with a closed
code list and request IDs.
Tests cover health against its published schema, unknown routes, error
redaction and specification drift. Compare with the previous contract using
oasdiff once a baseline exists.

## M1 — feat: persist accounts and rotate JWT sessions

Add transactional migrations, accounts and refresh sessions. Implement
register, login, refresh, logout and current user. Hash passwords, distinguish
short-lived access JWTs from rotating refresh JWTs, revoke sessions and
resolve role and plan from PostgreSQL on authenticated requests.
Tests cover credential validation, duplicate registration, invalid signatures,
token confusion, refresh races, revocation, privilege injection and live
entitlement changes. Exercise migrations twice in isolated PostgreSQL.

## M2 — feat: queue and track idempotent study jobs

Define the shared asynchronous contract with a first worksheet request
and owner-only status lookup. Use a durable PostgreSQL queue table in the
same transaction as the job. Scope Idempotency-Key by account, reject
payload changes and allow safe replay. Provide worker claim, lease recovery
and guarded success/failure transitions. Generation itself lands in M5.
Tests cover invalid requests, concurrent replay, key conflicts, ownership,
parallel consumers, stale completions and terminal status in real PostgreSQL.

## M3 — feat: add resumable tutor socket

Publish typed client/server frame schemas, authenticate the first frame,
persist ordered events and deduplicate client_message_id per conversation.
Connect the tutor via a signed WebSocket upgrade and relay text and voice
events. Enforce plan quotas and drain active turns on shutdown. Sign private
grading and rendering requests and poll both through leased backend jobs.
Tests cover malformed frames, auth timeout, cross-account isolation,
duplicate sends, resume by last_event_id and upstream disconnects.

## M4 — feat: serve searchable questions and study progress

Migrate pgvector questions, PYQ papers, lessons, roadmap, mastery and review
schedules. Add filtered search, paper retrieval and progress/review routes.
Tests check vector ranking, pagination, paper order, prerequisite traversal,
mastery boundaries, SRS clock cases and concurrent progress writes.

## M5 — feat: deliver grading and worksheet workers

Extend job kinds, add script submission and generated artifact retrieval,
versioned grading and worksheet clients, bounded retries and deployment
runbooks with readiness, backups and recovery.
Tests cover upstream contract fixtures, timeouts, retry exhaustion, duplicate
delivery, artifact authorization and end-to-end submission through retrieval.

## File map

- src/app.ts, server.ts and errors.ts compose routes, lifecycle and errors.
- src/openapi.ts generates openapi.json. test/ houses unit, contract and
  container integration suites. .github/workflows/ci.yml runs all gates.
- Dockerfile, .env.example and deploy/ hold runtime and rollout configuration.
- migrations/*.sql and src/db.ts own storage. src/auth.ts owns sessions.
- src/jobs.ts and src/queue.ts own public jobs and worker operations.
- src/tutor/ and contracts/tutor/ hold socket handlers and wire schemas.
- src/questions/, src/study/, src/workers/ and src/clients/ isolate domain
  logic, consumers and downstream adapters.

## Risks and release controls

Keep secrets in environment variables and suppress sensitive error details.
Add rate limits before public exposure. Use additive migrations and rehearse
restore before destructive changes. Regenerate contracts with every route
change and version incompatible changes. Limit pool and worker concurrency,
monitor lease expiry and pass stable job IDs downstream for at-least-once
delivery. Bound socket backlogs and test reconnects. Benchmark vector indexes
on representative papers before launch. Keep modules below about 600 lines.
