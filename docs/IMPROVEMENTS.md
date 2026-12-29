# Improvements backlog

Audit date: 29 December 2026. This compares the technical digest of the
read-only TotalEducationn repositories (`/data/home/digest.md`, read at their
commits of 29 December 2026) with the platform as it ships today
([RELEASE.md](RELEASE.md), [plan.md](plan.md), `openapi.json` and
`migrations/` at `6c6c5d0`). It covers nine areas: payments, notifications,
content pipeline, analytics, parental and school accounts, offline packs,
admin tooling, observability, and backups and restore drills.
The last section checks payments, notifications and content against
external providers and regulators, with links.

Nothing in this document is implemented yet. Each item is sized to become one
task row in `plan.md` and one commit on main, with tests.

## How to read the ratings

- **Impact.** H: users lose data or money, or the platform cannot be
  operated or sold. M: a visible product or operational gap with a
  workaround. L: useful, but nobody is blocked.
- **Effort**, in focused engineering days including tests. S: 2 days or
  less. M: 3 to 7 days. L: 8 days or more, or work across several repos.
- **Priority.** P0 before any production traffic. P1 before paid launch.
  P2 after launch. P3 only after an owner decision. "Won't do" items
  conflict with an owner decision.

## Ranked backlog

| Rank | ID | Item | Area | Impact | Effort | Priority |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | BAK-1 | Replay erasures after a restore | Backups | H | S | P0 |
| 2 | OBS-1 | Scrape backend `/metrics` and fix the dashboard queries | Observability | H | S | P0 |
| 3 | OBS-2 | Alert rules for errors, queue age, sockets and backups | Observability | H | S | P0 |
| 4 | BAK-2 | Scheduled backup with off-host copy and a recorded drill | Backups | H | M | P0 |
| 5 | ADM-1 | Admin API with an append-only audit log | Admin tooling | H | M | P0 |
| 6 | NOT-1 | Email channel for verification and password reset | Notifications | H | M | P1 |
| 7 | CON-1 | Question bank schema and import job | Content pipeline | H | L | P1 |
| 8 | PAY-1 | Subscriptions through a payment gateway webhook | Payments | H | L | P1 |
| 9 | CON-2 | Generate worksheets from the question bank | Content pipeline | H | M | P1 |
| 10 | ANA-1 | Activation funnel from existing tables | Analytics | M | S | P1 |
| 11 | ADM-2 | Job operations: inspect, retry, cancel | Admin tooling | M | S | P1 |
| 12 | OBS-3 | OpenTelemetry traces in the backend | Observability | M | M | P2 |
| 13 | PAY-2 | Invoices, refunds and reconciliation | Payments | M | M | P2 |
| 14 | NOT-2 | Android push for finished jobs and due reviews | Notifications | M | M | P2 |
| 15 | OFF-1 | Versioned offline content packs for Android | Offline packs | M | L | P2 |
| 16 | ANA-2 | First-party product events with retention | Analytics | M | M | P2 |
| 17 | CON-3 | Content review queue and grading `needs_review` | Content pipeline | M | M | P2 |
| 18 | BAK-3 | Point-in-time recovery for PostgreSQL | Backups | M | M | P2 |
| 19 | SCH-1 | School and coaching institute accounts | School accounts | M | L | P3 |
| 20 | PAR-1 | Parental accounts and consent | Parental accounts | n/a | n/a | Won't do |

The order follows three dependencies. Restores must not undo erasures before
any real user data exists. Payments need admin tooling and a verified email
for refunds and support. Offline packs and better worksheets need the
question bank first.

## Payments

**Digest.** The old backend read the plan from Supabase `app_metadata.plan`
(`free | plus | pro`). Nothing in the five repositories took money. How plans
were assigned is not in the code.

**Today.** `accounts.plan` is `free` or `pro` (`migrations/001_auth.sql`). It
is read from PostgreSQL on every authenticated request, so a client cannot
raise its own plan. No route changes it. The only way to grant pro is SQL on
the production database. `docs/hardening.md` defines the pro budgets: 4
active jobs per kind, 40 jobs per minute and 200 tutor turns per day.

### PAY-1: Subscriptions through a payment gateway webhook

