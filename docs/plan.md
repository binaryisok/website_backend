# Website backend delivery plan

This repository publishes /v1 over Fastify 5 and owns its PostgreSQL schema.
The upstream TotalEducationn project stays read-only. Other services consume
versioned contracts over HTTP. Each row below is one task and one commit on
main, in order. Include this plan with M0. Run the entire accumulated suite,
build the image, push each commit and check CI. M3 includes evaluation and PDF submission and workers.

## Delivery status, December 29

| Item | Status | Evidence |
| --- | --- | --- |
| Worksheets | Complete | Built-in generation, negotiated status results, free quota recovery and deployment smoke polling. |
| Account export | Complete | Streaming snapshot includes attestation, sessions, tutor history, jobs and PDF references. Supertest verifies schema, privacy and download headers. |
| Fresh database | Complete | test/fresh.test.ts migrates template0, registers with attestation, logs in and authenticates a profile request. |
| Sign-in failures | Complete | test/auth.test.ts checks identical 401 UNAUTHORIZED responses and sanitized request ID logs. |
| Tutor text and voice | Implemented for PCM | test/tutor-v2.test.ts checks signed orchestration with a simulated peer, PostgreSQL history, replay, disconnects, idempotency and isolation. |
| Retention and deletion | Complete for backend storage | test/retention.test.ts and test/routes.test.ts check 91-day versus 89-day transcript, TTS and PDF visibility in downloads, daily execution, 30-day erasure, undo and direct foreign key cascades. |
| Published contract | Updated | openapi.json includes both socket frame unions for jee-tutor.v2. Route and socket tests validate the published schemas. |

The milestone sections below describe the wider roadmap. The current release
supports the original /v1/tutor and the frontend /v1/tutor/ws. The latter uses
backend JWTs and PCM audio. The [README](../README.md#frontend-tutor-websocket)
lists the supported draft subset and configuration. Speech uses the signed
orchestration channel. The repository defines PDF rendering separately.
Live speech provider verification remains a deployment check.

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
and guarded success/failure transitions. The local worksheet worker handles accepted requests.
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
instructions and changelog. Additional subject templates remain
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
