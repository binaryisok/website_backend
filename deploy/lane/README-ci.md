# CI harness

Shared CI for the five platform repos: reusable GitHub Actions workflows, Testcontainers
fixtures, a k6 load profile and a health smoke script.

```
templates/            reusable workflows (on: workflow_call)
templates/callers/    the ci.yml each repo copies
fixtures/             Postgres+Redis+MinIO helpers for pytest and Vitest (see fixtures/README.md)
scripts/smoke-health.sh      hit every service's health endpoint
scripts/k6/backend-load.js   load profile: tutor chat, question search, PDF job submit
```

## Setup in the shared CI repo

The examples assume this lane is published as `jeeprep/ci`. Replace the owner where you
see it.

1. Copy `templates/*.yml` (not `callers/`) into `.github/workflows/` of `jeeprep/ci`.
   GitHub only runs reusable workflows from that directory.
2. Settings → Actions → General → Access: allow repositories in the organization, so
   the private repos can call these workflows.
3. For the nightly: add the repository variable `STACK_ORG` if the five repos aren't
   owned by the CI repo's owner. Add the secret `STACK_READ_TOKEN` (fine-grained,
   contents:read on the five repos) if they are private. Add `compose/docker-compose.yml`
   and `compose/.env.ci` from the infra lane (see "Nightly" below).
4. Tag a release (`v1`) and point callers at the tag, or at a commit SHA, instead of
   `@main`.

## Which workflow each repo copies

Each repo copies one file from `templates/callers/` to `.github/workflows/ci.yml`. It
runs on every pull request and on pushes to `main`.

| Repo | Copy | Calls | Runs |
|---|---|---|---|
| llm_orchestration | `callers/llm_orchestration.yml` | `python-ci.yml` | uv (if `uv.lock`) or pip install, `ruff check`, `ruff format --check`, pytest |
| website_backend | `callers/website_backend.yml` | `node-ci.yml` | `npm ci`, lint (if a script exists), typecheck, `vitest run` |
| pdf_katex | `callers/pdf_katex.yml` | `node-ci.yml` | same as website_backend; typecheck is skipped if there's no `tsconfig.json` |
| website_frontend | `callers/website_frontend.yml` | `next-ci.yml` | `npm ci`, lint, typecheck, `next build`, Playwright on Chromium with a 15-minute cap |
| 5thbrain-android | `callers/5thbrain-android.yml` | `android-ci.yml` | JDK 21, find or install the Android SDK, `testDebugUnitTest`, `gradle check` |

`nightly-stack.yml` runs only in the CI repo, not in the five repos.

What each repo needs for its template to work:

- **llm_orchestration**: ruff and pytest in the dev dependencies (`uv.lock`, or
  `requirements-dev.txt` / a `dev` extra). The template installs both for pip repos
  anyway.
- **website_backend, pdf_katex**: a committed `package-lock.json` and `vitest` in
  devDependencies. A `typecheck` script is used if present, otherwise `tsc --noEmit`.
- **website_frontend**: `next`, `@playwright/test` and `typescript` in devDependencies.
  `playwright.config.ts` needs a `webServer` that starts the built app (`npm run start`)
  and a project named `chromium`. If the project has another name, set `playwright-args`.
- **5thbrain-android**: a committed Gradle wrapper. Its checksum is validated, so
  edited wrapper jars fail.

Inputs common to all templates: `working-directory`, `timeout-minutes`, `repository` and
`ref` (used by the nightly), and `report-name`. Template-specific inputs are listed at the
top of each file.

## What a red run means

A run is red when a step exits non-zero. The failing step name tells you which kind of
failure it is.

| Failing step | Meaning | First thing to check |
|---|---|---|
| Install (uv) | `uv.lock` is out of date with `pyproject.toml`, or a package couldn't be fetched | run `uv lock` and commit |
| Install (pip) / npm ci | lockfile and manifest disagree, or the registry is down | run `npm install` and commit `package-lock.json`; re-run if it's a registry outage |
| Ruff lint / Ruff format | lint errors or unformatted code (annotations point at lines) | run `ruff check --fix . && ruff format .` |
| Lint / Typecheck | ESLint or `tsc` errors | run the same script locally |
| Pytest / Vitest | a test failed. "pytest collected no tests" means the suite is empty or misconfigured, which also counts as red | the JUnit artifact (`*-report`) and the log |
| Build | `next build` failed: type, import or prerender errors | `npx next build` locally |
| Install Chromium | Playwright browser download or apt failure; usually infrastructure | re-run once; if it's red again, check the Playwright version |
| Playwright (Chromium) | an e2e test failed, or the 15-minute cap was hit. Playwright stops 1 minute early, so a report exists either way | `playwright-report/` and `test-results/` artifacts (traces) |
| Locate / Install Android SDK, Accept SDK licenses | the runner has no usable SDK and the install failed | runner image; on self-hosted runners, `ANDROID_HOME` |
| Set up Gradle | the wrapper checksum doesn't match a real Gradle release | restore `gradle/wrapper/gradle-wrapper.jar` |
| Unit tests / Gradle check | unit test, lint or other verification failure | `android-reports` artifact (`build/reports/`) |
| Job "cancelled" at the time limit | something hung (a test waiting on a socket, a dev server that never started) | the last log lines before the cut |

