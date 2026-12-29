# Deploy

Scope: the compose stack in `compose/` on a single host (local, staging, or a small production box).
All commands run from `compose/` on the target host. `C="docker compose"` below.

## Preconditions

- Each repo's CI is green on the commit being deployed and has pushed an image tagged with the
  **git SHA** to `IMAGE_REGISTRY`. Never deploy `latest` or a branch tag; rollback depends on
  knowing the previous SHA.
- Migrations in this release are **expand-only** (add tables/columns/indexes, no drops or renames
  of anything the previous release reads). Contract changes go in a later release. See `rollback.md`.
- Last night's backup exists and the last restore drill passed (`backup-restore-drill.md`).
- For releases with migrations: take a fresh Postgres dump first (step 2).

## Steps

1. **Record what is running now** (this is your rollback target):
   ```sh
   cp .env .env.previous
   $C images --format '{{.Service}} {{.Repository}}:{{.Tag}}' | tee "deploy-$(date -u +%Y%m%dT%H%M%SZ).before"
   ```
2. **Back up Postgres** when the release has migrations:
   ```sh
   mkdir -p ../backups && $C exec -T postgres sh -c 'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" --format=custom' \
     > "../backups/pg-predeploy-$(date -u +%Y%m%dT%H%M%SZ).dump"
   ```
3. **Set the new tags** in `stack.env` (`WEBSITE_BACKEND_TAG`, `LLM_ORCHESTRATION_TAG`,
   `PDF_KATEX_TAG`, `WEBSITE_FRONTEND_TAG`) and any new variables, then render:
   ```sh
   ./render-env.sh stack.env && $C config -q
   ```
   `render-env.sh` refuses to run if `stack.env` is missing a key that `.env.example` has, so a
   release that adds a variable must update `.env.example` in this repo first.
4. **Pull** (fails fast if a tag was not pushed):
   ```sh
   $C pull website_backend llm_orchestration pdf_katex website_frontend
   ```
5. **Migrate**, one service at a time, before any app container is replaced:
   ```sh
   $C run --rm llm_orchestration_migrate
   $C run --rm website_backend_migrate
   ```
   If a migration fails: stop here. The running containers still serve the old schema. Fix forward or
   restore from step 2 (see `rollback.md`).
6. **Replace app containers, back to front**, waiting for health each time:
   ```sh
   $C up -d --no-build --no-deps --wait pdf_katex
   $C up -d --no-build --no-deps --wait llm_orchestration
   $C up -d --no-build --no-deps --wait website_backend    # drains tutor sockets with close 1012
   $C up -d --no-build --no-deps --wait website_frontend
   ```
   `--no-deps` keeps compose from recreating Postgres, Redis or MinIO. Replacing `website_backend`
   sends SIGTERM; it has `WEBSITE_BACKEND_STOP_GRACE` to close sockets with 1012, and clients resume
   with `last_event_id`. On one host there is a short gap (seconds) while the new container starts;
   schedule production deploys outside peak study hours.
7. **Verify** (10 minutes):
   - `$C ps` shows every service `healthy`; `minio-init` and the migrate jobs `exited (0)`.
   - `curl -fsS http://127.0.0.1:${BACKEND_HOST_PORT:-8080}/v1/healthz` and the frontend `/api/healthz` return 200.
   - Grafana "HTTP" dashboard: 5xx ratio back under 1%, p95 near its pre-deploy level.
   - Grafana "Tutor socket": open sockets recovered to the pre-deploy level within ~2 minutes,
     resume success above 98%.
   - Grafana "Jobs": waiting jobs and oldest job age not growing.
   - `$C logs --since 10m website_backend llm_orchestration | grep -iE 'error|fatal' | head`.
8. **Record the deploy**: keep the `.before` file and the new `$C images` output with the change log.

If any check in step 7 fails and the cause is not obvious within 15 minutes, roll back (`rollback.md`).

## First-time setup on a new host

```sh
cp .env.example stack.env   # fill every value; secrets from the vault
chmod 600 stack.env
./render-env.sh stack.env
docker compose up -d --wait
docker compose --profile observability up -d --wait    # optional on dev machines
```

`postgres/init/` runs only when the `pgdata` volume is empty. Changing `WEBSITE_BACKEND_DB_PASSWORD`
later does nothing by itself: run `ALTER ROLE website_backend PASSWORD '...'` as the superuser and
re-render.