- **Impact H, effort L, P1.**
- **Why.** The product has a paid tier and no way to sell it. Hand-edited
  plans have no record of who paid, for which period or when the plan should
  lapse.
- **Scope.** Add a `subscriptions` table (account, provider, provider
  subscription ID, status, `current_period_end`) and a
  `payment_events` ledger keyed by the provider event ID. Add
  `POST /v1/billing/checkout` with an Idempotency-Key, which returns a
  provider checkout reference, and `POST /v1/billing/webhook`, which checks
  the provider signature over the raw body. The plan is derived in a single
  transaction from the active subscription, never from checkout success on
  the client. A daily worker downgrades lapsed subscriptions. The gateway
  must support UPI and Indian cards (for example Razorpay or Cashfree). The
  owner chooses the provider and the price. The webhook secret comes from the
  environment.
- **Tests.** Signature rejection, duplicate and out-of-order webhook events,
  replayed checkout, lapse and downgrade with a shifted clock, and plan
  isolation between accounts. Add contract tests for the new operations and
  run oasdiff.
- **Depends on.** ADM-1 for manual grants and support. NOT-1 so receipts
  reach an address the user has proved they own.

### PAY-2: Invoices, refunds and reconciliation

- **Impact M, effort M, P2.**
- **Why.** Indian GST invoicing and refunds are needed once revenue exists.
  The llm_orchestration cost ledger records spend per account, but nothing
  compares it with revenue per plan.
- **Scope.** Store invoice references from the provider (not our own PDFs at
  first). Add an admin refund action through ADM-1 that writes to the audit
  log. Add a nightly job that compares the provider settlement report with
  `payment_events`. Account export and the 30-day purge must cover billing
  rows. Tax records that the law requires us to keep need an owner decision,
  recorded in `privacy-decisions.md`, before they are kept beyond the purge.

## Notifications

**Digest.** The old backend had a `push_tokens` table and
`POST/DELETE /user/push-token`. The Expo app depended on
`expo-notifications`. Nothing sent email.

**Today.** There is no channel outside the app. `privacy-decisions.md`
section 3 says to send nothing outside the app for deletion. Registration
returns the same `{"accepted":true}` for new and existing emails, so we never
prove that a user owns the address. No password reset exists, and
`POST /v1/account/restore` requires the password. A user who forgets their
password loses the account and cannot restore it during the 30-day grace
period.

### NOT-1: Email channel for verification and password reset

- **Impact H, effort M, P1.**
- **Why.** Forgotten passwords permanently lock users out. Payments and
  support need a verified address.
- **Scope.** Add a transactional email provider behind a small client in
  `src/clients/`, with the key in the environment. Add single-use, hashed and
  expiring tokens in a new table for verification and reset. Add
  `POST /v1/auth/password-reset` with a response that does not reveal
  whether the email exists, per-email and per-IP limits matching login, and
  `POST /v1/auth/password-reset/confirm`, which revokes every session.
  Outbound messages go through a job row and the queue so a provider outage
  does not fail the request. Ask the owner whether a reset email may be sent
  to an account that is pending deletion. The current decision covers only
  deletion notices.
- **Tests.** Enumeration-safe responses, token reuse and expiry, session
  revocation after reset, retry when the provider fails, and no token in
  logs.

### NOT-2: Android push for finished jobs and due reviews

- **Impact M, effort M, P2.**
- **Why.** Grading and PDF jobs take minutes and the app polls. Spaced
  review only works if the user comes back when cards are due.
- **Scope.** Add a `push_devices` table that cascades on account deletion
  and appears in the export. Add register and unregister routes and a sender
  worker using FCM, with credentials in the environment. Message bodies carry
  a job ID or a count, never content. Due-review reminders need the review
  schedule on the server, or a local Android notification computed from Room.
  The local option needs no backend work and is preferred unless the owner
  wants cross-device reminders.
- **Tests.** Token rotation, a token removed when FCM reports it invalid,
  purge cascade, opt-out, and no content in the payload.

## Content pipeline

**Digest.** A separate Supabase project held the question bank: a
`questions` table with taxonomy, NTA marking, solutions, `content_hash`
dedup and `embedding vector(384)` from `all-MiniLM-L6-v2` with an HNSW
index. There were PYQ papers (`jee_papers`), a manifest preloaded at boot,
and internal search, by-ids and embedding routes for the model layer. The
digest says the embedding model name "must never drift" between services.

