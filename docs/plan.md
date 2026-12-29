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
and guarded success/failure transitions. Generation remains future work.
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

## M4 — feat: harden the public API

Benchmark HTTP and tutor readiness, check owner isolation and SIGTERM,
review query plans, bound expensive work, gate released contracts and
rehearse a Compose rollout.

## M5 — chore: release the backend

Publish a tested GHCR image, deploy manifests, smoke checks, recovery
instructions and changelog. Study content and worksheet generation remain
future work.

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

## December 29 delivery

1. Verified empty PostgreSQL template0 migration, attested registration (201),
   login (200) and authenticated profile lookup in test/fresh.test.ts.
2. Added identical 401 UNAUTHORIZED checks and sanitized request ID logs for invalid credentials.
3. Implemented jee-tutor.v2 discovery, session history, text, PCM voice and replay alongside the original gateway. Signed orchestration handles STT and TTS. The PDF contract only defines rendering.
4. Added configurable daily artifact deletion and count audits, plus database checks for day 29 restore, day 30 erasure and all dependent rows.
5. Check published OpenAPI and document deployed behavior.
