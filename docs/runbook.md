# Website backend operations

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

## Audit log

The backend writes audit lines to stdout next to the request logs. Select
them with `"log":"audit"`. Each line follows
[contracts/audit/event.json](../contracts/audit/event.json) and shares
`request_id` with the request log line, or with the purge run's line for
`account.purged`. The audited events are:

- `account.export` (signed-in or credential export). The line is written
  when the stream ends: `succeeded`, `failed` if the query fails or the
  client disconnects first, or `rejected` for the 409 credential export.
- `account.deletion_requested` with `sessions_revoked`. The outcome is
  `unchanged` if deletion was already pending.
- `account.restored`: `succeeded`, or `rejected` for the 409 response.
- `account.purged`: written by the purge worker after the erasure commits,
  with `rows_removed`.
- `admin.read`: operation ID, status, the names of the query parameters,
  the number of items returned, and the target account from the `id` path
  parameter or the `account_id` or `target_account_id` filter.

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