**Today.** The backend has no question, paper, lesson, roadmap, mastery or
flashcard tables or routes. `openapi.json` has 28 operations covering auth,
account, tutor, usage, jobs, evaluations, PDFs, health and readiness.
`src/workers/worksheet.ts` builds worksheets from hard-coded templates for
three topics (electrostatics, optics, quadratics) and generic prompts for
anything else. The lane Postgres image has pgvector. The backend's own test
database (`postgres:18-alpine`) does not.

### CON-1: Question bank schema and import job

- **Impact H, effort L, P1.**
- **Why.** The question bank with pgvector search and PYQ papers is part of
  the product surface in `AGENTS.md`. Worksheets, practice, offline packs and
  grading by question ID all depend on it.
- **Scope.** Add a migration for `questions`, `question_assets` and
  `papers` in the backend schema, with `content_hash` unique,
  `embedding_model` stored on each row, and an HNSW index. Add an admin-only
  import job (ADM-1) that takes a versioned JSONL bundle, validates it, dedups
  by hash and records an import row with counts. Embeddings come from
  llm_orchestration over signed HTTP, with the model name pinned in one
  setting that both services check at startup. Add read routes for search,
  by IDs, papers and facets, with per-plan rate limits. Switch the test
  database to an image with pgvector. Importing the source data needs
  confirmation that we have the rights to it. The digest does not say where
  the TotalEducationn corpus came from.
- **Tests.** Import is idempotent and rejects a model mismatch, search
  filters work against real pgvector, and contract tests cover the new
  operations. Benchmark the vector index on a representative paper count, as
  `plan.md` already requires before launch.

### CON-2: Generate worksheets from the question bank

- **Impact H, effort M, P1.**
- **Why.** Three hard-coded topics do not make a JEE product. The digest's
  worksheet and PYQ PDF flows selected real questions with answer keys.
- **Scope.** The worksheet worker selects by subject, chapter, difficulty
  and exclusions, keeps the current job contract and falls back to the
  templates when the bank is empty. Results reference question IDs so the PDF
  and grading paths can reuse them.
- **Tests.** Deterministic selection for a seed, no repeated questions, and
  the existing smoke PDF check still passes.

### CON-3: Content review queue and grading `needs_review`

- **Impact M, effort M, P2.**
- **Why.** The digest's verify phase flagged grades as `needs_review` when
  the two models disagreed, and teachers could override marks. Imported
  questions also contain errors that users will report. Neither has a review
  path today.
- **Scope.** Add a report route on questions and grading results, an admin
  queue (ADM-1), and an override that re-totals from stored per-question
  results, as the old orchestrator did. Every change is written to the audit
  log.

## Analytics

**Digest.** No product analytics anywhere. The digest names the funnel that
matters: signup, then first chat, then first evaluation.

**Today.** Prometheus counters by route and status class, and structured
logs with `request_id` and `account_id`. Nothing answers how many new
accounts reach a first tutor turn or a first finished job.

### ANA-1: Activation funnel from existing tables

- **Impact M, effort S, P1.**
- **Why.** Launch decisions need activation and retention numbers. The data
  already exists in `accounts`, `tutor_turns` and `jobs`, so this needs no
  new collection and no new privacy decision.
- **Scope.** Add a read-only SQL view or admin route (ADM-1) that returns
  weekly cohorts: registered, first tutor turn within 7 days, first finished
  job within 7 days, and active in week 2. It returns only aggregates, with
  cohorts under 10 accounts suppressed. Run it on a replica or off-peak.
- **Tests.** Fixture accounts with known timelines give exact counts.
  Suppression works. Deleted accounts drop out after purge.

### ANA-2: First-party product events with retention

- **Impact M, effort M, P2.**
- **Why.** Some questions cannot be answered from domain tables, such as
  which screen leads to an upgrade or where voice sessions are abandoned.
- **Scope.** Add `POST /v1/events` with a closed event-name enum in the
  OpenAPI contract, batched, rate-limited and free of content, and an
  `events` table that cascades on account deletion and is purged by
  `RETENTION_DAYS`. Use no third-party SDK in web or Android. The owner must
  first add analytics to `privacy-decisions.md` and to the registration copy
  that lists what is stored.

