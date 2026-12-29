# Platform release handoff

Status as of 29 December 2026. This document describes the whole JEE study
platform. Each service keeps its own detailed plan, linked under
[Per-repo plans](#per-repo-plans).

## What the platform is

A study product for JEE students, rebuilt from the read-only TotalEducationn
repositories. It offers an AI tutor over text and voice, worksheets rendered
to PDF, answer-script evaluation with AI grading, sample paper practice and
offline flashcards with spaced review. Users must be 18 or over.

It ships as five repositories under `binaryisok`:

| Repository | Stack | Role |
| --- | --- | --- |
| [website_frontend](https://github.com/binaryisok/website_frontend) | Next.js | Web app |
| [website_backend](https://github.com/binaryisok/website_backend) (this repo) | TypeScript, Fastify 5, PostgreSQL | The only public API |
| [llm_orchestration](https://github.com/binaryisok/llm_orchestration) | Python, FastAPI, PostgreSQL, Redis, SQLite ledger | Model routing, tutor streaming, grading, cost ledger |
| [pdf_katex](https://github.com/binaryisok/pdf_katex) | TypeScript, headless Chromium | PDF rendering of HTML and KaTeX |
| [5thbrain-android](https://github.com/binaryisok/5thbrain-android) | Kotlin, Jetpack Compose, Room with SQLCipher | Android app |

## Service map

```text
 browser ──HTTPS──> website_frontend ──HTTP + WS (server side)──┐
 Android app ─────────────HTTP + WS───────────────────────────> website_backend ──> PostgreSQL (schema website_backend)
                                                                  │  HMAC   │  HMAC + bearer
                                                                  v         v
                                              llm_orchestration      pdf_katex
                                              │ PostgreSQL (own schema), Redis, SQLite ledger
                                              v
                                              model provider (OpenAI-compatible)
```

| Service | Owns | Does not own |
| --- | --- | --- |
| website_frontend | Pages, the same-origin `/tutor/stream` relay, HTTP-only session cookies, design tokens (`design-system/tokens.json`) | Any data store. It calls only the backend's `/v1`. |
| website_backend | `/v1` REST and the tutor WebSocket, accounts, JWT access and refresh sessions, plan and role, jobs and the PostgreSQL queue, retention and deletion workers, Postgres migrations, `openapi.json`, socket schemas in `contracts/`, the error envelope, `deploy/` | Model calls and PDF rendering. It reaches those over signed, versioned HTTP. |
| llm_orchestration | Provider routing by plan tier (`models.yaml`), prompts, tutor streaming, four-phase grading (locate, hunt, grade, verify), per-account cost ledger and limits, nonce store in Redis | Accounts. It trusts only the user ID inside a valid backend signature. |
| pdf_katex | Rendering jobs, content-addressed PDF cache, browser pool | Accounts and persistent user data |
| 5thbrain-android | Native client, local encrypted study database, offline flashcards | Server storage. It uses the pinned `network/openapi.json` and tutor schemas. |

No service reads another service's database. In the shared PostgreSQL
instance each service has its own role and schema
(`deploy/platform/stack/postgres/10-roles-and-schemas.sh`).

## Run the whole stack with one command

Requirements: Linux, Docker with Compose v2, `git`, `curl`, `jq`, `openssl`,
and about 6 GB of free disk for the images and build cache.

```sh
./deploy/platform/run.sh                    # clone, build, boot, test, tear down
KEEP_STACK=1 ./deploy/platform/run.sh       # leave the stack running afterwards
E2E_NO_BUILD=1 ./deploy/platform/run.sh     # reuse images from the last build
```

`run.sh` clones `llm_orchestration`, `website_backend`, `website_frontend`
and `pdf_katex` at `main` into `deploy/platform/src/` (git-ignored), writes
secrets, boots the eight-container Compose stack with every stateful path on
tmpfs (`docker-compose.ephemeral.yml`), runs `deploy/platform/e2e.sh` and
removes containers, network and volumes. The exit code is that of `e2e.sh`.
The Android app is not part of this stack. Its CI boots the same services at
pinned revisions with `tools/live-platform.sh` in that repository.

### Ports

Only three ports are published, all on `127.0.0.1`:

| Host port | Service | Container port |
| --- | --- | --- |
| 18080 | website_backend | 8080 |
| 13000 | website_frontend | 3000 |
| 19000 | minio | 9000 |

Internal only: llm_orchestration 8000, pdf_katex 3001, fake model provider
8443 (HTTPS, self-signed), PostgreSQL 5432, Redis 6379. Host ports can be
changed with `BACKEND_HOST_PORT`, `FRONTEND_HOST_PORT` and `MINIO_HOST_PORT`
in the generated `.env`.

### Secrets generated locally

`deploy/platform/stack/gen-env.sh` writes `deploy/platform/stack/.env` with
mode 0600 if it does not exist. That file is git-ignored. Each value below is
`openssl rand -hex 32`:

- `POSTGRES_PASSWORD`, `WEBSITE_BACKEND_DB_PASSWORD`, `LLM_ORCHESTRATION_DB_PASSWORD`
- `REDIS_PASSWORD`, `MINIO_ROOT_PASSWORD` (user `localadmin`)
- `JWT_SECRET` (backend access and refresh tokens)
- `LLM_HMAC_SECRET` (backend to llm_orchestration)
- `PDF_HMAC_SECRET` and `PDF_AUTH_KEY` (backend to pdf_katex)

`OPENAI_API_KEY` is the placeholder `fake-local-key`. The script also rewrites
llm_orchestration's model catalog so every endpoint points at the fake
provider (`stack/fake-llm/models.yaml`). No real credential is needed or
stored. Production secrets come from the environment of each deployment.

## Retention and privacy rules

The owner approved these rules on 29 December 2026
([privacy-decisions.md](privacy-decisions.md); each repo carries a copy).

- **90-day retention.** Derived artefacts are deleted 90 days after creation:
  job inputs and results (scripts, OCR text, generated PDFs), voice
  transcripts and TTS audio. Chat text stays until the user deletes the
  conversation or the account. The window is one setting, `RETENTION_DAYS`
  (default 90), read by the backend, llm_orchestration and pdf_katex. The
  backend job runs once per 24 hours and writes content-free counts to
  `retention_audit`. Code: `src/workers/retention.ts`.
- **18+ attestation, failing closed.** `POST /v1/auth/register` requires
  `age_attested: true` and `client_surface` (`web` or `android`). Without
  them the request is refused with 422. The attestation and its surface are
  stored with a timestamp in a write-once column. The web form and the
  Android screen keep registration disabled until the box is ticked. There
  is no parental-consent flow because minors are not admitted.
- **30-day soft delete with undo and cascade.** `DELETE /v1/account` signs
  out every session at once and marks the account for deletion. Sign-in is
  then blocked with the restore deadline. `POST /v1/account/restore` with
  email and password undoes it inside 30 days. Export stays available until
  the purge. After 30 days `src/workers/purge.ts` deletes the account row,
  and foreign keys cascade to sessions, conversations, turns, events, usage
  and jobs. An anonymous audit row records the counts.

## Security posture

- **HMAC between services.** Every call from the backend to
  llm_orchestration (grading POST and GET, tutor WebSocket upgrade) carries
  `x-user-id`, `x-timestamp` (within 60 s), a fresh `x-nonce` (reserved in
  Redis for 121 s against replay) and an HMAC-SHA256 `x-signature` over
  method, path, timestamp, nonce, user ID and body. The PDF channel uses a
  separate `PDF_HMAC_SECRET` plus a bearer `PDF_AUTH_KEY`. See
  [internal-auth.md](internal-auth.md). Internal routes, health probes and
  `/metrics` must stay off public ingress.
- **Tokens never in browser JS.** The Next server holds the access and
  refresh tokens in HTTP-only cookies (secure in production). Browser code
  posts turns to the same-origin `/tutor/stream` route. The Next server
  opens the backend WebSocket and sends the auth frame. The relay rejects
  cross-site submissions and auth frames from the browser. Chromium tests
  inspect cookies, storage, DOM, response bodies and outgoing socket frames.
- **Plan and role from our own table.** Access JWTs are short-lived, refresh
  JWTs rotate, and reuse of a rotated refresh token revokes the login. Plan
  and role are read from PostgreSQL on every authenticated request, never
  from a client-writable claim.
- **Per-account budgets.** The backend limits each account to 1 (free) or 4
  (pro) active jobs per kind, 1 or 4 simultaneous tutor turns, 10 or 40 new
  jobs per minute and 20 or 200 tutor turns per UTC day. Sign-in and
  registration allow 10 attempts per email and 100 per IP per minute per
  process. llm_orchestration reserves cost before each provider call against
  `DAILY_LIMIT_NANOS` per user per UTC day (100,000,000 nanodollars, USD
  0.10, in the local stack) and `USER_CONCURRENCY` (2). See
  [hardening.md](hardening.md).
- **Encrypted Android database.** Room opens through SQLCipher. A random
  32-byte passphrase is wrapped with an AES-GCM key held in the Android
  Keystore (`EncryptedDatabase.kt`). Backups and device transfer are
  disabled (`allowBackup="false"`, extraction rules). Auth tokens stay in
  memory. Sign-out wipes the library and saved sessions.
- **One error envelope** `{code, message, details, request_id}` with a
  closed `code` enum. Internal errors are redacted. Every request carries an
  `x-request-id` that is logged by each service.

## Verification evidence

### Platform smoke, 29 December 2026

`E2E_NO_BUILD=1 ./deploy/platform/run.sh` exited 0 at 16:28 UTC with these
revisions:

| Repository | Commit |
| --- | --- |
| llm_orchestration | `d1f2bd8` |
| website_backend | `98294d7`, plus the compose fix `208b811` |
| website_frontend | `197b4db` |
| pdf_katex | `391e1aa` |

The images were built from those same checkouts by `run.sh` at 16:22 UTC in
this session. The full rebuild could not finish on this machine because its
16 GB root disk filled up, so the passing run reused those images.

Before `208b811`, the stack failed at boot. pdf_katex now refuses to start
without `PDF_HMAC_SECRET`, and the compose file did not pass that variable.
`gen-env.sh` already generated it, so the fix adds one environment line.

`e2e.sh` checks, in order, and stops at the first failure:

| Check | What it proves |
| --- | --- |
| Compose healthchecks for postgres, redis, minio, fake-llm, pdf_katex, llm_orchestration, website_backend, website_frontend | All eight containers boot from a clean state with generated secrets. Migrations and schema bootstrap succeed, and pdf_katex's browser pool is ready. |
| `GET :18080/v1/health` and `GET :13000/health` from the host | The published ports and health paths are correct, so a wrong path in compose cannot hide behind a container healthcheck. |
| `GET /v1/health` on llm_orchestration and `/health` (pool ready) on pdf_katex, from inside their containers | Both private services are up at the paths the backend expects. |
| Register without attestation returns 422 | The 18+ rule fails closed at the API. |
| Register with `{"age_attested":true,"client_surface":"web"}` returns 201 | Attested registration works end to end against real PostgreSQL. |
| Login returns an access token, and `/v1/auth/me` returns the same email | JWT issuance and verification work, and the account resolves from the database. |
| WebSocket `/v1/tutor`: auth frame first, then `ready`, a text turn, 3 `delta` frames, then `done` ("Step 1: 2 + 2 = 4.") | The public socket authenticates first, the backend signs the upgrade to llm_orchestration, the HMAC is accepted, and the model reply streams back through both services. |
| `POST /v1/pdfs` with an Idempotency-Key returns 202 and a job ID, polling reaches `succeeded` and the result starts with `%PDF-` (21,316 bytes) | Job row and queue, the backend worker, the signed call to pdf_katex, KaTeX rendering in Chromium and the job result path all work. |
| The run's request ID appears in website_backend (7 lines), llm_orchestration (2) and pdf_katex (1) logs, and also at the fake provider | One request can be traced across every service. |

### Per-service suites

These were recorded by each repository on 29 December 2026:

- **website_backend:** `npm run check` passed twice with 44 of 44 tests
  (lint, format, types, PostgreSQL integration, contract tests, build).
  `npm run openapi` regenerated a byte-identical contract. CI passed on
  every main commit, including `98294d7`
  ([run 52559379611](https://github.com/binaryisok/website_backend/actions/runs/52559379611)).
  `test/retention.test.ts` and `test/routes.test.ts` cover 91-day versus
  89-day artefacts, the daily run, 30-day erasure, undo and cascades.
- **llm_orchestration:** `make release-check` passed 96 tests, including
  SIGTERM mid-stream, signed tier tampering and the offline model replay.
- **website_frontend:** CI passed the extended Chromium journey against
  backend `6c2d32a`
  ([run 52559248417](https://github.com/binaryisok/website_frontend/actions/runs/52559248417)):
  adult registration, a text answer, two optics questions, the PDF
  contents and answer key, sign-out, and the tutor requiring sign-in again.
- **5thbrain-android:** the live journey passed on an API 35 Pixel 6
  emulator in GitHub Actions against its own eight-service stack
  ([run 52558004117](https://github.com/binaryisok/5thbrain-android/actions/runs/52558004117)):
  registration blocked until the 18+ box was ticked, sign-in, a tutor reply,
  local save, card review, reopen and sign-out with an empty library after.
  Emulator cold start had a median of 539.2 ms and p90 of 590.5 ms over ten
  launches
  ([run 52549042021](https://github.com/binaryisok/5thbrain-android/actions/runs/52549042021)).
- **pdf_katex:** its CI checks the shared job result schema against the
  backend contract. See its plan for load figures.

## Known gaps

### Not verified

- **Physical Android device.** Every Android run used an emulator in CI.
  Physical install, airplane-mode offline review, app upgrade, TalkBack,
  large text and the 1.5 s cold-start budget on a real Pixel 6 are
  unverified. The signed release APK 1.0.0 was not retested against the
  live stack. Live qualification used a debug build.
- **Live model provider.** Every end-to-end run used the deterministic fake
  provider (backend smoke, frontend journey, Android journey). Real answer
  quality, provider latency, provider errors, real prices against the cost
  ledger and grading accuracy on real scripts have not been exercised.
- **Live voice hardware.** Voice was tested with simulated PCM input and
  provider doubles. Real microphones, speakers, live transcription and
  synthesis providers are unverified on web and Android. The Android live
  run covered text only.
- **Browsers other than Chromium** have not been tested.
- **Object storage.** The smoke boots MinIO but no check writes to it or
  proves deletion of stored objects.
- **Retention and deletion across services.** The smoke does not exercise
  them. Backend tests prove them for the backend database only.
  llm_orchestration and pdf_katex apply `RETENTION_DAYS` in their own
  stores, and backups are not covered by any purge.
- **Production deployment.** Only the local Compose stack and the CI stacks
  have run. TLS, ingress rules that hide internal routes and `/metrics`,
  and a restore drill on production data have not been done.

### Partial

- **Android visual design coverage.** The theme, the five top tabs and the
  signed-in Tutor screen follow the design tokens. Library, saved sessions,
  flashcard creation and review, Learn, lessons, Worksheets, assessments,
  question detail, answer grading, sign-in, account and privacy screens only
  inherit the theme and still need their own styling. The Today dashboard,
  roadmap and mastery rings, PYQ search filters, timed question palette,
  annotated answer review, the large SRS card, the voice screen and adaptive
  navigation exist only as reference designs. There is no light-mode
  selector or light-mode visual check.
- **Web product surface.** Roadmaps, spaced review, searchable papers and
  resumable timed assessments are open on the web (frontend M4). Rubric
  views, job cancellation and share revocation are open (frontend M5).
- **Tutor cancellation.** The protocol has no cancel frame. Stopping a turn
  closes the stream, but the upstream work still runs and counts toward
  quota.
- **Full rebuild on this machine.** The disk is too small for a cold
  `run.sh` build. Use a host with about 6 GB free, or the nightly workflow.

### Next

1. Run a release APK on a physical Pixel 6 against a deployed stack,
   including voice, offline review and the startup budget.
2. Run one supervised session against the live model and speech providers,
   then compare ledger cost with the provider's bill.
3. Extend `e2e.sh` with account deletion, restore and purge, a retention run
   with a shifted clock, a voice turn and an object storage round trip.
4. Style the remaining Android screens from the design tokens and add
   light-mode visual checks.
5. Deploy with TLS and private ingress for internal routes, then repeat the
   smoke and a restore drill there.
6. Add a cancel frame to the tutor protocol, versioned in `contracts/`.

## Per-repo plans

- website_backend: [docs/plan.md](plan.md)
- website_frontend: [docs/plan.md](https://github.com/binaryisok/website_frontend/blob/main/docs/plan.md)
- llm_orchestration: [docs/plan.md](https://github.com/binaryisok/llm_orchestration/blob/main/docs/plan.md)
- pdf_katex: [docs/plan.md](https://github.com/binaryisok/pdf_katex/blob/main/docs/plan.md)
- 5thbrain-android: [docs/plan.md](https://github.com/binaryisok/5thbrain-android/blob/main/docs/plan.md)

Operations: [runbook.md](runbook.md), [platform smoke](../deploy/platform/README.md).
