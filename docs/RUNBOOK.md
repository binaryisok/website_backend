# Website backend operations

This file has two parts: the five incidents most likely to page you, then
the operations reference (local stack, deployment, backup, rollback, release).

## Incidents

The commands assume the release stack from
[Backend release deployment](#backend-release-deployment), run from the
repository root on the stack host with the same environment the stack was
started with:

```sh
function study_stack() { docker compose -f deploy/docker-compose.yml "$@"; }
export B=http://127.0.0.1:${PORT:-3000}
```

The API writes one JSON line per request and per job attempt to stdout. The
`jq` filters below read them from `study_stack logs --no-log-prefix`.
Request IDs, account IDs, timestamps and counts in the expected output differ
on your host. The field names, codes and values in quotes are exact.
Always start with the same two checks:

```sh
study_stack ps -a --format 'table {{.Service}}\t{{.Status}}'
curl -sS $B/v1/status; echo
```

A healthy stack prints

```text
SERVICE   STATUS
api       Up 2 hours (healthy)
db        Up 2 hours (healthy)
migrate   Exited (0) 2 hours ago
{"status":"ok","checked_at":"2026-12-29T23:08:04.236Z","components":{"database":"ok","tutor":"ok","renderer":"ok"}}
```

A component reads `not_configured` when its URL is unset in this
deployment. `/v1/status` allows 30 requests a minute per client IP, so do
not loop on it. Use `/v1/ready` for repeated checks.

| Alert or symptom | Incident |
| --- | --- |
| BackendUnavailable, `api` unhealthy, every route 500 or 503 | [1. API down or not ready](#1-api-down-or-not-ready) |
| Deploy hangs or fails, `api` stays `Created` | [2. Migration failed during a deploy](#2-migration-failed-during-a-deploy) |
| BackendHighErrorRatio on some routes, API otherwise up | [3. 5xx responses on some routes](#3-5xx-responses-on-some-routes) |
| JobQueueBacklog, JobFailuresIncreasing, jobs stuck in `queued` | [4. Jobs pile up or fail](#4-jobs-pile-up-or-fail) |
| TutorUpstreamDown, TutorSocketErrors, tutor replies fail | [5. Tutor turns fail](#5-tutor-turns-fail) |

### 1. API down or not ready

The BackendUnavailable alert fires when the `/metrics` scrape fails for
2 minutes. `/metrics` counts the job queue in PostgreSQL, so the scrape
also fails when the API process is up but the database is not.

Check liveness, then readiness:

```sh
curl -sS -w ' HTTP %{http_code}\n' $B/v1/health
curl -sS -w ' HTTP %{http_code}\n' $B/v1/ready
```

| Output | Meaning | Go to |
| --- | --- | --- |
| `{"status":"ok"} HTTP 200` twice | API and database are fine. The scrape path or Prometheus is the problem. | Check Prometheus targets |
| `curl: (7) Failed to connect ... Could not connect to server` | The API process is not listening. | Step A |
| `{"status":"ok"} HTTP 200`, then `{"code":"INTERNAL_ERROR","message":"Database not ready","details":{},"request_id":"..."} HTTP 503` | The API runs but cannot query PostgreSQL within 2 seconds, or migrations are missing. | Step B |

**Step A: the API process is not running.** Read why it stopped:

```sh
study_stack ps -a api
study_stack logs --no-log-prefix --tail 30 api
```

A clean start ends with `{"event":"listening","port":3000}`. These startup
errors are configuration faults, fixed in the deployment secret store and
then applied with `study_stack up -d --wait api`:

| Log line | Fix |
| --- | --- |
| `Error: DATABASE_URL and JWT_SECRET required` | Inject JWT_SECRET and POSTGRES_PASSWORD. Compose usually refuses first with `error while interpolating services.api.environment.JWT_SECRET: required variable JWT_SECRET is missing a value: required`. |
| `Error: Service URL and HMAC secret required` | Set both LLM_URL and LLM_HMAC_SECRET, or both PDF_URL and PDF_HMAC_SECRET, or neither. |
| `Error: PDF_AUTH_KEY required` | PDF_URL is set without PDF_AUTH_KEY. |
| `Error: ERASURE_PEPPER must be at least 32 characters` | Restore the production pepper. Never replace it with a new value, or replayed erasures stop matching. |

If `api` shows `Created` and was never started, the migrate job failed:
go to incident 2. If the last line is `{"event":"shutdown.started"}`,
someone stopped the container; start it with `study_stack up -d --wait api`.

**Step B: the database is unreachable or full.**

```sh
study_stack ps -a db
study_stack exec -T db pg_isready -h 127.0.0.1 -U postgres
study_stack exec -T db df -h /var/lib/postgresql
study_stack logs --no-log-prefix --tail 50 db | grep -Ei 'panic|fatal|no space'
```

Expected when PostgreSQL is healthy:

```text
127.0.0.1:5432 - accepting connections
```

- `db` shows `Exited` or `pg_isready` prints `no response`: run
  `study_stack up -d --wait db`. The API reconnects without a restart.
  While the database was away the API logged `Idle database connection lost`
  and the job worker logged `{"event":"worker.poll_error"}` every 500 ms.
  Both stop once it is back.
- `df` shows `Use%` at 100% or the db log contains `No space left on device`:
  PostgreSQL stops accepting writes. Free space on the Docker host
  (`df -h /var/lib/docker`, `docker system df`) by removing data that is
  not part of this stack, such as old backup sets already copied off-host
  or unused images. Never delete files under `/var/lib/postgresql`, the
  `data` volume or `pg_wal`. Then `study_stack restart db`.
- `pg_isready` accepts connections but `/v1/ready` still returns 503: the
  schema is behind the image. Compare
  `ls migrations` inside the image (`study_stack run --rm --no-deps migrate ls migrations`)
  with `study_stack exec -T db psql -U postgres -Atc 'SELECT name FROM migrations ORDER BY name'`.
  Missing names mean the migrate job did not run for this image. Run
  `study_stack up -d --wait`, which runs it before the API.

Done when `curl -sS $B/v1/ready` prints `{"status":"ok"}` and `study_stack ps`
shows `api` as `(healthy)`. Compose marks `api` unhealthy after 12 failed
checks 5 seconds apart, and the restart policy does not restart it for that,
so an unhealthy `api` with a running database needs `study_stack restart api`.

Do not change JWT_SECRET while recovering. A new secret invalidates every
access and refresh token and every user sees
`{"code":"UNAUTHORIZED","message":"Invalid credentials or session",...}`.

### 2. Migration failed during a deploy

The migrate job applies every outstanding file in `migrations/` in one
transaction under an advisory lock, and the API starts only after it exits 0.
A failure leaves the old schema in place, because the transaction rolls back.

Symptom on `study_stack up -d --wait`:

```text
 Container deploy-migrate-1 Error service "migrate" didn't complete successfully: exit 1
service "migrate" didn't complete successfully: exit 1
```

```sh
study_stack ps -a --format 'table {{.Service}}\t{{.Status}}'
study_stack logs --no-log-prefix migrate | grep -E '^(error|Error)|erasure.replayed'
```

Expected for a failed run:

```text
SERVICE   STATUS
api       Created
db        Up 3 minutes (healthy)
migrate   Exited (1) 10 seconds ago
```

followed by the first error line, for example
`error: password authentication failed for user "postgres"` (POSTGRES_PASSWORD
differs from the one the volume was created with),
`Error: connect ECONNREFUSED` (database not up) or
`Error: ERASURE_PEPPER must be at least 32 characters`. A successful run
prints exactly one line like
`{"event":"erasure.replayed","ledger_files":0,"ledger_imported":0,"peppered":true,"accounts":0,"rows_removed":0}`.

If the API was replaced by `up` and is now `Created`, users are down. Restore
service first, then debug:

1. Set API_IMAGE back to the previous release digest (see
   [Rollback](#rollback)) and run `study_stack up -d --wait`. The previous
   image finds all of its migrations already applied, so its migrate job
   exits 0 without changes.
2. Check `curl -sS $B/v1/ready` prints `{"status":"ok"}`.
3. Fix the cause (credentials, the pepper, or an SQL error in the new
   migration, which needs a new release) and deploy again.

A migrate job that hangs without exiting is usually waiting for the advisory
lock held by another migrate container, or for a table lock held by a long
transaction. Find it with the `pg_stat_activity` query in incident 3. Never
insert rows into the `migrations` table by hand to skip a file.

### 3. 5xx responses on some routes

BackendHighErrorRatio fires when more than 5% of a route's responses are
5xx for 5 minutes, on routes with at least 15 requests in 5 minutes.
Unexpected errors return `{"code":"INTERNAL_ERROR","message":"Internal server error",...}`
and their details stay out of responses and logs. Find which routes fail:

```sh
study_stack logs --no-log-prefix --since 15m api \
  | jq -Rrc 'fromjson? | select((.status|type)=="number" and .status>=500) | [.route, .code] | @tsv' \
  | sort | uniq -c | sort -rn
```

Expected output, one line per route (a database outage gives this pattern):

```text
     41 /v1/auth/me	INTERNAL_ERROR
      9 /metrics	INTERNAL_ERROR
      3 /v1/ready	INTERNAL_ERROR
```

Every database query from the API waits at most 2 seconds for a pooled
connection (10 connections per process). If the failing lines have
`duration_ms` close to 2000, the requests waited for a connection or a
lock. Look at what holds them:

```sh
study_stack exec -T db psql -U postgres -c "SELECT state, wait_event_type, count(*) FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid() GROUP BY 1, 2 ORDER BY 3 DESC"
study_stack exec -T db psql -U postgres -c "SELECT pid, now() - xact_start AS xact_age, state, wait_event, left(query, 60) AS query FROM pg_stat_activity WHERE datname = current_database() AND state <> 'idle' AND pid <> pg_backend_pid() ORDER BY xact_start LIMIT 5"
```

Expected on a quiet, healthy database:

```text
 state | wait_event_type | count
-------+-----------------+-------
 idle  | Client          |     1
(1 row)

 pid | xact_age | state | wait_event | query
-----+----------+-------+------------+-------
(0 rows)
```

Many `active` rows with `wait_event_type` `Lock`, or one row with an
`xact_age` of minutes (often a manual `psql` session left `idle in transaction`),
point at the blocker. Ask the session's owner to end it, or with approval
run `study_stack exec -T db psql -U postgres -c 'SELECT pg_cancel_backend(<pid>)'`.
If the failures are on `/v1/ready` and `/metrics` too, treat it as
incident 1.

If the database is quiet and only one route fails, take a `request_id`
from the log and follow it in the trace store (OTEL_TRACES_ENABLED) or the
audit log, then compare with the last deploy. Roll back
([Rollback](#rollback)) when the errors started with a new image.

### 4. Jobs pile up or fail

One worker loop runs inside each API process and handles one job at a
time. It claims `worksheet` jobs always, `evaluation` jobs only when
LLM_URL is set and `pdf` jobs only when PDF_URL is set. A grading call can
take up to 180 seconds and a render up to 30, so a slow upstream backs up
every kind behind it. A lease lasts 210 seconds; a crashed attempt becomes
claimable again when it expires. An unreachable upstream, a worksheet error
and an expired lease are retried after 15, then 60 seconds; after
`JOB_MAX_ATTEMPTS` failed attempts (default 3) the job is `failed` with a
`failure_reason` (README, "Job retries and dead letters").

Read the queue by kind and lease state:

```sh
study_stack exec -T db psql -U postgres -c "SELECT kind, count(*) FILTER (WHERE lease_id IS NULL AND available_at<=now()) AS waiting, count(*) FILTER (WHERE lease_id IS NOT NULL AND available_at>now()) AS leased, count(*) FILTER (WHERE lease_id IS NOT NULL AND available_at<=now()) AS lease_expired, min(available_at) FILTER (WHERE available_at<=now()) AS oldest FROM job_queue GROUP BY kind ORDER BY kind"
```

Expected output when evaluation jobs are never claimed:

```text
    kind    | waiting | leased | lease_expired |            oldest
------------+---------+--------+---------------+-------------------------------
 evaluation |       1 |      0 |             0 | 2026-12-29 23:08:24.335512+00
(1 row)
```

An empty result (`(0 rows)`) means nothing is waiting. Then read recent
outcomes, from the database and from the worker log lines:

```sh
study_stack exec -T db psql -U postgres -c "SELECT request->>'kind' AS kind, status, failure_reason, count(*) FROM jobs WHERE created_at > now() - interval '1 hour' GROUP BY 1, 2, 3 ORDER BY 1, 2, 3"
study_stack logs --no-log-prefix --since 1h api \
  | jq -Rrc 'fromjson? | select(.job_id) | [.route, .status] | @tsv' | sort | uniq -c
```

Expected output once an evaluation job has failed three attempts while the
grading service is unreachable:

```text
    kind    |  status   |    failure_reason    | count
------------+-----------+----------------------+-------
 evaluation | failed    | upstream_unavailable |     1
 worksheet  | succeeded |                      |     1
(2 rows)

      1 evaluation	failed
      2 evaluation	retried
```

| Finding | Cause and fix |
| --- | --- |
| One kind only `waiting`, nothing ever `leased`, no log lines for that kind | Its service is not configured: `study_stack exec -T api printenv LLM_URL PDF_URL` prints nothing for it. Set the URL and its secrets and run `study_stack up -d --wait api`. Queued jobs are then processed in order. |
| `leased` stays at 1 and `waiting` grows | The worker is busy with a slow upstream call. Check the upstream as in incident 5 (`renderer` or `tutor` in `/v1/status`). |
| `lease_expired` above 0 for minutes | The worker loop stopped polling or the API restarted repeatedly. Look for `{"event":"worker.poll_error"}` (database errors, incident 1) or restarts in `study_stack ps`. |
| Log status `retried` | The attempt failed for a retryable reason and the job is `queued` again with a backoff. Expected while an upstream is briefly down. |
| Log status `failed` rising, JobFailuresIncreasing | The worker gave up on the job; `failure_reason` says why. `upstream_unavailable` means the upstream stayed down for every attempt; `upstream_failed` and `invalid_output` fail on the first attempt and point at the upstream service itself. `GET /v1/admin/jobs?status=failed` lists `failures` and `failure_reason` per job. |
| Log status `lease_lost` | The attempt outlived its lease and another attempt owns the job. Occasional lines are harmless. |
| Log status `checkpointed` | A grading job saved its remote ID and will be polled again. Normal. |

Failed jobs are final. A client retry with the same Idempotency-Key gets the
same failed job back, so clients resubmit with a new key once the upstream
is back. Do not delete or edit `jobs` or `job_queue` rows to clear a
backlog. Done when `curl -sS $B/metrics | grep '^job_queue_depth'` drops
back toward `job_queue_depth 0`.

### 5. Tutor turns fail

Every tutor turn is relayed over a signed WebSocket to llm_orchestration,
and free-plan turns also call its usage service before admission. When the
orchestrator is down, `/v1/status` reports it:

```text
{"status":"degraded","checked_at":"2026-12-29T23:09:21.047Z","components":{"database":"ok","tutor":"down","renderer":"down"}}
```

Clients on `/v1/tutor/ws` see one of two failures:

- Free plan, refused before the turn starts:
  `{"type":"error","fatal":false,"in_reply_to":"<client_message_id>","error":{"code":"upstream_unavailable",...}}`.
- Pro plan, after `ack` and `message_start`: a `message_end` with
  `"status":"failed"` and empty text. The API logs
  `{"request_id":"...","event":"tutor.upstream_failed"}` for each such turn.

Count the failed turns and check the orchestrator from inside the API
container, which uses the same network path and URL:

```sh
study_stack logs --no-log-prefix --since 15m api | grep -c '"event":"tutor.upstream_failed"'
study_stack exec -T api node -e "fetch(new URL('/v1/health', process.env.LLM_URL),{signal:AbortSignal.timeout(2000)}).then(r=>console.log(r.status),e=>console.log(e.cause?.code??e.name))"
timedatectl | grep -E 'synchronized|NTP'
```

| Output of the `fetch` check | Meaning |
| --- | --- |
| `200` | Reachable. Failures come from the signed call (next paragraph). |
| `ECONNREFUSED`, `ENOTFOUND` or `TimeoutError` | The orchestrator is down or LLM_URL points to the wrong host. Restore it in its own deployment; this repository does not manage it. |
| `503` or another status | The orchestrator is up but unhealthy. Check its own logs and database. |

If the health check returns 200 but turns still fail, the signed upgrade
is being refused. The request must carry an `x-timestamp` within 60 seconds
of the orchestrator's clock and an HMAC made with the shared secret
([internal-auth.md](internal-auth.md)). Expected clock output is
`System clock synchronized: yes` and `NTP service: active` on both hosts.
If LLM_HMAC_SECRET was rotated on one side only, set the same value on both
and run `study_stack up -d --wait api`. TutorSocketBusy (close code 1013) is
an orchestrator capacity limit, not a backend fault.

No data is lost in this incident. Failed turns are stored as failed
messages and count toward the daily quota. Users can send a new turn once
`/v1/status` shows `"tutor":"ok"`.

## Canonical local stack

Use [deploy/lane/compose](../deploy/lane/compose) with Docker Compose 2.20.2+
and Engine 25+, Bash, Python 3, OpenSSL and Node 22. Check out
`website_backend`, `llm_orchestration`, `pdf_katex` and `website_frontend`
as siblings. From the backend root run

```sh
npm ci
cd deploy/lane/compose
./local.sh
docker compose up --build -d --wait --wait-timeout 300
docker compose ps -a
curl -fsS http://127.0.0.1:8080/v1/health
curl -fsS http://127.0.0.1:3000/health
```

The website_backend_migrate job runs before the API. Orchestration migrates on startup.
MinIO initialization exits successfully once. Redis, pgvector, MinIO and
the four apps have health checks. Add `--profile observability` before
`up` for the optional telemetry stack. Run `docker compose down` to stop
while keeping data.

`local.sh` creates a private `stack.env` once and renders per-service files.
Keep it with the volumes. Edit it for source path overrides or to supply
OPENAI_API_KEY for live calls, then rerun the setup commands. Keep the
local stack on loopback with trusted input only. Chromium runs without
its sandbox inside the PDF container. Keep private services off ingress.

## Three-service smoke

From the backend root after `npm ci`, run
`bash deploy/lane/ci-scripts/smoke-stack.sh`. It builds sibling sources
and uses a disposable Compose project with random ports, fresh credentials
and volumes. Set `SMOKE_PREBUILT=1` to reuse the four `jee/*:local` images.
The test requires no provider account. A local HTTPS fixture supplies only
the external model stream. The real orchestrator authenticates the user,
applies its budget and streams through the backend. The test checks two
deltas and completion, polls the PDF job and verifies the Chromium PDF.
It matches a fresh X-Request-ID UUID in structured logs from the backend,
orchestrator and renderer. Compose mounts logging hooks in the latter two.
The script removes its project and volumes on exit.

GitHub Actions runs `nightly-stack` at 20:30 UTC daily. Choose **Run workflow**
or run `gh workflow run nightly-stack.yml -f ref=main` for an immediate run.
Use a ref present in all four repositories. STACK_ORG overrides the sibling
owner and STACK_READ_TOKEN supplies read access for private checkouts.
Push and PR checks use the lane's Node workflow adapted to `npm run check`.

## Backend release deployment

The smaller release manifest below is for backend image verification and
deployment with separately managed upstreams.

Use Docker Compose v2+ on Linux. Run from the repository root with
`function study_stack() { docker compose -f deploy/docker-compose.yml "$@"; }`.
Inject POSTGRES_PASSWORD (random hex), JWT_SECRET (at least 32 random bytes
encoded as hex) and API_IMAGE from the deployment secret store. Keep them
stable across restarts. Supply LLM_URL and LLM_HMAC_SECRET for grading and
tutoring, PDF_URL, PDF_HMAC_SECRET and PDF_AUTH_KEY for rendering.
Use the signed lane entry points described in the README. Keep the
renderer isolated and target pdf_gateway. Update existing stack.env
sections from .env.example before deploying this change.
Without those services jobs stay queued and live tutor turns fail.
Worksheet generation is pending. Keep these features disabled at the edge
until their workers are available.

Authenticate Docker to GHCR with read-only package access. Run
`study_stack pull && study_stack up -d --wait`. PostgreSQL starts first. The migrate job runs
under an advisory lock before the API starts. Check `study_stack ps` and
`curl -fsS http://127.0.0.1:3000/v1/health`. Use `/v1/health` for liveness and `/v1/ready` for database and schema readiness.
`/v1/status` is the public summary for status pages: closed `ok`/`down`/`not_configured` values for
the database, tutor and renderer, cached for 5 seconds and limited to 30 requests a minute per client IP.
Do not use it as a probe.
Terminate TLS at a local proxy forwarding /v1 and WebSocket upgrades.
The password budget sees the immediate peer, so a proxy shares its allowance.
Apply per-client limits there too. Monitor 429s, socket disconnects, oldest
queued work, disk and migration errors.

## Socket drain and backup

Before upgrading, remove traffic and run `study_stack stop api`. SIGTERM announces
drain, allows three seconds for turns, then forces stragglers off. Reconnect
using last_event_id. Compose allows four minutes for leased workers.
Run `umask 077` and `study_stack exec -T db pg_dump -U postgres -Fc postgres > "$BACKUP"`
with BACKUP set to an absolute protected path outside the checkout. Encrypt and
retain off-host. Rehearse restore into an empty isolated database with
`pg_restore -U postgres --exit-on-error -d postgres < "$BACKUP"`.
`deploy/backup.sh` does the dump, a checked restore and the drill for this
stack (PostgreSQL only) and for the platform stack with MinIO. The
`study-backup.timer` in deploy/systemd runs `deploy/backup-offsite.sh`
nightly to encrypt each set and copy it off-host; see
[backup-restore.md](backup-restore.md).


## Admin read access

`/v1/admin/accounts`, `/v1/admin/accounts/{id}`, `/v1/admin/jobs`,
`/v1/admin/usage` and `/v1/admin/audit` are read-only and return 403 unless the caller's
`accounts.role` is `admin`. The API reads the role from PostgreSQL on every
request, so a grant or revoke applies to existing access tokens at once.
There is no API for granting the role. Two people run
`UPDATE accounts SET role='admin' WHERE email='name@example.org'` together (emails are stored in lowercase), and record
who did it and why. Route `/v1/admin/` only through an internal ingress path.
Every admin read, including 401 and 403 attempts, writes one audit line.

The only admin writes are the job actions: GET /v1/admin/jobs/{id} inspects
one job, POST /v1/admin/jobs/{id}/retry requeues a failed job under the same
ID and POST /v1/admin/jobs/{id}/cancel stops a queued or running job (it
ends as `failed` with `failure_reason` `cancelled` and frees the owner's job
slot). POST /v1/admin/accounts/{id}/jobs/cancel cancels every queued or
running job of one account the same way, for example an abusive or
compromised account flooding the queue, and returns the jobs it cancelled.
To stop a runaway job, cancel it; to rerun a dead-lettered job once
its upstream is healthy, retry it. All three are safe to repeat. Each attempt,
including 401, 403, 404 and 409, writes one audit line; the bulk cancel
writes one line per cancelled job, or one line when it cancelled none.

## Audit log

The backend writes audit lines to stdout next to the request logs. Select
them with `"log":"audit"`. Each line follows
[contracts/audit/event.json](../contracts/audit/event.json) and shares
`request_id` with the request log line, or with the purge run's line for
`account.purged`. The audited events are:

- `account.export` (signed-in or credential export, or a download of a
  stored export from GET /v1/account/exports/{id}). The line is written
  when the stream ends: `succeeded`, `failed` if the query fails or the
  client disconnects first, or `rejected` for the 409 credential export.
- `account.deletion_requested` with `sessions_revoked`. The outcome is
  `unchanged` if deletion was already pending.
- `account.restored`: `succeeded`, or `rejected` for the 409 response.
- `account.purged`: written by the purge worker after the erasure commits,
  with `rows_removed`.
- `admin.read`: operation ID, status, the names of the query parameters,
  the number of items returned, and the target account from the `id` path
  parameter or the `account_id` or `target_account_id` filter. For
  `getAdminJob` the target is the job's account and `job_id` names the job.
- `admin.job_retried` and `admin.job_cancelled`: operation ID, status,
  `job_id`, `kind`, `previous_status`, `previous_failure_reason` and
  `failures` before the action, with the job's account as target. The
  outcome is `unchanged` when a repeat found nothing to do and `rejected`
  for 400, 404 and 409.

Account events are only written once the caller is identified, so a wrong
password or missing token writes none. Lines never contain emails, filter
values, tokens or content. They do contain account UUIDs, including the
purged account's. Keep them in the log store, which is separate from the
30-day purge. How long to keep them is an owner decision.

Each line is also stored as one row of the `audit_log` table (migration 015)
with the same fields and `occurred_at`. Triggers refuse UPDATE, DELETE and
TRUNCATE, rows have no foreign key to `accounts`, and neither the export nor
the purge touches them. Admins read them with `GET /v1/admin/audit`
(`listAdminAuditEvents`), newest first with an opaque cursor, filtered by
`event`, `outcome`, `actor_id`, `target_account_id`, `request_id`, `since`
(inclusive) and `until` (exclusive). Each read writes its own `admin.read`
row. If the insert fails the audited request still succeeds, the stdout line
is still written, and stderr gets
`{"log":"audit_write_failed","event":...,"request_id":...}`. Alert on that
line: the table is then missing entries the log store has.

## Rollback

Migration 004 backfills the queue and tutor turns, so stop all old writers.
For a compatible rollback set API_IMAGE to the previous digest and recreate
the API. Returning to pre-004 requires restoring the matching backup to a
fresh volume and switching stacks. Reconcile writes since backup first.
Never delete the live volume during rollback.

## Release and verification

Run `npm ci` with Node 22. From a green main commit matching package.json
and CHANGELOG.md, push a version tag such as v1.0.0. The CI release job
checks ancestry and version, smoke-tests the candidate, pushes to GHCR,
pulls and checks image identity, then smoke-tests the digest before
publishing GitHub release assets. If a job fails after push, withhold
rollout until the release and its image.env exist.

Download the digest with
`gh release download v1.0.0 -p image.env -D /tmp/study-release`
into a fresh private directory and export API_IMAGE using the value in
that file. Verify it names ghcr.io/binaryisok/website_backend at a sha256
digest. Run `docker pull "$API_IMAGE"` then
`bash deploy/test-image.sh "$API_IMAGE"` on a test host. It creates a
random Compose project on loopback port 39101, verifies authentication,
PostgreSQL writes, job replay and socket readiness, sends SIGTERM and
removes only its own database. Use the same digest for deployment.
After cutover check health and confirm login and tutor readiness using a
designated test account. Check configured upstream services separately.

If a legacy image.env references candidate@sha256, push a repair-vX.Y.Z
tag from green main for the affected vX.Y.Z. CI pulls from GHCR on a fresh
runner, tests the registry digest and replaces the asset only if the hash
is unchanged. This leaves the image and original version tag intact.

## Release probe on 2026-12-29

Pulled ghcr.io/binaryisok/website_backend:v1.0.0 and compared the digest
with the GitHub release image.env. Both identified
`sha256:39daf1120b61161a85f7cf1ceab27e01946d8db214d166c24f05a3a3d457a906`.
On a fresh Compose database, GET /v1/health returned 200 with
`{"status":"ok"}`. GET /health returned 404 (NOT_FOUND). Configure probes
with the version prefix or explicitly rewrite the external path at the proxy.

## Migration verification

For upgrades drain and back up first, then pull and start as above.
The one-shot migrate job applies outstanding migrations/*.sql in filename order in one
transaction. Compare the filenames with the output of
`study_stack exec -T db psql -U postgres -c 'SELECT * FROM migrations ORDER BY name'`.
On failure inspect migration errors and correct
the cause before retrying. Failed transactions roll back automatically.
Never edit the ledger to bypass a failure.

## Moving the database to pgvector

Migration 020 (CON-1 question bank) needs the `vector` extension, so the
`db` service runs `pgvector/pgvector:1.0.0-pg18-trixie` instead of
`postgres:18-alpine`. Do not start the new image on the old volume. The
alpine image sorts text with musl and the new one with glibc, so text
indexes built under one are wrong under the other. Migration 020 refuses
such a database with `database has no recorded collation version` (SQLSTATE
55000) and rolls back. Move the data with a dump instead:

1. Drain the old stack and take a backup with `deploy/backup.sh backup`.
2. Dump the database from the old `db` container with
   `study_stack exec -T db pg_dump -U postgres -Fc postgres > "$BACKUP"`.
3. Follow [Restore drill and cutover](#restore-drill-and-cutover) with the
   new release's deploy/docker-compose.yml and a new project name. The
   restore rebuilds every index under glibc and the migrate step then
   applies 020.
4. Keep the old volume until the cutover is signed off.

## Restore drill and cutover

Keep the original project stopped for a recovery cutover. For a drill use
an isolated host with outbound integrations disabled. Set BACKUP to the
protected dump path, verify its checksum against the backup record and
export API_IMAGE for the matching release. Choose a new unused project
name and loopback port. In a separate shell with the same secrets run

```bash
export PORT=39102
function recovery_stack() { docker compose -p study-recovery -f deploy/docker-compose.yml "$@"; }
recovery_stack up -d --wait db
recovery_stack exec -T db pg_restore -U postgres --exit-on-error --single-transaction -d postgres < "$BACKUP"
recovery_stack exec -T db psql -U postgres -c 'SELECT count(*) FROM accounts' -c 'SELECT count(*) FROM jobs'
# Replay erasures from the newest off-host ledger copy (deploy/backup.sh ledger) before the API starts.
recovery_stack run --rm -v "$LEDGER:/tmp/ledger.tsv:ro" migrate node dist/src/migrate.js /tmp/ledger.tsv
recovery_stack up -d --wait api
curl -fsS "http://127.0.0.1:$PORT/v1/health"
```

Set LEDGER to the newest erasure ledger export, which must be newer than the
dump, and set ERASURE_PEPPER to the production value. Without the ledger a
restore brings back accounts purged after the dump.
Stop on any error. Compare counts with the snapshot, check migration
history, check the `erasure.replayed` line and verify an existing test
account can read its own job.
Before switching the proxy, reconcile pending jobs with downstream systems,
confirm the recovery point and obtain approval for any missing writes.
Re-enable configured workers on only the recovered stack. Keep the old
volume intact until recovery is signed off.