## Parental and school accounts

**Digest.** No parental or institution features. The evaluation workflow,
with scheme generation, script upload and teacher override, was built for a
teacher grading a class.

**Today.** `privacy-decisions.md` section 2 admits only users who attest
they are 18 or over and says: "No parental-consent flow. There are no minors
on the platform, so do not build one." Roles are `student` and `admin`.

### PAR-1: Parental accounts and consent

- **Won't do** under the current owner decision.
- **Why.** A parent account implies minors on the platform, which the owner
  ruled out. If the decision changes, India's DPDP Act requires verifiable
  parental consent for users under 18. That would mean reworking
  registration, retention, analytics and grading-data handling across every
  repository, so it would be a new milestone, not a backlog item.

### SCH-1: School and coaching institute accounts

- **Impact M, effort L, P3 (blocked on an owner decision).**
- **Why.** Coaching institutes are a likely sales channel, and the grading
  pipeline already fits a teacher. Most school and coaching students
  preparing for JEE are 16 or 17, so this conflicts with the 18+ rule unless
  the offer is limited to adult cohorts such as droppers and repeaters.
- **Scope, if approved.** Add `organizations` and `memberships`
  (owner, teacher, student) tables, with the role read from our own table as
  the current plan and role are. Add seat-based plans through PAY-1. Teachers
  can see a student's evaluations only while both belong to the
  organization. Students must be able to leave, export and delete. The owner
  decides who controls the data of a student who leaves.

## Offline packs

**Digest.** Not present. The Expo app had no offline mode.

**Today.** The Android app stores the user's own library and flashcards in
Room with SQLCipher and supports offline review (RELEASE.md). Offline review
on a physical device is unverified. Nothing on the server packages content
for download.

### OFF-1: Versioned offline content packs for Android

- **Impact M, effort L, P2.**
- **Why.** Many JEE students study with poor connectivity. A downloadable
  pack of a chapter's questions, solutions and starter flashcards makes
  practice work without the tutor.
- **Scope.** A pack-build job reads CON-1 data and writes a versioned,
  content-addressed bundle with a manifest, a SHA-256 hash and a signature
  from a key held in the environment. Add `GET /v1/packs` and a download
  route with `ETag` and range support. Packs hold reference data only, so the
  90-day retention rule does not apply to them. Answers recorded offline sync
  back through an idempotent batch route keyed by a client ID.
- **Tests.** The manifest matches the contract. A tampered bundle is
  rejected by the Android verifier. Duplicate sync batches apply once.
- **Depends on.** CON-1. The Android work happens in 5thbrain-android under
  its own plan.

## Admin tooling

**Digest.** No admin surface. The closest thing was
`POST /api/jee-pyq/manifest/refresh`, open to any signed-in user at one call
per minute.

**Today.** `accounts.role` accepts `admin` and `/v1/auth/me` returns it, but
no route checks it. Support work such as granting pro, finding an account,
stopping a runaway job or reviewing a deletion means running SQL on
production. Nothing records who did what.

### ADM-1: Admin API with an append-only audit log

- **Impact H, effort M, P0.**
- **Why.** Production SQL by hand is the riskiest way to run support, and it
  leaves no record. Payments, content import and review all need a safe
  operator path.
- **Scope.** Add an `admin_audit` table (actor, action, target, request ID,
  time, no content) and the `/v1/admin` routes: account lookup by email
  without content, plan change, session revocation and cancelling a pending
  deletion. Each route checks `role = 'admin'` from PostgreSQL. A
  `requireAdmin` hook returns 403 with a new `FORBIDDEN` code. The closed
  enum in `src/errors.ts` has no such code today, so adding it goes through
  the oasdiff gate. Granting the
  admin role stays a SQL step with two people present, documented in the
  runbook. Expose the routes only through an internal ingress path. They
  still appear in `openapi.json` under an `admin` tag.
- **Tests.** Student tokens get 403, each action writes exactly one audit
  row, a plan change takes effect on the next request, and the audit log is
  included in neither export nor purge.

### ADM-2: Job operations: inspect, retry, cancel

