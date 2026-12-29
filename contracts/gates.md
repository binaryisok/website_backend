# Contract gates

How CI enforces `openapi.yaml` (and the WebSocket frame schemas inside it). All
gates are required status checks on the default branch. A PR that touches
`contracts/**` or server code that serves the API must pass all of them.

Pinned tool versions. Bump them in a dedicated PR, never as part of a feature:

| Tool | Version | Used by |
|---|---|---|
| Redocly CLI | `@redocly/cli@2.0.0` | gate 0 |
| oasdiff | `tufin/oasdiff:v1.46.0` | gate 1 |
| Prism | `@stoplight/prism-cli@5` | gate 2a |
| schemathesis | `schemathesis==4.36.5` | gates 2a, 2b |
| openapi-generator | `7.17.0` (sha256 pinned in the scripts) | gates 3, 4 |
| TypeScript | `5.9.3` | gate 3 |
| Gradle | wrapper emitted by the generator (8.14.3), JDK 21 | gate 4 |

## Gate 0: lint

```sh
npx -y @redocly/cli@2.0.0 lint openapi.yaml      # uses redocly.yaml (recommended-strict)
```

Fails on any structural error or rule violation. `redocly.yaml` disables only
`no-unused-components` (the WebSocket frame and SSE payload schemas are published
for codegen and are not referenced by HTTP operations) and `no-server-example.com`
(placeholder hosts).

Repository conventions that reviewers check by hand until there is a custom
Redocly rule for each (tracked in STATUS.md):

* Every non-2xx response, including `default`, uses `#/components/schemas/Error`.
* Every POST that returns `202` with `JobAccepted` declares the `IdempotencyKey`
  parameter.
* Every list operation takes `Cursor` and `Limit` and returns a `*Page` schema
  with `page: PageInfo`.

## Gate 1: no breaking changes against the last release (oasdiff)

The baseline is `openapi.yaml` at the most recent tag matching `contracts-v*`.

```sh
BASE_TAG="$(git describe --tags --abbrev=0 --match 'contracts-v*' 2>/dev/null || true)"
if [ -z "$BASE_TAG" ]; then
  echo "no contracts release yet; gate 1 skipped (draft)"; exit 0
fi
git show "$BASE_TAG:contracts/openapi.yaml" > /tmp/base.yaml

docker run --rm -v /tmp:/base:ro -v "$PWD:/head:ro" tufin/oasdiff:v1.46.0 \
  breaking /base/base.yaml /head/openapi.yaml --fail-on ERR --format githubactions

# Human-readable changelog, posted as a PR comment (informational).
docker run --rm -v /tmp:/base:ro -v "$PWD:/head:ro" tufin/oasdiff:v1.46.0 \
  changelog /base/base.yaml /head/openapi.yaml --format markdown > changelog.md
```

Rules:

* Any `ERR`-level change fails the gate. That covers removed operations or
  fields, newly required request fields, type changes, narrowed constraints, and
  new values in a response enum. The last one matters here: `ErrorCode`,
  `JobKind`, `QuotaMetric` and the frame `type` sets are closed, so adding a value
  is breaking by design.
* `WARN`-level changes are printed and do not fail.
* A breaking change can merge only if both of these hold:
  1. The major part of `info.version` is bumped relative to the baseline (checked
     by `yq '.info.version'` on both files).
  2. The PR carries the `contract-breaking-approved` label, which only
     CODEOWNERS of `contracts/` can apply.
  The release then gets a new tag, `contracts-v<major>.0.0`.
* While `info.version` has a `-draft` suffix and no tag exists, the gate is
  skipped. The first tag ends the draft period.

## Gate 2: schemathesis

### 2a: spec self-consistency against a mock (fast, every PR)

Catches spec bugs such as examples that violate their own patterns, or responses
that cannot be produced, before any server exists.

```sh
npx -y @stoplight/prism-cli@5 mock -p 4010 openapi.yaml &
st run openapi.yaml --url http://127.0.0.1:4010 \
  -H "Authorization: Bearer mock-token" \
  --mode positive --max-examples 5 \
  --checks not_a_server_error,status_code_conformance,content_type_conformance,response_schema_conformance
```

Positive mode only, because Prism's 422 bodies for invalid requests are not our
error envelope. Last local run: 84/84 operations, 1158 cases, all passed.

### 2b: against a running server (every PR that touches server code, plus nightly)

CI starts the API server and its dependencies (Postgres, Redis, object storage,
a stub LLM provider) with `docker compose -f ci/compose.yaml up --wait`, using
seed fixtures: syllabus, about 200 questions, 2 PYQ papers and one test user per
plan.

