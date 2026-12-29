# website_backend

Only public surface: /v1 REST + tutor WebSocket, auth, domain data, jobs. Owns Postgres migrations, the OpenAPI contract and deploy/. Source: TotalEducationn/website_backend (read-only).

Stack: TypeScript / Fastify 5

See AGENTS.md for the rules agents follow here, and docs/plan.md for the milestone plan.

## Local development

Start the [canonical Compose stack and three-service smoke](docs/runbook.md#canonical-local-stack) under `deploy/lane`.

### Backend-only checks

Use Node 22, npm, OpenSSL and Docker. Run `npm ci` and `npm run check`
for lint, formatting checks, type checking, tests and build. Tests provision
and remove an isolated PostgreSQL 18 container. Run `npm run format` to
format TypeScript and `npm run openapi` after route changes.

Set DATABASE_URL to a dedicated backend PostgreSQL database and JWT_SECRET
to a randomly generated secret of at least 32 bytes via the environment.
Run `npm start` after building. Migrations run on startup. PORT defaults to
3000. See openapi.json for request bodies and response schemas.

## Worksheet jobs

POST /v1/jobs requires an access token and an Idempotency-Key. Retry with
the same body and key to retrieve the current job. A changed body returns
409. GET /v1/jobs/{id} is scoped to the submitting account. The queue lives
in the backend database. Workers call claim and finish in src/queue.ts.
An expired lease permits redelivery. No generation worker ships in M2,
so submitted jobs remain queued until a consumer runs.

## Tutor WebSocket

Run `npm run openapi` to regenerate OpenAPI and the client and server JSON
schemas in [contracts/tutor](contracts/tutor). Upgrade GET /v1/tutor and
send a JSON auth frame within five seconds. Supply an access_token and a
client-generated lowercase UUID conversation_id. Omit last_event_id on
first use. After ready the gateway replays persisted events strictly after
that cursor in ascending order. Save the largest event_id processed.

Send text or voice (base64 mono signed 16-bit little-endian PCM at 16 kHz) with a unique client_message_id per
conversation. Use one outstanding turn at a time. Retry BUSY with the same
payload. A completed retry returns the original terminal event and ID.
Resume to recover missed transcript, delta and audio chunks. Output PCM
uses 24 kHz. A done or failed event ends each turn.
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

### Downstream contract expected by this backend

These interfaces are tested with fakes. The LLM routes remain provisional.

- POST /internal/v1/grading sends script. Poll GET /internal/v1/grading/{id}
  for result text. The worker signs a short-lived JWT for the running job
  that only GET /v1/auth/me accepts. Grading times out after 180 seconds.
- POST /v1/renders sends html. Poll GET /v1/renders/{id}, then request
  application/pdf at that path. Limit downloads to 16 MiB and the whole
  render workflow to 30 seconds. Both workflows send the job UUID as
  Idempotency-Key on POST across lease recovery.
- GET /internal/v2/tutor upgrades to WebSocket for one turn. Send version
  2 auth with the access token and a conversation key combining the public
  conversation and message IDs. This isolates each upstream stream from
  older turns. Wait for ready, send the turn, handle ping and persist each
  output with a local conversation sequence number before delivery.

Both services currently authenticate with bearer credentials and do
not verify the additional HMAC signatures. Enable private routes in
llm_orchestration and configure its BACKEND_URL for identity checks.

For each request, join uppercase method, path, Unix timestamp in seconds,
random UUID nonce and exact UTF-8 request body with LF separators. The
upgrade body is empty. Send lowercase hex HMAC-SHA256 of those bytes in
X-Signature along with X-Timestamp and X-Nonce. Receivers should check
timestamp freshness and reject nonce reuse.
