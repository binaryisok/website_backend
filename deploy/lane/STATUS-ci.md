# STATUS: CI lane

## Done

- **templates/**: `python-ci.yml`, `node-ci.yml`, `next-ci.yml`, `android-ci.yml`,
  `nightly-stack.yml`, all `on: workflow_call`, plus one caller per repo in
  `templates/callers/`. All 10 files pass actionlint 1.x with shellcheck 0.12, with no
  findings.
- **fixtures/python** (`stack_fixtures`): `start_stack()` plus pytest fixtures `stack` and
  `stack_env`. The self-test runs against real containers (pgvector distance query, Redis
  set/get, MinIO bucket exists) and passed 4 runs in a row, about 5 s each. ruff check and
  ruff format are clean.
- **fixtures/typescript** (`stack.ts`, `vitest-global-setup.ts`): the self-test runs
  against real containers (pgvector query, Redis PING, signed S3 HEAD returns 200, 404 for
  a missing bucket, and 403 with a wrong key). It passed, and `tsc --noEmit` is clean.
- **fixtures/README.md**: how to adopt the fixtures in each repo.
- **scripts/smoke-health.sh**: tested against a local stub. All four services passing
  gives exit 0. One unreachable service plus one skipped gives exit 1 with a FAIL line.
  shellcheck is clean.
- **scripts/k6/backend-load.js**: the smoke profile ran end to end against a stub that
  implements the contract paths. Every check and threshold passed, including job polling
  to a terminal state. `k6 inspect` accepts the load and stress profiles. An unknown
  profile or a missing token fails fast.
- **README.md**: which workflow each repo copies, what each red step means, how to read
  the nightly, and how to run the scripts.
- No secrets in any file. The workflows reference `secrets.STACK_READ_TOKEN` and
  `secrets.CHECKOUT_TOKEN` by name only. Test credentials are generated randomly per run.

## Failed / not verified

- None of the workflows has run on GitHub. They are statically linted only, and the five
  repos weren't available here.
- The `stack-smoke` job in `nightly-stack.yml` needs `compose/docker-compose.yml` and
  `compose/.env.ci` from the infra lane. The infra lane had produced nothing when I
  checked. Until those files exist, Preflight fails with an explicit error, so the nightly
  is red by design.
- The first run of the Python fixture self-test failed: the Postgres container stopped
  during the wait-for-ready check, while the test environment was being installed. It
  didn't recur in 4 later runs, and I couldn't reproduce it. Watch for it in CI.
- `minio/minio` and `quay.io/minio/minio` couldn't be pulled from here. The fixtures
  default to `cgr.dev/chainguard/minio`, pinned by digest. The infra compose file should
  use the same image or set `STACK_MINIO_IMAGE`.
- The health paths for llm_orchestration (`/healthz`), pdf_katex (`/healthz`) and
  website_frontend (`/api/healthz`), and their ports (8000, 3001, 3000), are my
  assumptions. Only the backend's `/v1/healthz` on 8080 comes from
  `contracts/openapi.yaml`. Each one can be overridden with an env var.

## Next

1. Publish as the shared CI repo (the docs assume `jeeprep/ci`). Copy `templates/*.yml`
   into `.github/workflows/`, enable org access for reusable workflows, then tag `v1` and
   switch the callers off `@main`.
2. Pin third-party actions to commit SHAs (they're on major tags now): checkout,
   setup-python, setup-uv, setup-node, setup-java, setup-android, setup-gradle, cache,
   upload-artifact.
3. With the infra lane: agree on env var names (`DATABASE_URL`, `REDIS_URL`, `S3_*` are
   used here), on images, on build contexts at `${STACK_ROOT}/<repo>`, and on a committed
   `compose/.env.ci`.
4. With each repo owner: confirm the health path and port, and add a Playwright
   `chromium` project and `webServer` to website_frontend.
5. Add a k6 smoke run to the nightly after `stack-smoke`. This needs a seeded load-test
   user and a way to mint its JWT in CI without storing a long-lived token.
6. Add a contract gate that runs the backend against `contracts/openapi.yaml` (the
   contracts lane mentions a `gates.md`, which wasn't present here).
