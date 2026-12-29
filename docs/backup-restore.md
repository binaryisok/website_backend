# Backup, restore and drill: PostgreSQL and object storage

`deploy/backup.sh` backs up one PostgreSQL database and every bucket in one
MinIO (S3-compatible) server, both running in Docker, and restores them.
`test/backup.test.ts` runs it against real PostgreSQL 18 and MinIO
containers in `npm test`.

This is the procedure. Running it on a schedule, encrypting the sets and
copying them off-host are still open (BAK-2 in
[IMPROVEMENTS.md](IMPROVEMENTS.md)).

## What a backup set contains

`backup` writes `BACKUP_DIR/<UTC stamp>/` with mode 0700. It first writes
the files to `<stamp>.partial` and renames the directory only when every step
has succeeded. A directory without `.partial` is therefore complete.

| File | Content |
| --- | --- |
| `postgres.dump` | `pg_dump --format=custom` of `PG_DB`, taken from an exported snapshot |
| `tables.tsv` | exact row count of every table, taken in the same snapshot as the dump |
| `roles.sql` | `pg_dumpall --roles-only`. It contains password hashes, so treat it as a secret |
| `server.txt` | PostgreSQL server version |
| `buckets.txt`, `objects/<bucket>/<key>` | every bucket, mirrored with `mc mirror --preserve` after the dump |
| `objects.sha256` | SHA-256 of every object file |
| `SHA256SUMS` | SHA-256 of all of the files above |

The script takes the objects after the dump, so every object the database
referenced at dump time is in the set. Objects created later may be in the
set too, which does no harm. The set does not keep object metadata such as
`Content-Type` or bucket settings such as versioning and lifecycle rules.

## Configuration

Secrets come only from the environment. The script feeds the S3 credentials
to `mc` on stdin, so they never appear in a command line, a container's
environment or the script's output (the test checks the output).
PostgreSQL is reached through `docker exec` on the server's local socket as
`PG_USER`, so it needs no password.

