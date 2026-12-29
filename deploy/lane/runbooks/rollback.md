# Rollback

Use when a deploy made things worse and the fix is not quick. Rolling back images is cheap;
rolling back the database is not. Decide which one you need before touching anything.

All commands from `compose/`. `C="docker compose"`.

## Decide

| Situation | Action |
|---|---|
| New code is broken, migrations were expand-only (the normal case) | **Image rollback** only. The old code ignores the new columns. |
| A migration itself corrupted or dropped data | **Image rollback + database restore**. You lose writes since the dump; get approval first. |
| Only one service is bad | Roll back that service only, as long as its API is compatible with the others. |
| Contract change shipped (removed field, new required field) | Roll back every service that changed in the release together. |

Do not write down-migrations under pressure. If the previous release cannot run against the new
schema, the migration was not expand-only; restore the database or fix forward.

## Image rollback

1. Find the previous tags: `.env.previous` (saved by the deploy) or the `deploy-*.before` file.
2. Put those tags back in `stack.env`, render, and check:
   ```sh
   ./render-env.sh stack.env && $C config -q
   $C config --images | sort
   ```
3. Replace containers back to front, waiting for health:
   ```sh
   for s in pdf_katex llm_orchestration website_backend website_frontend; do
     $C up -d --no-build --no-deps --wait "$s" || break
   done
   ```
   Do not run the migrate jobs: the old images' migrations are already applied.
4. Verify as in `deploy.md` step 7. Note the time; queued jobs created by the bad release may fail
   under the old code. Check the Jobs dashboard failure ratio and re-submit or cancel them.

## Database restore (destructive, needs a second person)

This replaces the live database with the pre-deploy dump. Every write after the dump is lost.

1. Stop the writers so nothing lands mid-restore:
   ```sh
   $C stop website_frontend website_backend llm_orchestration pdf_katex
   ```
2. Keep a copy of the broken state for analysis:
   ```sh
   $C exec -T postgres sh -c 'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" --format=custom' \
     > "../backups/pg-broken-$(date -u +%Y%m%dT%H%M%SZ).dump"
   ```
3. Restore into a new database, then swap names (keeps the broken one until you are sure):
   ```sh
   DUMP=../backups/pg-predeploy-<timestamp>.dump
   $C exec -T postgres sh -c 'createdb -U "$POSTGRES_USER" -O "$POSTGRES_USER" jee_restore' 
   $C exec -T postgres sh -c 'pg_restore -U "$POSTGRES_USER" -d jee_restore --exit-on-error' < "$DUMP"
   $C exec -T postgres sh -c 'psql -U "$POSTGRES_USER" -d postgres -v ON_ERROR_STOP=1 \
     -c "ALTER DATABASE \"$POSTGRES_DB\" RENAME TO \"${POSTGRES_DB}_broken\"" \
     -c "ALTER DATABASE jee_restore RENAME TO \"$POSTGRES_DB\"" \
     -c "GRANT CONNECT ON DATABASE \"$POSTGRES_DB\" TO website_backend, llm_orchestration" \
     -c "REVOKE CONNECT ON DATABASE \"$POSTGRES_DB\" FROM PUBLIC"'
   ```
   The dump contains the `app` and `orchestration` schemas with their owners; the roles already
   exist on this server, so ownership comes back as before.
4. Roll back images (section above), then start the stack: `$C up -d --no-build --wait`.
5. Redis still holds jobs and idempotency keys from after the dump. Jobs that point at rows that no
   longer exist will fail; that is expected. Tell support which window of user writes was lost.
6. After a day without problems: `dropdb ${POSTGRES_DB}_broken`.

## Object store

App releases do not change MinIO data. If a bad release overwrote or deleted objects, recover the
affected keys from versions instead of restoring the bucket (see `backup-restore-drill.md`, "Undo
an overwrite or delete").
