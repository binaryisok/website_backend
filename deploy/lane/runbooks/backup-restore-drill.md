# Backup and restore drill: Postgres and the object store

Goal: prove monthly that last night's backups restore and contain what production has. A backup
that has never been restored does not count. The drill restores into **scratch targets on the same
server** (a scratch database, scratch buckets) and never touches live data.

The commands below were run end to end against the compose stack (pgvector 1.0.0-pg17,
Chainguard MinIO) while this runbook was written.

All commands from `compose/`, on the stack host. `C="docker compose"`.

## What is backed up

| Data | How | Where | Keep |
|---|---|---|---|
| Postgres database (`app` + `orchestration` schemas, extensions) | nightly `pg_dump --format=custom` | `../backups/pg/`, then copied off-host | 14 nightly, 8 weekly |
| Postgres roles (password hashes: secret) | `pg_dumpall --roles-only` | same, encrypted | with the dump |
| MinIO buckets `S3_BUCKET_UPLOADS`, `S3_BUCKET_EXPORTS` | nightly `mc mirror --preserve` | `../backups/minio/<bucket>/`, then off-host | 14 days |
| Accidental overwrite/delete inside a bucket | bucket versioning (enabled by `minio-init`) | MinIO itself | until a lifecycle rule expires noncurrent versions |
| Redis | not backed up | | Queue state and idempotency keys are rebuildable; jobs in flight are lost |

`../backups/` is on the same disk as the data. It protects against bad migrations and operator
mistakes, not against losing the host. Copy it off-host (encrypted, e.g. `restic` or `rclone crypt`)
after each run. That copy is the real backup; the drill should start from it.

## Nightly backup

```sh
STAMP=$(date -u +%Y%m%dT%H%M%SZ)
install -d -m 700 ../backups/pg ../backups/minio

# Postgres
$C exec -T postgres sh -c 'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" --format=custom' > "../backups/pg/pg-$STAMP.dump"
$C exec -T postgres sh -c 'pg_dumpall -U "$POSTGRES_USER" --roles-only' > "../backups/pg/roles-$STAMP.sql"
chmod 600 ../backups/pg/*

# Object store (root credentials from env/minio.env; runs as your uid so files are yours)
$C run --rm -T --user "$(id -u):$(id -g)" -v "$PWD/../backups/minio:/backup" --entrypoint sh minio-init -c '
  set -eu; export MC_CONFIG_DIR=/tmp/.mc
  mc alias set jee http://minio:9000 "$MINIO_ROOT_USER" "$MINIO_ROOT_PASSWORD" >/dev/null
  for b in "$S3_BUCKET_UPLOADS" "$S3_BUCKET_EXPORTS"; do
    mkdir -p "/backup/$b"                       # mc does not create it for an empty bucket
    mc mirror --json --preserve --overwrite "jee/$b" "/backup/$b" >/dev/null
  done'
```

`mc mirror` without `--remove` keeps objects that were deleted from the bucket; the backup only
grows. Prune it with the off-host tool's retention, not with `--remove`.

## Drill (monthly, about 30 minutes)

Write down start time, which backup you used, and each result. File the notes with the date.

### 1. Postgres

```sh
DUMP=$(ls -1t ../backups/pg/pg-*.dump | head -1); echo "drilling $DUMP"
$C exec -T postgres sh -c 'pg_restore --list' < "$DUMP" | head -20      # readable at all?

$C exec -T postgres sh -c 'createdb -U "$POSTGRES_USER" jee_restore_drill'
time $C exec -T postgres sh -c 'pg_restore -U "$POSTGRES_USER" -d jee_restore_drill --exit-on-error' < "$DUMP"
```

Compare row counts, live against restored. Expect the restored counts to be equal or slightly
lower (writes since the dump):

```sh
cat > /tmp/counts.sql <<'SQL'
SELECT format('SELECT %L AS tbl, count(*) FROM %I.%I', schemaname||'.'||relname, schemaname, relname)
FROM pg_stat_user_tables ORDER BY 1 \gexec
SQL
$C exec -T postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -At -f -' < /tmp/counts.sql > /tmp/live.txt
$C exec -T postgres sh -c 'psql -U "$POSTGRES_USER" -d jee_restore_drill -At -f -' < /tmp/counts.sql > /tmp/restored.txt
diff /tmp/live.txt /tmp/restored.txt; rm -f /tmp/counts.sql /tmp/live.txt /tmp/restored.txt
```