- **Impact M, effort S, P1.**
- **Why.** Jobs fail and leases expire. RELEASE.md lists job cancellation as
  open, and today a stuck job holds the user's single free slot.
- **Scope.** Add admin routes to list jobs by status and age, requeue a
  failed job with the same job ID (downstream calls already use stable IDs)
  and cancel a queued or running job. Cancelling frees the admission slot.
  Each action is audited.
- **Tests.** Requeue is idempotent, a stale worker cannot complete a
  cancelled job, and admission counts drop after cancel.

## Observability

**Digest.** The old backend logged with `morgan` only. There was no tracing
across hops, no error reporting and no alerting.

**Today.** The backend serves Prometheus text on `GET /metrics`
(`http_requests_total`, `http_request_duration_seconds`, `job_queue_depth`,
`job_failures_total`, `budget_rejections_total` and purge counters).
Structured logs carry `request_id` across all services, and the smoke proves
it. The lane stack has an `observability` profile with an OTel collector,
Prometheus, Grafana dashboards and Jaeger. However:

- `deploy/lane/compose/observability/prometheus.yml` scrapes only the
  collector and MinIO, not the backend's `/metrics`.
- The dashboards query OTel names such as
  `http_server_request_duration_seconds` with `service_name` and
  `http_route` labels. The backend's metrics use different names and labels,
  so the backend panels stay empty.
- There are no alert rules. `STATUS-infra.md` lists them under Next.
- The backend emits no traces. Its package has no OTel dependency.

### OBS-1: Scrape backend `/metrics` and fix the dashboard queries

- **Impact H, effort S, P0.**
- **Why.** The dashboards exist but show nothing for the only public
  service. Operators would find out about an outage from users.
- **Scope.** Add a scrape job for `website_backend:8080/metrics` on the
  internal network. Then either add recording rules that map backend names
  to the dashboard names, or change the backend panels to query the
  Prometheus names directly. Changing the panels is simpler and avoids
  emitting the same metric twice. Keep `/metrics` off public ingress, as
  `plan.md` requires.
- **Tests.** A CI check that runs every dashboard expression against a
  Prometheus that has scraped a test backend and fails on empty results.

### OBS-2: Alert rules for errors, queue age, sockets and backups

- **Impact H, effort S, P0.**
- **Why.** Metrics without alerts get looked at only after an incident.
- **Scope.** Add Prometheus rules for the 5xx ratio per route over 5
  minutes, `job_queue_depth` (maximum across replicas, per `plan.md`) above a
  threshold for 15 minutes, a growing `job_failures_total`, `/v1/ready`
  failing, the collector down, and a backup older than 26 hours (from a
  metric written by BAK-2). Route alerts to one on-call channel. Add
  `promtool test rules` fixtures to CI.

### OBS-3: OpenTelemetry traces in the backend

- **Impact M, effort M, P2.**
- **Why.** `request_id` lets us join logs, but it gives no timing breakdown
  across the backend, llm_orchestration and pdf_katex. Tutor first-token
  latency and grading phases are hard to diagnose without spans.
- **Scope.** Add the OTel Node SDK with Fastify, `pg` and `undici`
  instrumentation, and a `traceparent` header on signed calls. That header
  is not part of the HMAC input, so check `internal-auth.md` and add it to
  the signature if peers must trust it. Add spans for socket turns and job
  attempts with the job kind. Attributes carry no content or email.
  Sampling is set by environment. Error reporting for web and Android is
  tracked in those repositories.

## Backups and restore drills

**Digest.** The old system relied on Supabase with no backup or restore
procedure in the repositories.

**Today.** Two runbooks describe `pg_dump` and restore:
[RUNBOOK.md](RUNBOOK.md) for the backend release stack and
`deploy/lane/runbooks/backup-restore-drill.md` for the full stack, which
also mirrors MinIO. The lane drill was run against Compose while it was
written. Gaps:

- No schedule runs the backup. `STATUS-infra.md` lists the cron or systemd
  timer as Next.
- No drill has run on production data (RELEASE.md, "Not verified").
- The two runbooks restore different scopes. `RUNBOOK.md` restores the
  backend's database with `-U postgres -d postgres`. The lane drill restores
  the shared database with the `app` and `orchestration` schemas
  (`deploy/platform/stack/postgres/10-roles-and-schemas.sh` creates `app`
  for website_backend). RELEASE.md calls the backend's schema
  `website_backend`, which does not match that script.
