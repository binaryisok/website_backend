# Backup, restore and drill: PostgreSQL and object storage

`deploy/backup.sh` backs up one PostgreSQL database and every bucket in one
MinIO (S3-compatible) server, both running in Docker, and restores them.
`test/backup.test.ts` runs it against real PostgreSQL 18 and MinIO
containers in `npm test`.

`deploy/backup-offsite.sh` runs it every night from a systemd timer,
encrypts each set to an OpenPGP public key, copies it off-host, reads the
copy back, records a `backup_last_success_timestamp` metric and deletes old
copies (BAK-2 in [IMPROVEMENTS.md](IMPROVEMENTS.md)). Its drill restores the
off-host copy. `test/backup-offsite.test.ts` runs it against PostgreSQL 18
and two MinIO containers, one standing in for the off-host storage.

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
deploy/backup.sh drill [--keep] [--set SET]   # --set drills an existing set instead of a new one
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

Run the drill before any destructive migration (see
[plan.md](plan.md#risks-and-release-controls)), and the off-host drill
below monthly. Run it on the host that runs the stack, with the variables
above set:

```bash
deploy/backup.sh drill
```

The drill does the following:

1. It takes a new backup set while the application keeps running, or uses
   the set given with `--set`.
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

`drill.txt` also has `backup_taken`, `backup_age_seconds` (the RPO at drill
time) and `live <db> since backup`, the number of tables whose live row
count differs from the set and the rows added and removed since then.

### Drill from the off-host copy

`deploy/backup-offsite.sh drill` is the monthly drill. It needs the secret
key, so run it from an operator session with `BACKUP_GPG_SECRET_KEY_FILE`
pointing at a temporary copy, or on a restore host with the same variables.
It fetches the newest off-host set (or `STAMP`), then runs
`deploy/backup.sh drill --set` on it, which restores into scratch targets,
compares and cleans up as above. It adds `source`,
`fetch_and_decrypt_seconds` and `rto_seconds` (fetch, decrypt, restore and
check) to the record, appends the record to `BACKUP_DIR/drills.log` and
deletes the decrypted set.

Record each run in the drill log below with the `drill.txt` lines. If a
drill fails, keep the set, fix the cause and run the drill again before the
next release.

## Schedule, encryption and the off-host copy

`deploy/backup-offsite.sh run` does one scheduled run:

1. It takes a lock (`BACKUP_DIR/.offsite.lock`), so a second run started
   while one is going fails at once.
2. It runs `deploy/backup.sh backup` and, unless `BACKUP_LEDGER=0`, writes
   the erasure ledger to `BACKUP_DIR/ledger-<stamp>.tsv` with
   `deploy/backup.sh ledger`. This is the daily ledger export the next
   sections ask for.
3. It encrypts a tar of the set, and the ledger, with
   `gpg --recipient-file BACKUP_GPG_RECIPIENT_FILE` (AES-256) in a temporary
   keyring that is deleted afterwards.
4. It uploads them to `OFFHOST_S3_TARGET` as `sets/<stamp>.tar.gpg` and
   `ledger/<stamp>.tsv.gpg`, then downloads each one and compares its
   SHA-256 with the file it sent.
5. Only then does it write `BACKUP_METRICS_FILE` and prune (see
   [Retention](#retention)). A failed run records nothing and deletes
   nothing, so older copies stay until a run succeeds.

It prints the new set's path. Exit codes: 0 success, 1 failure, 2 usage.
Secrets reach `mc` on stdin, as in `backup.sh`; the test checks that no
secret or passphrase appears in the output.

| Variable | Meaning |
| --- | --- |
| `OFFHOST_S3_ENDPOINT` | URL of S3-compatible storage at another provider or site. The script cannot check that it is off-host; that is the operator's choice |
| `OFFHOST_S3_TARGET` | `bucket[/prefix]` for `sets/` and `ledger/` |
| `OFFHOST_S3_ACCESS_KEY`, `OFFHOST_S3_SECRET_KEY` | credentials for that bucket: list, read, write and delete under the prefix |
| `OFFHOST_DOCKER_NETWORK` | network of the `mc` container (default `bridge`) |
| `MC_IMAGE` | image with `mc`; required when `S3_CONTAINER` is unset |
| `BACKUP_GPG_RECIPIENT_FILE` | the public key. Only this half is on the stack host |
| `BACKUP_GPG_SECRET_KEY_FILE`, `BACKUP_GPG_PASSPHRASE` | the secret key and its passphrase, for `fetch` and `drill` only |
| `BACKUP_RETENTION_DAYS` | off-host copies older than this are deleted (default 29) |
| `BACKUP_LOCAL_RETENTION_DAYS` | local sets, `.partial` leftovers and ledger exports older than this are deleted (default 7) |
| `BACKUP_METRICS_FILE` | Prometheus textfile to write (optional) |
| `BACKUP_LEDGER` | `0` skips the ledger export, for a database without migration 013 |

### Encryption key

Create the key pair on an operator's machine, not on the stack host. Keep
the secret key and its passphrase in the team's password manager and in one
offline copy. Losing it makes every off-host copy unreadable.

```bash
gpg --quick-gen-key 'Study backups <ops@example.org>' rsa4096 cert never
gpg --quick-add-key "$(gpg --with-colons -k ops@example.org | awk -F: '/^fpr/ {print $10; exit}')" rsa4096 encr never
gpg --armor --export ops@example.org > recipient.asc                 # to /etc/study-backup/ on the host
gpg --armor --export-secret-keys ops@example.org > study-backup-secret.asc   # never to the stack host
```

Use RSA, not GnuPG's default cv25519 encryption subkey. `fetch` imports the
secret key into a fresh keyring, and libgcrypt 1.12.0 (Ubuntu 26.04's
1.12.0-2ubuntu1.1) randomly refuses imported cv25519 keys with "Bad
passphrase" ([Launchpad bug 2174038](https://bugs.launchpad.net/bugs/2174038),
fixed upstream in 1.12.1). CI hit this with the first version of the test.

Encryption hides the data but does not prove who wrote a copy: anyone with
the public key and write access to the bucket can add one. `fetch` therefore
accepts only plain files and directories under `<stamp>/`, and
`backup.sh verify` checks the set's checksums and dump before anything is
restored. Use a bucket with versioning or object lock if the provider has it.

### Installing the schedule

`deploy/systemd/` has the units. The timer starts the service at 02:30 UTC
every night, with up to 15 minutes of random delay, and `Persistent=true`
runs a missed start after the host boots.

```bash
sudo useradd --system --home-dir /srv/backups/study --groups docker study-backup
sudo install -d -o study-backup -m 0700 /srv/backups/study
sudo install -d -m 0750 -g study-backup /etc/study-backup
sudo install -m 0640 -g study-backup recipient.asc /etc/study-backup/recipient.asc
sudo install -m 0600 deploy/systemd/study-backup.env.example /etc/study-backup/backup.env
sudoedit /etc/study-backup/backup.env      # fill in the secrets and targets
sudo cp deploy/systemd/study-backup.{service,timer} /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now study-backup.timer
sudo systemctl start study-backup.service && journalctl -u study-backup.service -n 20
```

The units assume the checkout is at `/srv/website_backend`; change
`ExecStart` if it is elsewhere. Membership of the `docker` group is
equivalent to root on the host, so this user is as trusted as the stack's
operator. The environment file holds secrets. systemd reads it as root, so
keep it at mode 0600 owned by root.

### Metric

After a good run the script writes, atomically and mode 0644:

```text
# TYPE backup_last_success_timestamp gauge
backup_last_success_timestamp 1798581884
```

The value is the Unix time of the snapshot in the newest set whose
encrypted copy was read back off-host, so `time() -
backup_last_success_timestamp` is the current RPO. The file is in
node_exporter's textfile collector format. Neither stack runs node_exporter
yet, so nothing scrapes it and the OBS-2 backup age alert is not added.

### Commands

```bash
deploy/backup-offsite.sh run                 # the scheduled run
deploy/backup-offsite.sh list                # stamps of the off-host sets, oldest first
deploy/backup-offsite.sh fetch [STAMP] DIR   # newest set by default; prints DIR/STAMP
deploy/backup-offsite.sh drill [STAMP]       # the drill from the off-host copy
```

`fetch` downloads the copy, decrypts it (a changed copy fails gpg's
integrity check), unpacks it into `DIR/<stamp>`, writes the ledger to
`DIR/<stamp>.ledger.tsv` if there is one and runs `backup.sh verify`.

## Full restore after losing the data

1. Stop the API and workers so nothing writes.
2. Start the data services on empty volumes. On the platform stack, run
   `docker compose up -d --wait postgres minio`. The init script creates the
   roles and empty schemas.
3. Fetch the newest set with `deploy/backup-offsite.sh fetch DIR` on a
   machine that has the secret key (it runs `backup.sh verify`), or use a
   local set and run `deploy/backup.sh verify SET`.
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

The scheduled run does this every night (`ledger-<stamp>.tsv` locally and
`ledger/<stamp>.tsv.gpg` off-host); `fetch` decrypts it next to the set.
The ledger only grows, so the newest export covers every older set. Each
line is `<hex hash><TAB><UTC time>`.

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
longer window together with BAK-1.

After each good run, `backup-offsite.sh run` deletes off-host sets and
ledger copies whose stamp is more than `BACKUP_RETENTION_DAYS` (29) days old,
and local sets, `.partial` directories and `ledger-*.tsv` exports more than
`BACKUP_LOCAL_RETENTION_DAYS` (7) days old. It never deletes the set it has
just made. With nightly runs the oldest off-host copy is therefore at most
about 30 days old just before the next run. If runs keep failing, nothing is
deleted and copies age past 30 days; the metric shows this. Pruning uses the
stamp in the object name, so a provider lifecycle rule (delete after 30
days) can be added as a second guard. Files the script did not write, such
as `erasures-*.tsv` from restores and `drills.log`, are kept.

Ledger entries must be kept at least as long as the oldest set. The
database's ledger is never pruned, and each export holds all of it. The
ledger is a pseudonymous record of deleted accounts and needs the owner's
approval.

## Drill log

| Date (UTC) | Target | Result | Data | Times |
| --- | --- | --- | --- | --- |
| 2026-12-29 19:51 | Platform stack data services (`deploy/platform/stack`, ephemeral overlay, project `jee-backup-drill`): PostgreSQL 16.16 with pgvector and Chainguard MinIO. The `app` schema was created by the backend's migrations as role `website_backend`, with 5 accounts registered through `/v1/auth/register`. Seeded `pdf-exports` and `uploads` buckets hold 4 objects, because no service writes to MinIO yet. | PASS | 13 tables, 22 rows; 2 buckets, 4 objects, 484 KiB; set 544 KiB. The dump has the `app` and `orchestration` schemas and the `vector` extension. The scratch database and buckets were removed afterwards. | backup 1 s, restore and verify 1 s |
| 2026-12-29 22:05 | Off-host drill (`backup-offsite.sh run`, then `drill`) on the platform stack after a passing smoke run (`deploy/platform/run.sh`, ephemeral overlay, project `jee-integration`): PostgreSQL 16.16 with pgvector and Chainguard MinIO. The stack's backend clone is at f9b197e, which predates migration 013, so the run used `BACKUP_LEDGER=0`. 5 accounts came from the smoke run and the drill's registrations; `pdf-exports` and `uploads` were seeded with 4 objects. The off-host target was a second MinIO container on the same host. | PASS | 16 tables, 30 rows; 2 buckets, 4 objects, 488 KiB; set 572 KiB, encrypted copy 552 KiB. Restored counts equal the set's in every table. 2 accounts registered after the backup: `1 tables differ, +2 -0 rows`. Scratch targets, the decrypted set and the test key were removed. | run (backup, encrypt, upload, read back) 1 s; RPO at drill 23 s; fetch and decrypt 0 s; restore and verify 1 s; RTO 2 s |
| 2026-12-29 23:34 | Off-host drill with the erasure ledger (`backup-offsite.sh run`, then `drill`, then `fetch`) on the platform stack after a passing smoke run (`deploy/platform/run.sh` with `E2E_NO_BUILD=1`, ephemeral overlay, project `jee-integration`): PostgreSQL 16.16 with pgvector and Chainguard MinIO. The stack's backend image predates migration 013, so `node dist/src/migrate.js` from this checkout (3995bed) applied migrations 010 to 016 first. 5 accounts were registered through `/v1/auth/register` and one was purged by `purgeAccount` after its deletion request was backdated 31 days, which wrote 1 `erasure_ledger` entry. `pdf-exports` and `uploads` were seeded with 4 objects. The off-host target was a second MinIO container on the same host, bucket `study-offhost/nightly`. | PASS | 21 tables, 40 rows; 2 buckets, 4 objects, 352 KiB; set 448 KiB, encrypted copy 431 KiB, encrypted ledger 543 B. Off-host held `sets/20261229T233412Z.tar.gpg` and `ledger/20261229T233412Z.tsv.gpg`; the set starts with an OpenPGP PKESK packet. Restored counts equal the set's in all 21 tables. 2 accounts registered after the backup: `1 tables differ, +2 -0 rows`. `fetch` decrypted a ledger byte-identical to the local `ledger-20261229T233412Z.tsv` (1 line), and the dump lists `erasure_ledger`. No scratch database, scratch bucket or gpg-agent was left. | run (backup, ledger export, encrypt, upload, read back) 2 s; RPO at drill 29 s; fetch and decrypt 2 s; restore and verify 1 s; RTO 4 s |

Notes on the 2026-12-29 run: the host's root filesystem had 0 bytes free.
MinIO could not create `$HOME/.minio`, so the run used a temporary override
that set `HOME=/data` (tmpfs), and MinIO's Compose healthcheck failed because
`mc` could not write its config. The server itself served requests. The
llm_orchestration, pdf_katex, frontend and API containers were not started,
because the backend, frontend and PDF images are not built on this host.
This was not production data. The test set was deleted after the run.

Notes on the 2026-12-29 22:05 run: this was the first drill through the
off-host path, and the "off-host" MinIO ran on the same host, so it shows
that the encryption, upload, read-back and fetch work, not that the copy
survives losing the host. The key pair was made for the drill and deleted
with the copies. The metric file read `backup_last_success_timestamp
1798581884` (22:04:44 UTC, the set's stamp). This was not production data.
The first drill on staging with real off-host storage is still to do.

Notes on the 2026-12-29 23:34 run: this was the first off-host drill that
carried the erasure ledger, so it covers the `BACKUP_LEDGER=1` default the
22:05 run skipped. The copies were encrypted to a passphrase-protected RSA
3072 key made for the drill; the key, the pepper, the off-host credentials
and all copies were deleted with the stack afterwards. The metric file read
`backup_last_success_timestamp 1798587252` (23:34:12 UTC, the set's stamp).
The off-host MinIO again ran on the same host, so this does not show that
the copy survives losing the host. This was not production data.