Auth: the test server is configured to trust a CI-only JWT signing key, in place
of the production Supabase JWKS. A CI step mints short-lived (15 min) tokens for
the fixture users. The key comes from the CI secret store, never from the repo,
and the test server refuses to start with that setting outside `ENV=ci`.

```sh
st run openapi.yaml --url http://localhost:8080/v1 \
  -H "Authorization: Bearer $ST_TOKEN_PRO" \
  --mode all \
  --phases examples,coverage,fuzzing,stateful \
  --checks all \
  --max-examples 50 \
  --request-timeout 10 --max-response-time 3 \
  --exclude-operation-id deleteMe \
  --exclude-operation-id revokeAuthSessions \
  --exclude-operation-id streamJobEvents \
  --exclude-operation-id sendTutorMessage \
  --report junit --report-junit-path reports/schemathesis.xml \
  --seed "$GITHUB_RUN_ID"
```

* `--checks all` includes response schema conformance on every documented
  status, including `default`. Every error body, from every code path, must
  therefore match `Error` and its closed `code` enum. It also includes status
  code and content-type conformance, header conformance, rejection of invalid
  (negative) requests, and auth checks: `ignored_auth` confirms that requests
  without a token get 401.
* Excluded operations are covered elsewhere. `deleteMe` and `revokeAuthSessions`
  would break the run's own fixture user and get a dedicated test with a
  throwaway user. The SSE endpoints never finish under a fuzzer, so the
  streaming contract tests (below) cover them.
* The `pro` fixture has quotas raised so the fuzzer does not hit
  `quota_exceeded` midway. A separate run with `$ST_TOKEN_FREE`, limited to
  `--include-tag tutor --include-tag evaluations --include-tag pdf`, checks that
  the 403 and 429 responses are documented and well formed.
* Stateful phase: schemathesis infers links from `Location` headers and from
  matching ids (for example `Job.id` to `getJob`). Explicit OpenAPI `links` should
  be added if coverage reports show gaps.
* Any failure fails the gate. The JUnit report and `st replay` ids are uploaded as
  artefacts.

Streaming contract tests (same job, small script, not schemathesis):

* `GET /jobs/{id}/events`: parse the SSE, validate each `data` against
  `JobEvent`, check that `id` equals `seq` and is increasing, check that
  `Last-Event-ID` resumes, and check that the stream ends after a terminal event.
* `POST /tutor/sessions/{id}/messages` with `Accept: text/event-stream`: validate
  each event against `TutorStreamEvent`, and check that resending the same
  `client_message_id` does not create a second reply.
* WebSocket: a scripted client drives the protocol.md scenarios. These are frame 1
  must be `auth` (otherwise close 4401), duplicate `client_message_id` leading to
  `ack.status = duplicate`, resume with `last_event_id` replaying exactly the
  missed event frames, and ping every 20 s with a pong timeout leading to close
  4408. Every frame received is validated against `TutorServerFrame`.

## Gate 3: TypeScript client compiles

```sh
./gen-ts.sh
```

Generates `typescript-fetch` into `generated/ts` and runs
`tsc --noEmit --strict --lib es2020,dom`. Fails on any generation or type error.

## Gate 4: Kotlin client compiles

```sh
./gen-kotlin.sh
```

Generates `kotlin` (`jvm-okhttp4`, Moshi) into `generated/kotlin` and runs
`./gradlew compileKotlin` with the generated wrapper. Fails on any generation or
compile error. CI caches `.cache/gradle` keyed on the generator version.

The two frame-union files are skipped on purpose; see protocol.md section 12.

## Wiring (GitHub Actions sketch)

```yaml
# .github/workflows/contracts.yml (sketch; the repo-level file is owned by the infra lane)
on:
  pull_request:
    paths: ["contracts/**", "server/**"]
jobs:
  lint:      { steps: [checkout, "npx -y @redocly/cli@2.0.0 lint contracts/openapi.yaml"] }
  breaking:  { steps: [checkout(fetch-depth: 0), "gate 1 script"] }
  mock:      { steps: [checkout, setup-python, "pip install schemathesis==4.36.5", "gate 2a script"] }
  server:    { if: "server/** changed", steps: [checkout, "docker compose up --wait", "gate 2b script"] }
  client-ts: { steps: [checkout, setup-java(21), setup-node(22), "contracts/gen-ts.sh"] }
  client-kt: { steps: [checkout, setup-java(21), cache(.cache/gradle), "contracts/gen-kotlin.sh"] }
```

On a `contracts-v*` tag, the release job runs gates 0 to 4 again and publishes
`@jeeprep/api-client` (npm) and `com.jeeprep:api-client` (Maven) at the tag's
version.