- The lane drill keeps 14 nightly and 8 weekly dumps, so data can survive
  for about 8 weeks after the 30-day hard delete or the 90-day retention
  delete. RELEASE.md notes that "backups are not covered by any purge".
- `deletion_audit` stores only a timestamp and counts, so after a restore
  nobody can tell which accounts must be erased again.

### BAK-1: Replay erasures after a restore

- **Impact H, effort S, P0.**
- **Why.** Restoring a dump from before a purge brings back accounts the user
  asked us to delete, and their data. That breaks the owner's deletion
  decision, and DPDP erasure duties apply as well. Pending deletions and
  90-day retention re-apply on their own after a restore because their
  timestamps come back with the data. Completed purges do not.
- **Scope.** Add an `erasure_ledger` table holding
  `sha256(account_id || pepper)` and the purge time, with the pepper in the
  environment. The table is kept outside backups' retention window, either by
  copying it off-host with every purge or in a separate small store. After any
  restore, a `migrate`-style step deletes every account whose hash is in the
  ledger before the API starts. Document the step in both runbooks. Ask the
  owner to approve the ledger, because it keeps a pseudonymous record of
  deleted accounts. Retention for the ledger itself should match the oldest
  backup.
- **Tests.** Purge an account, restore a dump taken before the purge, run
  the replay, and the account and its cascaded rows are gone. Running it
  twice is safe. An account without a hash in the ledger is untouched.

### BAK-2: Scheduled backup with off-host copy and a recorded drill

- **Impact H, effort M, P0.**
- **Why.** A backup nobody has scheduled or restored is not a backup, and
  the runbook drill has never touched production.
- **Scope.** Add a container or timer in `deploy/` that runs the nightly
  `pg_dump -Fc`, the roles dump and the MinIO mirror, encrypts them, copies
  them off-host and writes a `backup_last_success_timestamp` metric for
  OBS-2. Set retention so the oldest dump is no older than 30 days, so
  backups age out within the deletion grace period, unless the owner
  approves BAK-1 and a longer window. Pick one runbook as the source of truth
  for the shared stack and correct the schema name in RELEASE.md.
  Run the first drill on staging, record restore time (RTO), backup age
  (RPO) and row-count differences in `docs/`, then repeat monthly.
- **Tests.** A CI job that dumps a seeded test database, restores it into a
  fresh container, compares counts per table and checks that `migrations`
  matches the files in `migrations/`.

### BAK-3: Point-in-time recovery for PostgreSQL

- **Impact M, effort M, P2.**
- **Why.** Nightly dumps lose up to 24 hours of answer scripts, grades and
  chat. Recovering from a bad migration may need a state from minutes
  before it.
- **Scope.** Add WAL archiving with a tool such as pgBackRest or WAL-G to
  off-host storage, set an RPO target with the owner, and add a drill
  that recovers to a timestamp. BAK-1 must run after every point-in-time
  recovery too.

## Items in the digest already covered

These digest findings for website_backend are done, so they have no
backlog entry: a migration runner with a ledger (`migrations/`,
`src/migrate.ts`), a Dockerfile and deploy manifests, graceful SIGTERM
drain, the readiness probe `/v1/ready`, route and socket integration tests,
a generated OpenAPI contract with oasdiff, durable job rows with
Idempotency-Key, per-account concurrency limits on expensive work, and
retention and deletion for backend storage.

## External requirements for production

Checked on 29 December 2026 against providers' and regulators' own pages.
A news report is cited only where no official page could be fetched.
Source text is paraphrased, not quoted. Each finding names the backlog item
it changes. This is engineering input, not legal or tax advice: the owner
confirms obligations with counsel before launch.

### Payment gateways in India

