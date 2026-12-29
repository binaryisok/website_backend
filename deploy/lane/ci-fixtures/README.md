# Testcontainers fixtures

Throwaway Postgres 16 with pgvector enabled, Redis 7 and MinIO (S3) for integration
tests. Each test run gets fresh containers on random ports with random credentials, and
Testcontainers removes them when the run ends, even if it crashes.

| | Python | TypeScript |
|---|---|---|
| Code | `python/src/stack_fixtures/` | `typescript/src/stack.ts`, `typescript/src/vitest-global-setup.ts` |
| Entry point | `start_stack()` context manager, pytest fixtures `stack` and `stack_env` | `startStack()`, Vitest `globalSetup` |
| Self-test | `cd python && uv run pytest` | `cd typescript && npm ci && npm test` |

Both helpers hand the app the same environment variables:

| Variable | Example |
|---|---|
| `DATABASE_URL` | `postgresql://test:<random>@localhost:32771/test` |
| `REDIS_URL` | `redis://localhost:32772/0` |
| `S3_ENDPOINT` | `http://localhost:32773` |
| `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` | random per run |
| `S3_BUCKET` | `test-bucket` (created before tests start) |
| `S3_REGION`, `S3_FORCE_PATH_STYLE` | `us-east-1`, `true` |

If a service reads different names, map them from `stack.env()` in your conftest or
global setup; don't rename them here, because the two helpers must stay in step.

Images default to `pgvector/pgvector:pg16`, `redis:7-alpine` and a digest-pinned
`cgr.dev/chainguard/minio` (MinIO no longer publishes `minio/minio` on Docker Hub). To
match the compose stack exactly, set `STACK_POSTGRES_IMAGE`, `STACK_REDIS_IMAGE` and
`STACK_MINIO_IMAGE`.

Requirements: a Docker daemon. GitHub's `ubuntu-latest` runners have one, so
`python-ci.yml` and `node-ci.yml` need no extra setup. Self-hosted runners need Docker
and permission to use it.

## Adopting in llm_orchestration (Python)

1. Add the helper as a dev dependency, pinned to a commit of the CI repo:

   ```sh
   uv add --dev "stack-fixtures @ git+https://github.com/jeeprep/ci@<sha>#subdirectory=fixtures/python"
   # pip: add the same requirement string to requirements-dev.txt
   ```

2. Register the fixtures in the top-level `conftest.py`. This starts nothing on its own;
   containers start the first time a test asks for `stack` or `stack_env`, once per session.

   ```python
   pytest_plugins = ["stack_fixtures.pytest_plugin"]
   ```

3. Use them:

   ```python
   # tests/integration/test_jobs.py
   import pytest
   from fastapi.testclient import TestClient

   @pytest.fixture(scope="session")
   def client(stack_env):          # DATABASE_URL, REDIS_URL, S3_* are set from here on
       from app.main import create_app   # import after env is set if settings load at import
       with TestClient(create_app()) as c:
           yield c

   def test_enqueue_job(client):
       assert client.post("/jobs", json={"kind": "roadmap.generate"}).status_code == 202
   ```

   Need only some services, or several stacks? Use the context manager directly:

   ```python
   from stack_fixtures import start_stack

   with start_stack(minio=False) as s:
       run_migrations(s.postgres_url)
   ```

Without Docker, tests using these fixtures are skipped locally and fail when `CI` is
set, so a runner without Docker can't pass by skipping everything.

## Adopting in website_backend or pdf_katex (TypeScript)

npm can't install a subdirectory of a git repo, so copy the two files:

1. Copy `typescript/src/stack.ts` and `typescript/src/vitest-global-setup.ts` into
   `test/support/` and note the CI repo commit in a comment at the top of each.
2. Add dev dependencies:

   ```sh
   npm i -D testcontainers @testcontainers/postgresql @testcontainers/redis
   ```

3. Keep integration tests in their own Vitest config so `vitest run` for unit tests stays
   Docker-free:

   ```ts
   // vitest.integration.config.ts
   import { defineConfig } from "vitest/config";
   export default defineConfig({
     test: {
       include: ["test/integration/**/*.test.ts"],
       globalSetup: ["./test/support/vitest-global-setup.ts"],
       hookTimeout: 180_000,
     },
   });
   ```

   ```jsonc
   // package.json
   "scripts": { "test": "vitest run && vitest run -c vitest.integration.config.ts" }
   ```

   `node-ci.yml` runs `vitest run`. To run both suites in CI, either merge the configs
   with Vitest projects or pass `vitest-args: "-c vitest.integration.config.ts"` from a
   second caller job.

4. In tests, read `process.env.DATABASE_URL` and the rest. The global setup sets them
   before test workers start:

   ```ts
   import { buildApp } from "../../src/app";
   const app = await buildApp({ databaseUrl: process.env.DATABASE_URL!, redisUrl: process.env.REDIS_URL! });
   ```

   For one-off use outside Vitest: `const s = await startStack({ redis: false }); ... await s.stop();`.

`stack.ts` creates the bucket with a small SigV4 signer (`signedS3Fetch`) to avoid
pulling an S3 SDK in. Use your normal S3 client for anything else.

`STACK_SKIP=1` turns the global setup into a no-op, for running unit tests on a machine
without Docker.