Integration tests that use `fixtures/` also fail, rather than skip, when Docker is
missing on a CI runner. A green run therefore means they actually ran.

### Nightly (`nightly-stack.yml`)

Runs at 02:00 IST and on manual dispatch (`ref` input, default `main`). It runs the five
per-repo templates against `main` in parallel with `stack-smoke`, and a final `report`
job writes a result table to the run summary. Each red row in that table means:

| Red job | Meaning |
|---|---|
| one repo's job | `main` of that repo is broken. Same reading as the table above. The PR gate either didn't run or was merged red |
| `stack-smoke` → Preflight | `compose/docker-compose.yml` or `compose/.env.ci` is missing or invalid in the CI repo |
| `stack-smoke` → Build and start stack | an image failed to build, or a container never became healthy within 10 minutes. The "Dump container state and logs" step shows which one |
| `stack-smoke` → Health smoke | every container is up, but at least one `/healthz` isn't 200. The log has one PASS or FAIL line per service |
| only `stack-smoke` red, all repos green | the repos pass alone but not together: config drift, a contract mismatch, or env vars missing from `.env.ci` |

The summary also records the short SHA of every repo under test, so a red night can be
matched to the commit that caused it.

The compose file is expected to build each service from `${STACK_ROOT}/<repo>`. The
nightly checks the repos out to `stack/<repo>` and sets `STACK_ROOT`. `compose/.env.ci`
holds throwaway values for throwaway containers and has no real credentials.

## Scripts

### Health smoke

```sh
bash scripts/smoke-health.sh
BACKEND_URL=https://staging-api.jeeprep.example PDF_URL=skip bash scripts/smoke-health.sh
```

Defaults: backend `:8080/v1/healthz` (from `contracts/openapi.yaml`), llm_orchestration
`:8000/healthz`, pdf_katex `:3001/healthz`, frontend `:3000/api/healthz`. Each one can be
overridden with `<NAME>_URL` / `<NAME>_HEALTH_PATH`. The Android app has no server and is
reported as N/A. Exit code 1 if any service fails after `SMOKE_RETRIES` attempts.

### k6 load profile

```sh
k6 run -e TOKEN="$LOADTEST_JWT" scripts/k6/backend-load.js                    # smoke, 30 s
k6 run -e PROFILE=load -e BASE_URL=https://staging-api.jeeprep.example/v1 \
       -e TOKENS="$JWT1,$JWT2" scripts/k6/backend-load.js                     # ~11 min
```

There are three scenarios:

- **question_search** runs `GET /content/search?kinds=question`, open-model arrival
  rate.
- **chat** creates one tutor session per VU and sends non-streamed messages to it, with
  3 to 8 s of think time.
- **job_submit** sends `POST /pdf/exports` with an `Idempotency-Key`, then polls
  `GET /jobs/{id}` until the job reaches a terminal state.

| Profile | search peak | chat VUs | job submits | length |
|---|---|---|---|---|
| smoke | 2/s | 1 | 12/min | 30 s |
| load | 50/s | 30 | 120/min | ~11 min |
| stress | 300/s | 200 | 600/min | ~10 min |

A red k6 run (exit code 99) means a threshold broke:

- search p95 ≥ 300 ms
- full chat reply p95 ≥ 15 s
- job submit p95 ≥ 500 ms
- job queued-to-terminal p95 ≥ 45 s
- error rate above 1 to 2 %
- any 429

A 429 means the load-test users' quotas weren't raised, so it measures quota config
rather than capacity. Point llm_orchestration at a stub model provider before running
`load` or `stress`, or the chat scenario spends real model tokens.

Tokens are passed with `-e` at run time. Don't commit them or put them in a workflow file.