- **RBI e-mandates.** The RBI's [Digital Payments – E-mandate Framework, 2026](https://www.rbi.org.in/Scripts/BS_ViewMasDirections.aspx?id=13374)
  of 21 April 2026 replaces the earlier circulars and covers cards, PPIs and
  UPI. Registering a mandate and the first charge need an additional factor
  of authentication (AFA). Later charges up to ₹15,000 each need none. The
  issuer sends a notice at least 24 hours before each debit, and the
  customer can opt out of one charge or the whole mandate. For PAY-1, a
  renewal can be skipped by the customer, so `subscriptions` needs a failed
  renewal state and the lapse worker must not assume `current_period_end`
  moves forward. A price above ₹15,000 per charge would need AFA on every
  renewal. The issuer sends the pre-debit notice, so NOT-1 does not.
- **Razorpay webhooks.** Per [Validate and Test Webhooks](https://razorpay.com/docs/webhooks/validate-test/),
  `X-Razorpay-Signature` is a hex HMAC-SHA256 of the raw body keyed by the
  webhook secret. Duplicates are expected and carry the same
  `x-razorpay-event-id`, delivery order is not guaranteed, and retries after
  a secret rotation are signed with the old secret. Localhost and common
  tunnels are blocked as webhook URLs. The [subscription events](https://razorpay.com/docs/webhooks/subscriptions/)
  include `charged`, `pending` (a charge failed and is being retried) and
  `halted` (retries are exhausted). For PAY-1, key `payment_events` on the
  event ID header, verify the signature before JSON parsing, keep the
  previous secret during rotation, and have the owner choose whether
  `pending` keeps pro as a grace period. CI signs fixtures locally. The live
  check needs a public staging URL.
- **Cashfree webhooks.** Per [Payloads and Signatures](https://www.cashfree.com/docs/api-reference/webhooks/payloads-and-signatures),
  `x-webhook-signature` is a base64 HMAC-SHA256 over `x-webhook-timestamp`
  followed by the raw body, keyed by the client secret. The encoding, signed
  input and key all differ from Razorpay, so PAY-1 needs one verifier per
  provider behind the same webhook route. Only Cashfree sends a timestamp
  that allows a replay window. With Razorpay, the event ID ledger is the only
  replay defence.
- **Google Play billing.** The [Payments policy](https://support.google.com/googleplay/android-developer/answer/10281818)
  requires Play's billing system for in-app digital goods and services in
  apps distributed on Play. For India, [alternative billing](https://support.google.com/googleplay/android-developer/answer/13306652)
  may be offered only alongside Play's billing. Google reduces its service
  fee by 4% for those payments and requires PCI DSS certification and
  reporting of each transaction within 24 hours. India is not listed in the
  newer [billing choice program](https://support.google.com/googleplay/android-developer/answer/17161464).
  PAY-1 as scoped only covers web checkout. If the Android app sells pro,
  the backend must also verify Play purchases and write them to the same
  `subscriptions` table under a `google_play` provider. The owner decides
  whether the app sells at all.

### Notification providers

- **Email deliverability.** Gmail's [Email sender guidelines](https://support.google.com/mail/answer/81126)
  require SPF or DKIM, valid reverse DNS, TLS and a spam rate below 0.3%
  from every sender. Senders of more than 5,000 messages a day also need
  SPF, DKIM, DMARC (`p=none` is enough) and an aligned From domain. Marketing
  mail needs one-click unsubscribe. DKIM keys must be at least 1024 bits, and
  Google recommends 2048. For NOT-1, verification and reset mail is not
  marketing, but the sending domain needs SPF, DKIM and DMARC before launch.
  Add these DNS records to the runbook's release checks.
- **Android push.** FCM [deprecates registration tokens](https://firebase.google.com/docs/cloud-messaging/migrate/tokens-to-fids)
  on all platforms in favour of Firebase Installation IDs (FIDs). Sends
  target `fid`, and the Node Admin SDK needs 14.1.0 or later. The
  [registration guide](https://firebase.google.com/docs/cloud-messaging/manage-tokens)
  asks servers to update a timestamp on every upload. Android registrations
  expire after 270 days of inactivity, and an `UNREGISTERED` response means
  the record can be deleted. Since Android 13, posting notifications needs
  the [POST_NOTIFICATIONS](https://developer.android.com/develop/ui/compose/notifications/notification-permission)
  runtime permission. For NOT-2, `push_devices` stores an FID with
  `last_registered_at`, registration is an idempotent upsert on every app
  start, and a cleanup job removes rows older than 270 days. Push is opt-in,
  so nothing required may depend on it, which supports local reminders.
- **SMS.** TRAI's [advice to senders](https://trai.gov.in/advice-to-senders)
  requires every bulk sender, OTP and transactional senders included, to
  register on DLT as a principal entity, register a header and a content
  template for each message, and pass those IDs with every message. No
  backlog item uses SMS. Adding phone OTP later needs DLT registration first,
  with templates and their IDs kept in configuration.
- **WhatsApp.** The [WhatsApp Business Platform](https://developers.facebook.com/documentation/business-messaging/whatsapp/pricing)
  has charged per delivered message since 1 July 2025, by category and
  country. Messages a business starts must use templates, and Meta may change
  rates each quarter. It is a paid channel and should not be added before
  NOT-1 and NOT-2 show demand.
- **Breach notices.** India's DPDP Rules were [notified in November 2025](https://www.pib.gov.in/PressReleasePage.aspx?PRID=2190014)
  with an 18-month phased timeline. After a personal data breach, affected
  users must be told promptly what happened, the likely consequences, the
  steps taken and a contact. NOT-1's email channel is the only way to reach
  them. `privacy-decisions.md` section 3 rules out outside messages only for
  deletion, so the owner should record breach notices as allowed.

### Content pipeline sources

- **JEE Main marking.** The NTA's [JEE (Main) 2026 Information Bulletin](https://cdnbbsr.s3waas.gov.in/s3f8e59f4b2fe7c5705bf878bbd494ccdf/uploads/2025/10/202510311145384616.pdf)
  (section 2.4) gives Paper 1 75 questions for 300 marks: 20 MCQs
  and 5 numerical questions per subject. Both sections score +4, −1 and 0.
  Numerical answers are integers, rounded to the nearest integer. After key
  challenges, a question with several correct options gives +4 to anyone who
  marked one of them, and a dropped question gives +4 to every candidate in
  that shift. For CON-1, store the answer type, a set of accepted options,
  a dropped flag and a provisional or final key version on each question.
  Papers are per date and shift, not per year. Store marking per section so
  JEE Advanced papers fit the same schema.
- **Answer key revisions.** The Session 1 final key [dropped nine questions](https://economictimes.indiatimes.com/news/new-updates/jee-main-2026-session-1-results-declared-direct-link-scorecard-questions-dropped-steps-to-download-and-view-result/articleshow/128409026.cms)
  (news report). NTA lists them by its own question ID per shift, with
  different IDs for centres outside India. CON-1 should store the NTA ID as
  an external reference, unique per paper. Key revisions are then imported
  as updates keyed by that ID, separate from `content_hash`.
- **JEE Advanced papers.** The official [archive](https://jeeadv.ac.in/archive.html)
  listed papers for 2019 to 2026 on the date checked. Neither the archive
  nor the bulletin grants reuse rights, so the rights check in CON-1 stays
  open.
- **Vector search.** The [pgvector README](https://github.com/pgvector/pgvector/blob/master/README.md)
  indexes `vector` up to 2,000 dimensions with HNSW, so 384 fits. The index
  serves only an ascending `ORDER BY` on a distance operator with a `LIMIT`.
  HNSW scans can return fewer rows than the limit, and iterative index scans
  fix this. pgvector 1.0 turns them on by default but slows queries that
  filter on distance. For CON-1, filtered search by subject and chapter needs
  a test that a filtered query fills its limit. Pin the pgvector version in
  the test image and build the index after the first import.
- **Embeddings.** The [all-MiniLM-L6-v2 model card](https://huggingface.co/sentence-transformers/all-MiniLM-L6-v2)
  says input over 256 word pieces is truncated. Long solutions would lose
  their tail without any error. CON-1 embeds the stem and options only,
  records the embedded fields with `embedding_model`, and flags items over
  the limit.
- **Math rendering.** [KaTeX's security notes](https://katex.org/docs/security)
  recommend sanitizing output anyway, `maxSize` and `maxExpand` against
  abusive input, and keeping `trust` off for commands such as
  `\includegraphics`. Error messages can contain unescaped LaTeX. For CON-1
  and CON-3, the import job rejects formulas that fail to parse, and
  reported text is escaped before display.
