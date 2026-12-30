# Operations: deploy, rollback, scaling and backups

This is the routine operations guide for the backend release stack
(`deploy/docker-compose.yml`: services `db`, `migrate` and `api`). It gives
the commands for a deploy, a rollback, adding or removing API replicas and
the backup schedule. Incidents, restores and the audit log are in
[RUNBOOK.md](RUNBOOK.md). Backup internals are in
[backup-restore.md](backup-restore.md). The eight-container platform stack
in `deploy/platform` is a test harness and is not covered here.

## Conventions

Every command runs on the stack host from the checkout at
`/srv/website_backend`. That is the path the backup units in
`deploy/systemd/` assume. The Compose project name is the default,
`deploy`, so the containers are `deploy-db-1`, `deploy-migrate-1` and
`deploy-api-1`.

```sh
cd /srv/website_backend
function study_stack() { docker compose -f deploy/docker-compose.yml "$@"; }
export B=http://127.0.0.1:${PORT:-3000}
```

The shell must hold the same environment the stack was started with.
`POSTGRES_PASSWORD`, `JWT_SECRET`, `ERASURE_PEPPER`, `API_IMAGE` and the
upstream settings listed in
[Backend release deployment](RUNBOOK.md#backend-release-deployment) come
from the deployment secret store, never from a file in the checkout. Never
change `POSTGRES_PASSWORD`, `JWT_SECRET` or `ERASURE_PEPPER` as part of a
deploy or a rollback. A different `POSTGRES_PASSWORD` fails the migrate job,
a new `JWT_SECRET` signs every user out, and a new `ERASURE_PEPPER` stops
replayed erasures from matching.

## Deploy

A deploy replaces the API image with a released digest. The `migrate`
service applies any new files in `migrations/` in one transaction, under an
advisory lock, before the new API starts. Plan 10 minutes. The API is down
from the `stop` in step 5 until step 6 reports `(healthy)`. Draining can
take up to the 4-minute `stop_grace_period`.

1. Pick the release and load its digest. Use a fresh private directory.

   ```sh
   export VERSION=v1.0.0
   dir=$(mktemp -d)
   gh release download "$VERSION" -R binaryisok/website_backend -p image.env -D "$dir"
   grep -Ex 'API_IMAGE=ghcr\.io/binaryisok/website_backend@sha256:[0-9a-f]{64}' "$dir/image.env"
   ```

   Stop if `grep` prints nothing. Record the image that is running now. It
   is the rollback target:

   ```sh
   export PREVIOUS_IMAGE=$(docker inspect --format '{{.Config.Image}}' "$(study_stack ps -q api)")
   echo "$PREVIOUS_IMAGE"
   ```

   Then switch the shell to the new digest, and set the same value in the
   secret store so a later restart uses it:

   ```sh
   set -a; . "$dir/image.env"; set +a
   ```

2. Check out the same tag, so `deploy/docker-compose.yml` and the backup
   scripts match the image: `git fetch --tags && git checkout "$VERSION"`.

3. On a test host, not the stack host, check the digest:

   ```sh
   docker pull "$API_IMAGE"
   bash deploy/test-image.sh "$API_IMAGE"
   ```

   The script uses its own Compose project on port 39101 and removes only
   its own database.

4. List the migrations this release will apply. Lines starting with `>`
   are new:

   ```sh
   diff <(study_stack exec -T db psql -U postgres -Atc 'SELECT name FROM migrations ORDER BY name') \
        <(docker run --rm --entrypoint ls "$API_IMAGE" migrations)
   ```

   Read each new file. If one drops, renames or rewrites a column or
   table, or adds a constraint the old code can break, the release cannot
   be rolled back by image alone (see [Rollback](#rollback)). In that case
   run `deploy/backup.sh drill` first, as
   [backup-restore.md](backup-restore.md#drill) requires before destructive
   migrations.

5. Take a fresh backup, then drain. The backup unit runs the full nightly
   job as its own user: a new set, the erasure ledger and the encrypted
   off-host copy. `start` returns when the run has finished.

   ```sh
   sudo systemctl start study-backup.service
   journalctl -u study-backup.service -n 20 --no-pager
   ```

   The run is good when the journal ends with the new set's path and
   `systemctl show -p Result study-backup.service` prints `Result=success`.
   Remove the API from the
   proxy, then stop it. SIGTERM sends a `drain` frame to tutor sockets,
   gives turns 3 seconds and lets leased jobs finish:

   ```sh
   study_stack stop api
   ```

6. Pull and start:

   ```sh
   study_stack pull
   study_stack up -d --wait
   ```

   If this prints `service "migrate" didn't complete successfully: exit 1`,
   go to [incident 2](RUNBOOK.md#2-migration-failed-during-a-deploy). The
   failed migration has rolled back, so the old schema is still in place.

7. Verify, then add the API back to the proxy:

   ```sh
   study_stack ps -a --format 'table {{.Service}}\t{{.Image}}\t{{.Status}}'
   curl -sS -w ' HTTP %{http_code}\n' $B/v1/ready
   study_stack logs --no-log-prefix migrate | grep erasure.replayed
   curl -sS $B/v1/status; echo
   ```

   Expect `api` `(healthy)` on the new digest, `migrate` `Exited (0)`,
   `{"status":"ok"} HTTP 200` and one `erasure.replayed` line.
   `/v1/status` shows each configured upstream as `ok`. It allows 30
   requests a minute per client IP, so call it once. Then sign in with the
   designated test account and open a tutor socket, as in
   [Release and verification](RUNBOOK.md#release-and-verification).

## Rollback

Roll back when the new release fails its checks in step 7, or when
BackendHighErrorRatio or BackendUnavailable fire after a deploy. Restore
service first and debug later.

### Image rollback

This is the normal case. It is correct when every migration applied since
`PREVIOUS_IMAGE` only adds tables, columns, indexes or rows, which is the
rule for this repository ([plan.md](plan.md#risks-and-release-controls)).
`/v1/ready` checks only that the running image's own migrations are
recorded. An older image is therefore ready on a newer schema, and its
migrate job finds nothing to apply and exits 0.

```sh
export API_IMAGE=$PREVIOUS_IMAGE        # and set it in the secret store
study_stack stop api
study_stack up -d --wait
study_stack ps -a --format 'table {{.Service}}\t{{.Image}}\t{{.Status}}'
curl -sS -w ' HTTP %{http_code}\n' $B/v1/ready
```

If `PREVIOUS_IMAGE` was lost, load the earlier release's digest instead of
the first line, with that release's tag:

```sh
dir=$(mktemp -d)
gh release download v1.0.0 -R binaryisok/website_backend -p image.env -D "$dir"
set -a; . "$dir/image.env"; set +a
```

Keep the checkout, and therefore `deploy/docker-compose.yml`, at the new
tag. Change only `API_IMAGE`. Older Compose files can name another database
image. v1.0.0's names `postgres:18-alpine`, and starting it on the current
pgvector volume corrupts the text indexes (see
[Moving the database to pgvector](RUNBOOK.md#moving-the-database-to-pgvector)).
Never run `study_stack down -v` and never delete the `data` volume during a
rollback.

### Schema rollback

If a migration in the release was not additive, the old image may fail on
the new schema even though `/v1/ready` passes. There are no down
migrations. Recover from the backup set taken in deploy step 5:

1. Leave the current project stopped (`study_stack stop api`) and keep its
   volume.
2. Restore that set into a new project with the previous image, following
   [Restore drill and cutover](RUNBOOK.md#restore-drill-and-cutover). Pass
   the newest erasure ledger to the migrate step, so accounts purged after
   the backup stay erased.
3. Reconcile the writes made between the backup and the stop, get approval
   for any that are lost, and only then point the proxy at the recovered
   project.

## Scaling

### What one replica does

Each `api` container is one Node.js process. It serves HTTP and both tutor
sockets, and it runs the job worker, the notification and email workers,
and the daily retention and purge runs. Replicas coordinate only through
PostgreSQL. Jobs, outbox rows and purges are claimed with
`FOR UPDATE SKIP LOCKED`, the daily retention run takes an advisory lock,
and account admission locks the account row. So any number of replicas can
share one database, and the per-account job and tutor limits stay exact.

| Resource | Per replica | Effect of adding replicas |
| --- | --- | --- |
| Job worker | Runs one job at a time and polls every 500 ms when idle | Job throughput grows with the replica count. Add a replica when `job_queue_depth` stays high (JobQueueBacklog) while upstreams are healthy. |
| PostgreSQL connections | Up to 10 (the `pg` pool default), plus 1 for the migrate job | Keep `10 × replicas + 1` below `max_connections` minus other clients. |
| Sign-in attempt budget | 100 per minute per peer address, in memory | Behind the proxy every client has the proxy's address, so the total is 100 × replicas a minute. Keep per-client limits at the proxy. |
| Tutor turns | Live frames go only to sockets on the process that runs the turn | A client that resumes on another replica replays the stored events but misses the live frames of a turn still running elsewhere. Route `/v1/tutor` and `/v1/tutor/ws` with sticky sessions. |
| Counters in `/metrics` | Failure, purge and budget counters are per process | Sum them across instances. `job_queue_depth` is the same on every replica, so take the `max` ([observability.md](observability.md)). |

Check the connection headroom before adding a replica:

```sh
study_stack exec -T db psql -U postgres -Atc 'SHOW max_connections'
study_stack exec -T db psql -U postgres -Atc "SELECT count(*) FROM pg_stat_activity WHERE backend_type = 'client backend'"
```

### Add a replica

`study_stack up --scale api=2` fails with
`Bind for 127.0.0.1:3000 failed: port is already allocated`, because the
`api` service publishes one fixed host port. Add each extra replica as its
own service with its own loopback port instead. Save this file outside the
checkout, at `/etc/study/api-replicas.yml`:

```yaml
services:
  api-2:
    extends:
      file: /srv/website_backend/deploy/docker-compose.yml
      service: api
    ports: !override
      - "127.0.0.1:${API_2_PORT:?required}:3000"
```

`extends` copies the image, the environment, the dependency on `migrate`,
the healthcheck and the 4-minute grace period from `api`. `!override`
replaces the published port. It needs Docker Compose 2.24.4 or later. For
a third replica, add `api-3` with `API_3_PORT` the same way.

From now on, include the file in every command, including the deploy and
rollback commands above:

```sh
export API_2_PORT=3001
function study_stack() { docker compose -f deploy/docker-compose.yml -f /etc/study/api-replicas.yml "$@"; }
study_stack up -d --wait
study_stack ps -a --format 'table {{.Service}}\t{{.Status}}'
curl -sS -w ' HTTP %{http_code}\n' http://127.0.0.1:3000/v1/ready
curl -sS -w ' HTTP %{http_code}\n' http://127.0.0.1:3001/v1/ready
```

Both lines print `{"status":"ok"} HTTP 200`. Add the new port to the
proxy's upstream. With nginx, `ip_hash` gives the sticky routing the tutor
sockets need:

```nginx
upstream study_api {
    ip_hash;
    server 127.0.0.1:3000;
    server 127.0.0.1:3001;
}
```

### Deploy with replicas, one at a time

With two or more replicas a deploy needs no downtime, as long as every new
migration is additive. Follow the deploy steps, but replace steps 5 and 6
with these commands:

```sh
sudo systemctl start study-backup.service
study_stack pull
study_stack run --rm migrate              # applies the new migrations once
study_stack up -d --wait --no-deps api    # api-2 serves while api restarts
study_stack up -d --wait --no-deps api-2
```

Before each `up`, take that replica out of the proxy upstream. Put it back
when the `up` returns, which is once the replica is healthy.
Image rollbacks use the same sequence with `API_IMAGE=$PREVIOUS_IMAGE`.

### Remove a replica

Take it out of the proxy upstream first. Then stop it, which drains it, and
remove it:

```sh
study_stack stop api-2
study_stack rm -f api-2
```

Delete `api-2` from `/etc/study/api-replicas.yml`. If no replicas are
left, go back to the one-file `study_stack` from
[Conventions](#conventions) and run `study_stack up -d --wait --remove-orphans`.

### The database

All replicas share the one `db` container, so scaling the API does not
scale PostgreSQL. The manifest sets no CPU or memory limits. Size the host
for the database first. There are no read replicas or connection pooler in
this stack. Watch disk with `study_stack exec -T db df -h /var/lib/postgresql`,
because a full disk stops all writes (see
[incident 1](RUNBOOK.md#1-api-down-or-not-ready)).

## Backup cadence

| What | When | Command or unit | Kept |
| --- | --- | --- | --- |
| Backup set, erasure ledger export, encrypted off-host copy | Every night at 02:30 UTC, with up to 15 minutes of random delay. A run missed while the host was off runs after boot. | `study-backup.timer` starts `study-backup.service`, which runs `deploy/backup-offsite.sh run` | Off-host for 29 days. Local sets and ledger exports for 7 days. |
| Pre-deploy backup | Before every deploy (deploy step 5) | `sudo systemctl start study-backup.service` | The same as the nightly sets |
| Local drill | Before any release with a destructive migration | `deploy/backup.sh drill` | Writes `drill.txt` into the set |
| Off-host drill | Monthly, and before the next release if a drill failed | `deploy/backup-offsite.sh drill`, run by an operator who has the secret key | Appends to `BACKUP_DIR/drills.log`. Record it in the [drill log](backup-restore.md#drill-log). |

Pruning happens only after a good run, so a failing schedule never deletes
the last good copy. With the nightly schedule the recovery point is at most
about 24 hours and 15 minutes old. The oldest off-host copy is at most
about 30 days old, inside the 30-day limit in
[backup-restore.md](backup-restore.md#retention).

### Configure the schedule for this stack

Install the units as in
[Installing the schedule](backup-restore.md#installing-the-schedule). The
example environment file targets the platform stack. For this stack set
these lines in `/etc/study-backup/backup.env`:

```sh
PG_CONTAINER=deploy-db-1
PG_USER=postgres
PG_DB=postgres
S3_CONTAINER=
MC_IMAGE=cgr.dev/chainguard/minio:latest
BACKUP_DIR=/srv/backups/study
```

This stack has no MinIO, so `S3_CONTAINER` stays empty and only PostgreSQL
is backed up. `backup-offsite.sh` still needs an image with `mc` for the
off-host upload. `MC_IMAGE` uses the MinIO image of the platform stack.
Fill in the `OFFHOST_*` lines, `BACKUP_GPG_RECIPIENT_FILE` and the
retention lines as in the example file.

### Check that backups are running

`as_backup` runs a command the way the unit does: as `study-backup`, with
the `docker` group and with `/etc/study-backup/backup.env` read by systemd.
The secrets therefore never appear on a command line.

```sh
function as_backup() {
  sudo systemd-run --quiet --wait --pipe --uid=study-backup --gid=study-backup \
    -p SupplementaryGroups=docker -p EnvironmentFile=/etc/study-backup/backup.env \
    -p WorkingDirectory=/srv/backups/study "$@"
}
systemctl list-timers study-backup.timer
systemctl show -p Result -p ExecMainExitTimestamp study-backup.service
journalctl -u study-backup.service --since -2d --no-pager | tail -n 20
echo $(( $(date +%s) - $(awk '/^backup_last_success_timestamp/ {print $2}' /var/lib/node_exporter/textfile/backup.prom) ))
as_backup /srv/website_backend/deploy/backup-offsite.sh list
```

`Result=success` means the last run passed. The `echo` prints the age of
the newest good off-host copy in seconds. Above 93600 (26 hours), a
nightly run was missed or failed. No alert covers this yet, because
neither stack runs node_exporter (see
[backup-restore.md](backup-restore.md#metric)), so check it each working
day. `list` prints the off-host stamps, oldest first. The newest should be
from last night.

### Run the drills

Local drill, with `as_backup` from the previous section:

```sh
as_backup /srv/website_backend/deploy/backup.sh drill
```

It takes a new set, restores it into a scratch database `drill_<random>`
on the same server, requires every table's row count to match the set,
drops the scratch database and prints `backup_age_seconds` and
`restore_and_verify_seconds`.

The monthly off-host drill needs the secret key, which never lives on the
stack host. Follow
[Drill from the off-host copy](backup-restore.md#drill-from-the-off-host-copy)
from an operator session on a restore host. Delete the temporary key file
when the drill ends.

To restore after losing the data, follow
[Full restore after losing the data](backup-restore.md#full-restore-after-losing-the-data)
and then [Erasure replay after a restore](backup-restore.md#erasure-replay-after-a-restore).