| Variable | Meaning |
| --- | --- |
| `PG_CONTAINER` | PostgreSQL container (required) |
| `PG_USER`, `PG_DB` | superuser and database (defaults `postgres`, `postgres`) |
| `S3_CONTAINER` | MinIO container. If it is unset, only PostgreSQL is backed up |
| `S3_ACCESS_KEY`, `S3_SECRET_KEY` | credentials that can list, read and write all buckets |
| `S3_PORT`, `MC_IMAGE` | MinIO port inside its container (9000), and an image with `mc` (by default the MinIO container's own image) |
| `BACKUP_DIR` | where sets are written (default `./backups`) |

For the platform stack (`deploy/platform/stack`):

```bash
set -a; . deploy/platform/stack/.env; set +a
export PG_CONTAINER=$(docker compose -p "$COMPOSE_PROJECT_NAME" ps -q postgres) PG_DB=study
export S3_CONTAINER=$(docker compose -p "$COMPOSE_PROJECT_NAME" ps -q minio)
export S3_ACCESS_KEY=$MINIO_ROOT_USER S3_SECRET_KEY=$MINIO_ROOT_PASSWORD
export BACKUP_DIR=/srv/backups/study   # absolute, outside the checkout
```

For the backend release stack (`deploy/docker-compose.yml`, PostgreSQL only),
set `PG_CONTAINER` to the `db` service's container and leave `PG_DB` at
`postgres` and `S3_CONTAINER` unset.

## Commands

```bash
deploy/backup.sh backup          # prints the new set's path
deploy/backup.sh verify SET      # checksums of every file and object, and the dump's table of contents
deploy/backup.sh restore SET [--db NAME] [--bucket-prefix PREFIX] [--replace]
deploy/backup.sh drill [--keep]
deploy/backup.sh ledger [--db NAME]   # prints the erasure ledger for an off-host copy
```

`restore` verifies the set first. It restores into database `NAME`
(default `<PG_DB>_restore`) and into buckets named `PREFIX<bucket>`
(default prefix `restore-`). It checks every target before it changes
anything, and it refuses a database or bucket that already exists unless
you pass `--replace`. With `--replace` it runs `pg_restore --clean
--if-exists` in one transaction and overwrites objects. Objects that are in
a target bucket but not in the set are counted and left in place.
After restoring, it compares every table's row count with `tables.tsv` and
reads every restored object back to compare it with `objects.sha256`. Any
difference fails the restore. Exit codes: 0 success, 1 failure, 2 usage.

With `--replace`, `restore` first copies the target's `erasure_ledger` to
`BACKUP_DIR/erasures-<db>-<UTC stamp>.tsv` and merges it back after the
counts are checked, so purges recorded since the backup survive. If the
restored dump has no `erasure_ledger` table (it predates migration 013), the
restore fails after the counts with the saved file's path. Run the migrate
step with that file before starting the API.

A restore into a scratch database does not copy database-level settings
(`REVOKE CONNECT ... FROM PUBLIC`, per-database grants), because the dump is
taken without `--create`. Role-level settings such as `search_path` are in
`roles.sql`, not in the dump.

## Drill

Run the drill monthly and before any destructive migration (see
[plan.md](plan.md#risks-and-release-controls)). Run it on the host that runs
the stack, with the variables above set:

```bash
deploy/backup.sh drill
```

The drill does the following:

1. It takes a new backup set while the application keeps running.
2. It verifies the set's checksums.
3. It restores the set into the scratch database `drill_<random>` and
   scratch buckets `drill-<random>-<bucket>` on the same servers. Live
   data is never written.
4. It requires every table's row count to match exactly. Because the dump
   and the counts come from one snapshot, writes during the backup do not
   cause differences.
5. It requires every object's SHA-256 to match.
6. It drops the scratch database and buckets. Pass `--keep` to inspect them
   first.
7. It writes `drill.txt` into the set and prints the result, the size and
   the backup and restore times. The restore time is the recovery time for
   a full restore of this data size.

Record each run in the drill log below with the `drill.txt` lines. If a
drill fails, keep the set, fix the cause and run the drill again before the
next release.

## Full restore after losing the data

1. Stop the API and workers so nothing writes.
2. Start the data services on empty volumes. On the platform stack, run
   `docker compose up -d --wait postgres minio`. The init script creates the
   roles and empty schemas.
3. Fetch the set from the off-host copy and run `deploy/backup.sh verify SET`.
4. Run `deploy/backup.sh restore SET --db "$PG_DB" --bucket-prefix "" --replace`.
5. Only if the roles are missing or their passwords must match the backup,
   apply `roles.sql` with `psql -U postgres`. "Role already exists" errors
   for roles the init script created are expected.
6. Start the application and verify that a test account can sign in and
   read its own job.

Data written after the backup is lost, so tell support the time window.
Accounts purged after the backup come back with the restore. Step 6 erases
them again only if the migrate step sees a ledger at least as new as the
last purge; see the next section.

## Erasure replay after a restore

A dump taken before a purge still holds the purged account and its rows.
Pending deletions and retention re-apply on their own after a restore,
because their timestamps come back with the data. Completed purges do not,
so the backend keeps a ledger of them (BAK-1).

- The purge writes `sha256(account_id || ERASURE_PEPPER)` and the purge
  time to `erasure_ledger` in the same transaction as the erasure. The table
  holds no account IDs, emails or content.
- The migrate step, `node dist/src/migrate.js [LEDGER_FILE...]`, applies
  migrations, merges the given ledger exports and then erases every account
  whose hash is in the ledger, with the same deletes as the purge. It logs
  one `erasure.replayed` line with counts only. It runs before the API in the
  Dockerfile command and in the `migrate` service of
  `deploy/docker-compose.yml`, so every start replays the ledger in the
  database. Running it again is safe, and accounts with no entry are
  untouched. Any malformed line rejects the whole file before anything
  changes.
- `ERASURE_PEPPER` must be the same for the API and the migrate job and must
  never change. Entries written under another pepper no longer match.
  Entries written while it was unset are unpeppered and still match.

The ledger in a restored database is only as new as the dump. Keep a newer
copy off-host:

```bash
deploy/backup.sh ledger > "/srv/erasure-ledger/$(date -u +%Y%m%dT%H%M%SZ).tsv"
```

Run it after each purge run, or at least daily, and copy the file off-host
with the backup sets. Scheduling it is part of BAK-2. Each line is
`<hex hash><TAB><UTC time>`.

Restore cases:

1. `restore --replace` over a database that still exists keeps that
   database's ledger (see Commands). Start the stack and the migrate step
   erases the accounts.
2. After losing the database, restore as in the previous section, then run
   the migrate step with the newest off-host ledger copy before step 6. For
   the backend release stack:

   ```bash
   study_stack run --rm -v /srv/erasure-ledger/LATEST.tsv:/tmp/ledger.tsv:ro \
     migrate node dist/src/migrate.js /tmp/ledger.tsv
   ```

   Check that the `erasure.replayed` line shows `ledger_imported` greater
   than 0 when the file has entries the dump lacks.

## Retention

Backup sets hold personal data and are not covered by the 30-day purge. Keep
no set older than 30 days, as BAK-2 requires, unless the owner approves a
longer window together with BAK-1. The script does not prune sets.
Ledger entries must be kept at least as long as the oldest set; nothing
prunes them yet. The ledger is a pseudonymous record of deleted accounts and
needs the owner's approval.

## Drill log

| Date (UTC) | Target | Result | Data | Times |
| --- | --- | --- | --- | --- |
| 2026-12-29 19:51 | Platform stack data services (`deploy/platform/stack`, ephemeral overlay, project `jee-backup-drill`): PostgreSQL 16.16 with pgvector and Chainguard MinIO. The `app` schema was created by the backend's migrations as role `website_backend`, with 5 accounts registered through `/v1/auth/register`. Seeded `pdf-exports` and `uploads` buckets hold 4 objects, because no service writes to MinIO yet. | PASS | 13 tables, 22 rows; 2 buckets, 4 objects, 484 KiB; set 544 KiB. The dump has the `app` and `orchestration` schemas and the `vector` extension. The scratch database and buckets were removed afterwards. | backup 1 s, restore and verify 1 s |

Notes on the 2026-12-29 run: the host's root filesystem had 0 bytes free.
MinIO could not create `$HOME/.minio`, so the run used a temporary override
that set `HOME=/data` (tmpfs), and MinIO's Compose healthcheck failed because
`mc` could not write its config. The server itself served requests. The
llm_orchestration, pdf_katex, frontend and API containers were not started,
because the backend, frontend and PDF images are not built on this host.
This was not production data. The test set was deleted after the run.
