# website_backend

Only public surface: /v1 REST + tutor WebSocket, auth, domain data, jobs. Owns Postgres migrations, the OpenAPI contract and deploy/. Source: TotalEducationn/website_backend (read-only).

Stack: TypeScript / Fastify 5

See AGENTS.md for the rules agents follow here, and docs/plan.md for the milestone plan.

## Local development

Start the [canonical Compose stack and three-service smoke](docs/RUNBOOK.md#canonical-local-stack) under `deploy/lane`.

### Backend-only checks

Use Node 22, npm, Python 3, OpenSSL and Docker. Run `npm ci` and `npm run check`
for lint, formatting checks, type checking, tests and build. Tests provision
and remove an isolated PostgreSQL 18 container. Run `npm run format` to
format TypeScript and `npm run openapi` after route changes.

Set DATABASE_URL to a dedicated backend PostgreSQL database and JWT_SECRET
to a randomly generated secret of at least 32 bytes via the environment.
After building, run `npm run migrate` followed by `npm start`. PORT defaults to
3000. See openapi.json for request bodies and response schemas.

## Account security and migration

POST /v1/auth/register requires `age_attested: true` and `client_surface` (web or android) alongside email and password. Login takes only email and password. Registration returns 201 with `{"accepted":true}` for both
new and existing addresses. Clients must use POST /v1/auth/login to obtain
tokens. The contract check lists the two required request fields and three response field changes in
deploy/register-migration.txt. Login and registration share limits of 10
attempts per normalized email and 100 per IP per minute per API process.
Reusing a rotated refresh token revokes that login, including the winning
tokens in a concurrent refresh. Serialize refresh requests on the client.

GET /v1/account/export streams a JSON snapshot of the signed-in user's
profile as a no-store `account.json` attachment. The snapshot contains
`account` (including registration attestation), sign-in `sessions`, tutor
`conversations`, `turns`, `events` (including transcript and audio frames),
`usage`, `analytics` events, and `jobs` with requests and results. Match `render_references[].job_id`
to `jobs[].id` for render inputs and completed `result.pdf_base64` data.
Passwords, token material, fingerprints and worker leases are excluded.

A download that breaks part way can resume. POST /v1/account/exports with an
`Idempotency-Key` header builds the same snapshot once and stores its bytes
for 24 hours (201 with `id`, `size`, `sha256`, `created_at`, `expires_at`).
Retrying with the same key returns that export (200) instead of building a
second one; a build that fails stores nothing, so the retry builds it.
GET /v1/account/exports/{id} serves the stored bytes with `ETag` (the quoted
SHA-256) and `Accept-Ranges: bytes`. Send `Range: bytes=N-` with `If-Range`
set to the ETag to get the rest from byte N (206 with `Content-Range`).
Malformed, multiple or unsatisfiable ranges and a stale `If-Range` return the
whole file. An account may hold 3 unexpired exports (429 after that). Expired
copies are deleted by the retention run, and the 30-day purge erases them
with the account. Each download writes an `account.export` audit line.
DELETE /v1/account
immediately signs out all sessions and schedules deletion in 30 days.
Both require a user access token. During the grace period POST
/v1/account/restore with email and password to undo the request, then
log in again. POST /v1/account/export with those credentials works while
deletion is pending until purge. The purge worker checks every minute
and records anonymous row counts. These operations cover the backend database
only. They do not manage retention in independent services or backups.
Each purge also writes `sha256(account_id || ERASURE_PEPPER)` to
`erasure_ledger`, and the migrate step (`node dist/src/migrate.js
[LEDGER_FILE...]`) erases every listed account after applying migrations, so
a restored backup cannot bring a purged account back (see
[docs/backup-restore.md](docs/backup-restore.md#erasure-replay-after-a-restore)).
Set `ERASURE_PEPPER` (at least 32 characters) for both the migrate job and the
API, keep it with the other secrets and never change it. Without it the
ledger stores unpeppered hashes, which the replay still matches after a
pepper is set.

## Worksheet jobs

POST /v1/jobs requires an access token and an Idempotency-Key. Retry with
the same body and key to retrieve the current job. A changed body returns
409. GET /v1/jobs/{id} is scoped to the submitting account. The queue lives
in the backend database. Workers call claim and finish in src/queue.ts.
An expired lease permits redelivery. The built-in worker runs even without external services.
Poll until succeeded or failed with `Accept: application/vnd.study.worksheet+json`.
Default JSON keeps the original status-only shape. With this header success includes `result.topic` and
`result.questions` with one prompt per requested question. Electrostatics,
optics and quadratic equations include numerical answers. Other topics use
open-ended study prompts without an answer key.

## Data retention

The worker checks every minute and runs artifact deletion once per 24 hours.
`RETENTION_DAYS` defaults to 90. It deletes expired jobs including inputs,
results and queued work, plus tutor transcripts and output audio. Text chat
survives until session or account deletion. The content-free `retention_audit`
table stores counts by type. Expired analytics events are deleted too and
counted as `analytics_event`. Account erasure uses its own 30-day deadline.

## Frontend tutor WebSocket

Use the login access token as a bearer token on `GET /v1/tutor/connection`.
Open the returned URL with subprotocol `jee-tutor.v2`. Behind a reverse proxy,
set `TUTOR_PUBLIC_URL` to the external HTTPS origin. Set `TUTOR_ORIGINS` to
a comma-separated list of exact browser origins. By default only HTTPS
origins matching the Host header and clients without Origin are accepted.

Send the first JSON frame within five seconds. Replace the placeholder
locally and keep the token out of the URL.

```json
{"type":"auth","token":"<access_token>","protocol_version":2,"client":{"platform":"web","app_version":"1"}}
```

Save the session_id from auth_ok. On reconnect include it and the highest
processed last_event_id in auth. Resume replays up to 2,000 event positions
missed within the 10 minute resume window (resume_window_ms), skipping audio
chunks, then sends resume_complete. A reply still streaming when the socket
dropped continues live on the new socket. A larger gap, a first missed event
older than the window or a future cursor yields resume_unavailable.
Backfill via `GET /v1/tutor/sessions/{session_id}/messages?after_event_id=0`.
Use the returned next_cursor as cursor for subsequent pages.
Both list operations take limit from 1 to 100 (default 20) and return
`{items, page: {has_more, next_cursor}}`. Session cursors are opaque keyset
positions on updated_at and id, so new sessions never shift later pages.
A malformed cursor returns 400 BAD_REQUEST. Session creation
and listing use POST and GET on `/v1/tutor/sessions`. GET and DELETE on
`/v1/tutor/sessions/{session_id}` read or erase one owned session.

Send text with a unique UUID client_message_id, up to 6,000 characters.
For pro voice, send voice_mode with enabled true, then audio_utterance
frames with one client_message_id and utterance_id per utterance. Number
seq from zero, use codec pcm16_16k and base64 audio_b64. Each chunk holds
up to 64 KiB of mono signed little-endian PCM. Set final on the last chunk.
The total limit is 60 seconds. Resend all chunks after an unacknowledged
disconnect. Only the complete turn is acknowledged. Reusing an accepted ID
with changed input fails. Reply to ping with pong and the same nonce.

The server sends ping every 20 seconds. Answer with pong and the same nonce
within 10 seconds or the socket closes with 4408 `heartbeat_timeout`. A
client ping is answered at once, even while a turn is streaming. A socket
that sends no command other than ping or pong for `TUTOR_IDLE_TIMEOUT_SECONDS`
(default 600, from 60 to 86400) and has no turn running closes with 1000
`idle_timeout`; reconnect with resume when the user acts again. About 60
seconds before the access token expires the server sends a non-fatal error
with code `token_expired`. Send auth again on the same socket with a fresh
token and the same session_id to continue. Otherwise the socket closes with
4401 at expiry after a fatal `token_expired` error. Logout, a password change
or account deletion closes it with 4401 after an `unauthenticated` error.
The WebSocket close reason names the cause: `token_expired`,
`session_revoked`, `idle_timeout`, or the error frame's ws_code or code.
After the access token is accepted, a close other than 4401 appends the
plan quota to the cause, as described in [Quota headers](#quota-headers).

The signed orchestration socket at `/internal/v2/tutor` receives the assembled
voice turn. Its transcript, text and 24 kHz PCM output become transcript,
message_delta and audio_chunk events. Input audio stays in memory. Speech
output depends on orchestration. The PDF service handles render jobs only.
An accepted turn can finish after disconnect. Reconnect to the same API
process for in-flight catch-up. Completed history is available across restarts.

See TutorClientFrame and TutorServerFrame in openapi.json for the implemented
subset of contracts/protocol.md. The gateway serializes turns. Voice selection,
barge-in, uploaded media, Opus, assessment frames and SSE are outside this subset.
The available daily turn limits apply to both text and voice.

## Original tutor WebSocket

Run `npm run openapi` to regenerate OpenAPI and the client and server JSON
schemas in [contracts/tutor](contracts/tutor). Upgrade GET /v1/tutor and
send a JSON auth frame within five seconds. Supply an access_token and a
client-generated lowercase UUID conversation_id. Omit last_event_id on
first use. After ready the gateway replays persisted events strictly after
that cursor in ascending order. Save the largest event_id processed.

Send text or voice (base64 mono signed 16-bit little-endian PCM at 16 kHz) with a unique client_message_id per
conversation. Use one outstanding turn at a time. Retry BUSY with the same
payload. A completed retry returns the original terminal event and ID.
Resume to recover missed transcript, delta and audio chunks. An accepted
turn keeps running when its socket drops, for up to 120 seconds. Reconnect
to the same API process with the cursor: events stored while away are
replayed after ready, then the rest of the reply arrives live, each event
once and in order. Every socket open on a conversation receives its live
events. Shutdown stops such a turn after the drain grace and records it as
failed. Output PCM uses 24 kHz. A done or failed event ends each turn.
Changed payloads conflict. The gateway checks live sessions and plans per
turn. Each new turn counts once, including upstream failures, toward a
daily UTC quota of 20 free or 200 pro turns. A lost upstream produces a
durable failed event. After a process crash the next conversation access
after 45 seconds finalizes an abandoned reservation as failed.

The transport accepts JSON text frames up to 2600000 bytes and eight
outstanding frames. On drain, stop sending, process remaining replies and
reconnect with the cursor. Shutdown allows three seconds before forcing
disconnect. Close codes include 4400 for malformed input, 4401 for auth
failure, 1013 for overload and 1012 for restart.

## Evaluation and PDF jobs

POST /v1/evaluations with script (up to 8000 UTF-8 bytes) or POST /v1/pdfs with html
(up to 32768 UTF-8 bytes). Both require bearer auth and Idempotency-Key.
Keys share an account namespace across all job kinds. Poll GET on the same
path with /{id} appended. Successful jobs include result.feedback or
result.pdf_base64. Only the owner can read a result.

Set LLM_URL and LLM_HMAC_SECRET for llm_orchestration and PDF_URL and
PDF_HMAC_SECRET for pdf_katex. Also set PDF_AUTH_KEY to the renderer’s AUTH_KEY.
Use HTTPS origins in deployment and separate
random service keys. The worker claims only configured kinds. Unconfigured
jobs remain queued, and tutor turns require the LLM service.

### Job retries and dead letters

The worker retries a job that fails for a reason a retry can fix, and gives
up after `JOB_MAX_ATTEMPTS` failed attempts (default 3, from 1 to 20). An
expired lease, where the worker stopped before it finished, also counts as a
failed attempt. Between attempts the job is `queued` again with a backoff of
15 seconds, then 60, then 240, capped at 300. Grading checkpoints that
release the lease to keep polling are not failures.

A job the worker gives up on leaves the queue as `failed` with a
`failure_reason`. GET /v1/admin/jobs lists `failures` (live while the job is
queued, final once it has left the queue) and `failure_reason` (null unless
the job was dead-lettered) for every job. The owner's GET /v1/jobs/{id},
/v1/evaluations/{id} and /v1/pdfs/{id} keep the released v1 shape and report
only `status: failed`, because those response objects do not allow new
properties. The reasons are a closed list:

| Reason | Meaning | Retried |
| --- | --- | --- |
| `upstream_unavailable` | The grader or renderer could not be reached, timed out or returned an error status. | Yes |
| `internal_error` | The built-in worksheet worker threw. | Yes |
| `lease_expired` | The worker stopped holding the lease before it finished. | Yes |
| `upstream_failed` | The grader or renderer reported the job as failed. It replays that answer for the same Idempotency-Key. | No |
| `invalid_output` | The result failed validation, for example empty feedback or bytes that are not a PDF. | No |
| `cancelled` | An admin cancelled the job with POST /v1/admin/jobs/{id}/cancel. The worker never writes it. | No |

The `job.failed` notification and the analytics `finished` event are written
once, when the job is dead-lettered. Retries write neither.

Admins inspect one job with GET /v1/admin/jobs/{id}, requeue a failed job
under the same job ID with POST /v1/admin/jobs/{id}/retry (fresh attempt
budget, `failure_reason` cleared, the owner's admission limit not checked)
and cancel a queued or running job with POST /v1/admin/jobs/{id}/cancel.
A cancel removes the queue row, so the job stops counting against the
owner's active job limit and a worker still holding the lease can no longer
finish, fail or checkpoint it. The cancel writes the `job.failed`
notification and the `finished` event like a dead letter. A job that
finishes again after a retry writes them again. Repeating either action is
safe: it returns the job unchanged. Retrying a succeeded job, or cancelling
a job that has finished for another reason, returns 409.

### Downstream contract expected by this backend

See [internal authentication](docs/internal-auth.md) for the signed wire format.

- POST /internal/v1/grading sends script. Poll GET /internal/v1/grading/{id}
  for result text. The worker signs the stored account UUID on every request. Grading times out after 180 seconds.
- POST /v1/renders sends html. Poll GET /v1/renders/{id}, then request
  application/pdf at that path. Limit downloads to 16 MiB and the whole
  render workflow to 30 seconds. Both workflows send the job UUID as
  Idempotency-Key on POST across lease recovery.
- GET /internal/v2/tutor upgrades to WebSocket for one turn. Send version
  2 auth with a conversation key combining the public
  conversation and message IDs. This isolates each upstream stream from
  older turns. Wait for ready, send the turn, handle ping and persist each
  output with a local conversation sequence number before delivery.

Enable private routes in llm_orchestration and configure LLM_HMAC_SECRET
on both services. Route PDF_URL through pdf_gateway and configure matching
PDF_HMAC_SECRET values on the gateway and backend.

### Notification hooks

The backend writes one `notification_outbox` row in the same statement or
transaction as each account and job change it reports:
`account.registered`, `account.deletion_requested`, `account.restored`,
`account.deleted` (written by the 30-day purge after erasure),
`job.succeeded` and `job.failed` (written by the lease-guarded finish, so
replays and stale completions emit nothing). Rows hold IDs only.

Set NOTIFY_URL and NOTIFY_HMAC_SECRET (at least 32 bytes) to start the
delivery worker. It POSTs each row to `/internal/v1/notifications` as
[contracts/notifications/event.json](contracts/notifications/event.json),
signed like the PDF gateway (no user ID line) and with the event `id` as
Idempotency-Key. Delivery is at least once. Receivers must deduplicate on
`id` and answer 2xx for duplicates. A 2xx deletes the row. Any other result
retries after 2^attempts seconds (capped at one hour). After 12 attempts
the row stays as a dead letter (`dead_at` set). Without NOTIFY_URL rows
accumulate undelivered. The account purge removes an account's rows, and
all rows expire with RETENTION_DAYS.

### Verification and password reset email

Registration also queues an `email.verification` outbox row.
`POST /v1/auth/password-reset` (`{email}`) queues `email.password_reset`
and answers 202 `{"accepted":true}` whether or not the address has an
account. `POST /v1/auth/email-verification` (signed in) queues another
verification email. Only one email of each kind waits per account, accounts
pending deletion get none, and requests are limited to 10 a minute per
address or account plus the per-IP login limit.

Set `EMAIL_PROVIDER=ses`, `EMAIL_FROM`, `EMAIL_LINK_BASE_URL` (https),
`AWS_REGION`, `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` (optionally
`AWS_SESSION_TOKEN`) to start the mail worker. It leases only the email
rows of the outbox (the NOTIFY_URL receiver never sees them), rechecks the
account, creates a single-use token, stores its SHA-256 in `email_tokens`
and sends a plain-text email through the provider in `src/clients/email.ts`
(Amazon SES v2 `SendEmail`; any object with `send(message)` can replace it).
A failure retries with the outbox backoff and revokes the token. Requests
older than the link lifetime are dropped. Links are
`<EMAIL_LINK_BASE_URL>/verify-email#token=<token>` (24 hours) and
`<EMAIL_LINK_BASE_URL>/reset-password#token=<token>` (1 hour). The client
posts the token to `/v1/auth/email-verification/confirm` or, with the new
password, to `/v1/auth/password-reset/confirm`. A reset revokes every
session and also verifies the address. Unknown, used and expired tokens
return 400. Without EMAIL_PROVIDER the rows wait and expire with
RETENTION_DAYS. Before launch the sending domain needs SPF, DKIM and DMARC.

### Recorded tutor turns

Pro accounts can POST JSON to `/v1/tutor/sessions/{session_id}/voice` with
a fresh UUID `client_message_id` and `audio_b64` (up to 60 seconds of mono
16 kHz signed PCM16 little-endian, without a file header). Reuse the UUID
and bytes on retry. The signed tutor channel sends the recording to
llm_orchestration. The backend keeps only a fingerprint of the input.
Read the transcript in session messages and use the returned assistant
`message_id` with GET `/v1/tutor/sessions/{session_id}/messages/{message_id}/audio`
for a 24 kHz WAV. Both requests require the owner's bearer token. Playback
also works for v2 socket replies. Retention removes transcript and audio events.

### Account usage

GET `/v1/usage` requires the account's bearer token. A signed GET to
`/internal/v1/usage` supplies `requests`, `tokens`, `request_limit`,
`token_limit` and `resets_at` (Unix seconds for the next minute).
Token counts include outstanding reservations and can decrease when settled.
The response also includes `tutor_turns` and `tutor_turn_limit` from the
daily UTC admission policy. The backend checks both minute limits before
new free tutor turns and grading submissions. Replays incur no new charge.
The orchestrator enforces final reservations across concurrent callers.
A failed usage read returns 503 and blocks new free model work.

#### Quota headers

Every response to an operation with bearer security carries the signed-in
account's plan quota once the access token is accepted, so clients can show
remaining usage without calling GET `/v1/usage`. That includes error
responses after authentication, such as 404 and 429, but not 401.
Unauthenticated operations such as login and refresh do not send them.

| Header | Value |
| --- | --- |
| `X-Quota-Plan` | `free` or `pro`, read from the accounts table |
| `X-Quota-Tutor-Turns-Limit` | daily tutor turn limit for the plan (20 free, 200 pro) |
| `X-Quota-Tutor-Turns-Remaining` | turns left today after this request, never below 0 |
| `X-Quota-Tutor-Turns-Reset` | next midnight UTC in Unix seconds |

The values are read after the handler runs, so a response reflects the
request's own admitted turn. They are advisory: if the read fails, the
response is sent without them. openapi.json defines them under
`components.headers`. Minute model budgets stay in GET `/v1/usage`, because
they come from llm_orchestration and are not read on every request.

The frontend tutor WebSocket (`/v1/tutor/ws`) cannot send headers on close,
so a server close carries the same four values in its close reason, after
the cause, as RFC 9651 parameters:

```
idle_timeout;plan=free;limit=20;remaining=3;reset=1767225600
```

| Parameter | Header |
| --- | --- |
| `plan` | `X-Quota-Plan` |
| `limit` | `X-Quota-Tutor-Turns-Limit` |
| `remaining` | `X-Quota-Tutor-Turns-Remaining` |
| `reset` | `X-Quota-Tutor-Turns-Reset` |

Read the cause as the text before the first `;`. The parameters follow the
HTTP rules: they are sent once an auth frame's token has been accepted on
the socket, including 4404, 4409, 4429 and 1000 `idle_timeout` closes, but
not on 4401 closes or closes before auth. The values are read when the
socket closes. The reason stays within the 123-byte close reason limit, and
if the read fails (1 s timeout) or the reason would not fit, it is the bare
cause. The 1012 shutdown close and the original `/v1/tutor` socket send no
reason.

#### Usage ledger export

GET `/v1/usage/ledger` (`exportUsageLedger`) downloads the signed-in
account's usage ledger as a `usage-ledger.csv` attachment with
`Content-Type: text/csv; charset=utf-8` and `Cache-Control: private, no-store`.
It takes no parameters and requires the account's bearer token; without one
it returns the usual 401 JSON error. The file follows RFC 4180 with CRLF line
endings and always starts with this header row:

```csv
day,tutor_turns,worksheet_jobs,evaluation_jobs,pdf_jobs,failed_jobs
```

There is one row per UTC day (`YYYY-MM-DD`) with at least one admitted tutor
turn or created job, oldest first. An account without usage gets the header
only. `tutor_turns` counts admitted text and voice tutor turns. The job
columns count jobs created that day by kind, and `failed_jobs` counts those
of them that have failed. Every field is a date or a non-negative integer, so
nothing is quoted. Jobs leave the ledger when retention deletes them
(`RETENTION_DAYS`). The ledger is built from the backend's own tables only.
Minute model calls and tokens live in llm_orchestration and are read with
GET `/v1/usage`.

### Account analytics events

GET `/v1/analytics/events` returns the signed-in account's product events,
newest first, with the same `cursor` and `limit` paging as session lists
(default 20, maximum 100). Filter with `name`. The server records every event
in the same transaction as the action it describes. Clients cannot write them.

| Event | Recorded when | `subject_id` | `outcome` |
| --- | --- | --- | --- |
| `tutor.turn` | A new text turn is admitted against the daily quota (v1 or v2 socket) | Tutor session | null |
| `voice.turn` | A new voice turn is admitted (socket utterance or REST recorded turn) | Tutor session | null |
| `worksheet.requested` | POST /v1/jobs creates a job | Job | null |
| `worksheet.finished` | A worker lease finishes the job | Job | `succeeded` or `failed` |
| `grading.requested` | POST /v1/evaluations creates a job | Job | null |
| `grading.finished` | A worker lease finishes the job | Job | `succeeded` or `failed` |

Idempotency-Key and `client_message_id` replays, quota rejections, stale
worker completions and PDF jobs record nothing. Events store no text, audio
or scores. They appear in the account export, are removed with the account
and expire after `RETENTION_DAYS`. A `subject_id` can outlive the session or
job it names.

## Tracing

OpenTelemetry tracing is off by default. Set `OTEL_TRACES_ENABLED=true` to
export one `SERVER` span per HTTP request over OTLP/HTTP JSON to
`OTEL_EXPORTER_OTLP_ENDPOINT` (the SDK appends the OTLP traces path, default
`http://localhost:4318`) or to `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` as given.
Any value other than `true`, `false` or empty stops the server at startup,
and `OTEL_SDK_DISABLED=true` turns tracing off. `OTEL_TRACES_SAMPLER`
accepts `always_on`, `always_off`, `traceidratio` and their `parentbased_`
forms (default `parentbased_always_on`), with the ratio in
`OTEL_TRACES_SAMPLER_ARG`. An inbound W3C `traceparent` becomes the parent.
`service.name` is always `website_backend`.

Spans are named by method and route template (`GET /v1/health`, or only the
method for unmatched paths) and carry `http.request.method`, `http.route`,
`url.scheme`, `http.response.status_code`, `app.request_id` (the
`X-Request-Id` value), `app.error_code` for error envelopes and `error.type`
for 5xx and aborted requests. They carry no path, query, body, account or
email. Tutor socket upgrades, database queries, outbound calls and job
attempts have no spans yet. Shutdown flushes buffered spans after the
listener drains.

Trace headers propagate whether or not tracing is on (src/trace-context.ts).
The backend keeps a valid inbound `traceparent` trace ID and sampled flag,
and forwards `tracestate` with it. A missing or invalid `traceparent` starts
a new sampled trace. Every internal call sends `traceparent` (and
`tracestate` when present) next to `X-Request-Id`: usage checks and tutor
socket upgrades to llm_orchestration (`/v1/tutor`, `/v1/tutor/ws` and voice
uploads), and job calls to pdf_katex and grading. With tracing on, the parent
span ID is the request's `SERVER` span; with it off, a fresh span ID per
request or socket. A job stores the creating request's `traceparent` in
`job_queue.traceparent` (migration 018) and the worker sends it unchanged on
every attempt, so render and grading spans join the creating trace. Request,
socket upgrade and job log lines carry the 32-hex `trace_id`. The headers
are outside the HMAC input ([internal-auth.md](docs/internal-auth.md)).
Notification posts have no inbound request and send no trace headers.