Spot checks in the restored copy (adjust table names to the current schema):

```sh
$C exec -T postgres sh -c 'psql -U "$POSTGRES_USER" -d jee_restore_drill -c "\dx"'   # vector extension present
$C exec -T postgres sh -c 'psql -U "$POSTGRES_USER" -d jee_restore_drill -c "\dn"'   # app, orchestration with their owners
```

Clean up: `$C exec -T postgres sh -c 'dropdb -U "$POSTGRES_USER" jee_restore_drill'`

Pass: restore finished without errors, every table present, counts within the expected delta,
restore time recorded (this is your recovery time for a full restore).

### 2. Object store

Restore each bucket from the backup into a scratch bucket and compare it with the live one:

```sh
$C run --rm -T --user "$(id -u):$(id -g)" -v "$PWD/../backups/minio:/backup:ro" --entrypoint sh minio-init -c '
  set -eu; export MC_CONFIG_DIR=/tmp/.mc
  mc alias set jee http://minio:9000 "$MINIO_ROOT_USER" "$MINIO_ROOT_PASSWORD" >/dev/null
  d=drill-$(date -u +%Y%m%d%H%M%S)
  for b in "$S3_BUCKET_UPLOADS" "$S3_BUCKET_EXPORTS"; do
    mc mb "jee/$d-$b"
    mc mirror --json "/backup/$b" "jee/$d-$b" >/dev/null
    echo "$b: live=$(mc ls --recursive "jee/$b" | wc -l) restored=$(mc ls --recursive "jee/$d-$b" | wc -l)"
    mc diff "jee/$b" "jee/$d-$b" | head -20       # no output = identical
    mc rb --force "jee/$d-$b"
  done'
```

Pass: counts match (live may have a few more objects created since the backup), `mc diff` lists
only objects newer than the backup, and a sample object opens (download one PDF export and one
uploaded image through the scratch bucket before removing it, if you want a visual check).

### 3. Undo an overwrite or delete (versioning)

Run this once per drill on a test key so the team remembers how:

```sh
$C run --rm -T --entrypoint sh minio-init -c '
  set -eu; export MC_CONFIG_DIR=/tmp/.mc
  mc alias set jee http://minio:9000 "$MINIO_ROOT_USER" "$MINIO_ROOT_PASSWORD" >/dev/null
  B="jee/$S3_BUCKET_UPLOADS"; K=drill/versioning-check.txt
  echo v1 | mc pipe -q "$B/$K" >/dev/null; echo v2 | mc pipe -q "$B/$K" >/dev/null; mc rm -q "$B/$K"
  mc ls --versions "$B/$K"                       # shows DEL, v2, v1 with version ids
  mc ls --versions "$B/$K" | while read -r _d _t _z _s _c id n _op _k; do [ "$n" = v1 ] && echo "$id" > /tmp/v; done
  mc cp -q --version-id "$(cat /tmp/v)" "$B/$K" "$B/$K" >/dev/null
  echo "restored content: $(mc cat "$B/$K")"   # expect v1
  mc rm -q --versions --force "$B/$K"'
```

For a real incident, list versions of the affected key, pick the last good version id by time, and
`mc cp --version-id <id>` it over the current key.

## Full restore after losing the host

1. Provision the host, install Docker, check out this repo, restore `stack.env` from the vault,
   `./render-env.sh stack.env`.
2. Fetch the latest off-host backup into `../backups/`.
3. Start only the data services: `$C up -d --wait postgres redis minio minio-init`.
   `postgres/init` creates the roles and empty schemas on the new volume.
4. Restore Postgres into the live database name:
   `$C exec -T postgres sh -c 'pg_restore -U "$POSTGRES_USER" -d "$POSTGRES_DB" --clean --if-exists --exit-on-error' < ../backups/pg/pg-<stamp>.dump`
   (`--clean` drops the empty schemas the init script just created and recreates them from the dump.)
5. Restore buckets: the mirror block from the drill with the target `jee/$b` instead of a scratch bucket.
6. Start the apps at the tags from the last deploy record: `$C up -d --no-build --wait`.
7. Run the verification from `deploy.md` step 7. Data written after the backup is lost; tell support the window.
