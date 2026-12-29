# Backend integration

## Registration for web and Android

POST `/v1/auth/register` with a flat JSON object. Collect explicit confirmation
that the user is at least 18 before sending the boolean `true`.

```json
{
  "email": "student@example.org",
  "password": "<user-entered password>",
  "age_attested": true,
  "client_surface": "web"
}
```

Android sends `"client_surface": "android"`. A missing or invalid attestation
or surface returns HTTP 422 with code `BAD_REQUEST`. Success returns HTTP
201 with `{"accepted":true}`. Send only email and password to
`/v1/auth/login`. See [the generated OpenAPI contract](../openapi.json).

## Stack changes for the integration lane

- Build the backend image from this revision. After PostgreSQL is healthy, run the same image with `npm run migrate` and only the backend DATABASE_URL. Gate API startup on `service_completed_successfully`. The API no longer migrates on boot. Re-running the job skips committed files under a transaction-scoped advisory lock.
- Probe `GET /v1/ready` on PORT (8080 in the integration stack). It returns 503 when PostgreSQL is unavailable or migrations are missing. `GET /v1/health` checks liveness. Neither probe requires model or PDF services.
- The API environment matches the root .env.example. DATABASE_URL and JWT_SECRET are required. PORT defaults to 3000. Omit both LLM variables and all three PDF variables for standalone startup. For live turns configure LLM_URL and LLM_HMAC_SECRET. For renders configure PDF_URL, PDF_HMAC_SECRET and PDF_AUTH_KEY. Route production PDF requests through the signature-verifying gateway.
- Docker Compose on this VM rejected healthcheck start_interval without start_period. Set both or omit start_interval. Chromium failed to start its sandbox here. The isolated test used CHROME_NO_SANDBOX=1 on the renderer for trusted test HTML only. Keep sandboxing enabled in production.

## Local verification

Used a disposable copy of the integration stack with real PostgreSQL, Redis, llm_orchestration, the lane's fake HTTPS model provider and pdf_katex. The backend received three deltas spelling “Step 1: 2 + 2 = 4.” followed by done. The render job succeeded and the decoded PDF contained both the header and end marker.

Repeat against that provider with the mapped API origin as the first argument.

```sh
node deploy/lane/ci-scripts/probe.mjs http://127.0.0.1:38081 'Step 1: 2 + 2 = 4.'
```

For the standalone check, build with `docker build -t website-backend:local .` and run `bash deploy/test-image.sh website-backend:local`. This starts a disposable Compose project without optional integrations, repeats the migration job, tests authenticated HTTP and WebSocket access, and checks shutdown.
