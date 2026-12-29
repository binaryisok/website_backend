#!/usr/bin/env bash
# Back up and restore PostgreSQL and S3-compatible object storage (MinIO) running in Docker.
# Procedure and drill log: docs/backup-restore.md.
#
#   deploy/backup.sh backup                    write a new backup set under BACKUP_DIR
#   deploy/backup.sh verify  SET               check the set's checksums
#   deploy/backup.sh restore SET [--db NAME] [--bucket-prefix PREFIX] [--replace]
#   deploy/backup.sh drill   [--keep] [--set SET]  backup (or use SET), restore into scratch targets, compare, clean up
#   deploy/backup.sh ledger  [--db NAME]       print the erasure ledger (BAK-1) for an off-host copy
#
# Environment (secrets only through the environment, never as arguments):
#   PG_CONTAINER   PostgreSQL container name or ID (required)
#   PG_USER        superuser for pg_dump and pg_restore over the local socket (default postgres)
#   PG_DB          database to back up (default postgres)
#   S3_CONTAINER   MinIO container name or ID; unset backs up PostgreSQL only
#   S3_ACCESS_KEY, S3_SECRET_KEY  credentials that can list, read and write every bucket
#   S3_PORT        port MinIO listens on inside its container (default 9000)
#   MC_IMAGE       image providing mc (default: the S3 container's own image)
#   BACKUP_DIR     where sets are written (default ./backups)
set -euo pipefail
umask 077

PG_USER=${PG_USER:-postgres}
PG_DB=${PG_DB:-postgres}
S3_CONTAINER=${S3_CONTAINER:-}
S3_PORT=${S3_PORT:-9000}
BACKUP_DIR=${BACKUP_DIR:-./backups}

log() { printf 'backup.sh: %s\n' "$*" >&2; }
die() { log "error: $*"; exit 1; }
usage() { sed -n '2,9p' "$0" | sed 's/^# \{0,1\}//' >&2; exit 2; }

valid_db() { [[ $1 =~ ^[a-z_][a-z0-9_]{0,62}$ ]]; }
valid_bucket() { [[ $1 =~ ^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$ ]]; }

# psql on the server's local socket. SQL comes on stdin so -v variables are interpolated.
psql_at() { docker exec -i "$PG_CONTAINER" psql -X -q -At -v ON_ERROR_STOP=1 -U "$PG_USER" "$@"; }

COUNT_SQL="SELECT format('SELECT %L || E''\\t'' || count(*) FROM %I.%I', schemaname || '.' || tablename, schemaname, tablename)
FROM pg_tables WHERE schemaname NOT IN ('pg_catalog', 'information_schema') ORDER BY 1 \\gexec"

table_counts() { printf '%s\n' "$COUNT_SQL" | psql_at -d "$1" | LC_ALL=C sort; }

# The erasure ledger (migrations/013_erasure_ledger.sql) as "hex hash<TAB>UTC time" lines.
# Prints the quoted table name, or nothing if the database has none. More than one is an error.
ledger_table() {
  local t
  t=$(printf "SELECT format('%%I.%%I', schemaname, tablename) FROM pg_tables WHERE tablename = 'erasure_ledger'\n" | psql_at -d "$1")
  (($(grep -c . <<< "$t") <= 1)) || die "database $1 has more than one erasure_ledger table"
  printf '%s' "$t"
}
LEDGER_LINE=$'^[0-9a-f]{64}\t[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\\.[0-9]{1,6})?Z$'
ledger_export() { # ledger_export DB TABLE
  printf "SELECT encode(account_hash, 'hex') || E'\\t' || to_char(erased_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"') FROM %s ORDER BY 1\n" "$2" |
    psql_at -d "$1"
}
ledger_import() { # ledger_import DB TABLE FILE; merges, never removes entries
  [[ ! -s $3 ]] && return 0
  grep -Evq "$LEDGER_LINE" "$3" && die "$3 is not an erasure ledger export"
  { printf 'CREATE TEMP TABLE ledger_in (h text, t timestamptz);\nCOPY ledger_in FROM STDIN;\n'
    cat "$3"
    printf '\\.\nINSERT INTO %s SELECT decode(h, %s), t FROM ledger_in ON CONFLICT DO NOTHING;\n' "$2" "'hex'"
  } | psql_at -1 -d "$1" > /dev/null
}

db_exists() {
  [[ $(printf "SELECT count(*) FROM pg_database WHERE datname = :'n'\n" | psql_at -d postgres -v n="$1") == 1 ]]
}

# mc runs in a throwaway container that shares the MinIO container's network namespace, so the
# endpoint is loopback. Credentials reach mc's prompt on stdin, never a command line or environment.
mc_sh() { # mc_sh HOST_DIR:MOUNT SCRIPT [ARGS...]
  local mount=$1 script=$2; shift 2
  printf '%s\n%s\n' "$S3_ACCESS_KEY" "$S3_SECRET_KEY" |
    docker run --rm -i --network "container:$S3_CONTAINER" --read-only --tmpfs /tmp \
      --user "$(id -u):$(id -g)" -e MC_CONFIG_DIR=/tmp/.mc -v "$mount" --entrypoint bash "$MC_IMAGE" \
      -c "set -euo pipefail; mc alias set s3 http://127.0.0.1:$S3_PORT > /dev/null; $script" bash "$@"
}

require_env() {
  [[ -n ${PG_CONTAINER:-} ]] || die "PG_CONTAINER is not set"
  docker exec "$PG_CONTAINER" pg_isready -q -U "$PG_USER" || die "PostgreSQL in $PG_CONTAINER is not ready"
  if [[ -n $S3_CONTAINER ]]; then
    [[ -n ${S3_ACCESS_KEY:-} && -n ${S3_SECRET_KEY:-} ]] || die "S3_ACCESS_KEY and S3_SECRET_KEY must be set"
    MC_IMAGE=${MC_IMAGE:-$(docker inspect -f '{{.Config.Image}}' "$S3_CONTAINER")}
  fi
}

cmd_backup() {
  local stamp sdir part snap
  stamp=$(date -u +%Y%m%dT%H%M%SZ)
  mkdir -p "$BACKUP_DIR"
  sdir="$(cd "$BACKUP_DIR" && pwd)/$stamp"
  part="$sdir.partial"
  [[ ! -e $sdir && ! -e $part ]] || die "$sdir already exists"
  mkdir -p "$part/objects"

  # Row counts and the dump come from one exported snapshot, so restores can be checked exactly
  # while the application keeps writing.
  coproc PG { docker exec -i "$PG_CONTAINER" psql -X -q -At -v ON_ERROR_STOP=1 -U "$PG_USER" -d "$PG_DB" 2>&1; }
  pg_send() { printf '%s\n\\echo __END__\n' "$1" >&"${PG[1]}"; }
  pg_recv() {
    local line
    while IFS= read -r line <&"${PG[0]}"; do
      [[ $line == __END__ ]] && return 0
      printf '%s\n' "$line"
    done
    return 1
  }
  pg_send "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY; SELECT pg_export_snapshot();"
  pg_recv > "$part/.snapshot" || die "cannot open a snapshot on $PG_DB: $(cat "$part/.snapshot")"
  snap=$(cat "$part/.snapshot"); rm "$part/.snapshot"
  pg_send "$COUNT_SQL"
  pg_recv > "$part/.counts" || die "cannot count rows in $PG_DB: $(cat "$part/.counts")"
  LC_ALL=C sort "$part/.counts" > "$part/tables.tsv"; rm "$part/.counts"
  docker exec "$PG_CONTAINER" pg_dump -U "$PG_USER" -d "$PG_DB" --snapshot="$snap" --format=custom > "$part/postgres.dump" \
    || die "pg_dump failed"
  pg_send "COMMIT;"
  pg_recv > /dev/null || true
  local fd=${PG[1]}
  exec {fd}>&-
  wait "$PG_PID" || true
  docker exec "$PG_CONTAINER" pg_dumpall -U "$PG_USER" --roles-only > "$part/roles.sql" || die "pg_dumpall --roles-only failed"
  docker exec "$PG_CONTAINER" postgres --version > "$part/server.txt"

  # Objects after the dump: anything the database references at dump time is already stored.
  : > "$part/buckets.txt"
  if [[ -n $S3_CONTAINER ]]; then
    mc_sh "$part:/backup" '
      mc ls s3 > /tmp/buckets
      while read -r line; do b=${line##* }; echo "${b%/}"; done < /tmp/buckets > /backup/buckets.txt
      while read -r b; do
        mkdir -p "/backup/objects/$b"
        mc mirror --quiet --preserve "s3/$b" "/backup/objects/$b" > /dev/null
      done < /backup/buckets.txt' || die "object mirror failed"
  fi
  (cd "$part" && find objects -type f -print0 | LC_ALL=C sort -z | xargs -0 -r sha256sum > objects.sha256)
  (cd "$part" && sha256sum postgres.dump roles.sql tables.tsv buckets.txt objects.sha256 server.txt > SHA256SUMS)
  mv "$part" "$sdir"
  log "backup $sdir: $(wc -l < "$sdir/tables.tsv") tables, $(wc -l < "$sdir/buckets.txt") buckets, $(wc -l < "$sdir/objects.sha256") objects, $(du -sh "$sdir" | cut -f1)"
  printf '%s\n' "$sdir"
}

cmd_verify() {
  local sdir=${1:?verify needs a backup set}
  [[ -f $sdir/SHA256SUMS ]] || die "$sdir is not a complete backup set"
  (cd "$sdir" && sha256sum --quiet -c SHA256SUMS && { [[ ! -s objects.sha256 ]] || sha256sum --quiet -c objects.sha256; }) >&2 \
    || die "$sdir failed its checksums"
  [[ $(cd "$sdir" && find objects -type f | wc -l) == $(wc -l < "$sdir/objects.sha256") ]] \
    || die "$sdir has objects that are not in objects.sha256"
  docker exec -i "$PG_CONTAINER" pg_restore --list < "$sdir/postgres.dump" > /dev/null || die "$sdir/postgres.dump is unreadable"
  log "verify $sdir: checksums match"
}

cmd_restore() {
  local sdir=${1:?restore needs a backup set}; shift
  local db="${PG_DB}_restore" prefix=restore- replace=0 b
  while (($#)); do
    case $1 in
      --db) db=${2:?}; shift 2 ;;
      --bucket-prefix) prefix=${2?}; shift 2 ;;
      --replace) replace=1; shift ;;
      *) usage ;;
    esac
  done
  sdir=$(cd "$sdir" && pwd)
  cmd_verify "$sdir"
  valid_db "$db" || die "invalid database name: $db"
  if [[ -s $sdir/buckets.txt ]]; then
    [[ -n $S3_CONTAINER ]] || die "the set has buckets but S3_CONTAINER is not set"
    while read -r b; do
      valid_bucket "$prefix$b" || die "invalid target bucket name: $prefix$b"
    done < "$sdir/buckets.txt"
  fi

  # Refuse to touch existing targets unless --replace, and check all of them before changing any.
  local create=1
  if db_exists "$db"; then
    ((replace)) || die "database $db exists; pass --replace to restore over it"
    create=0
  fi
  if [[ -s $sdir/buckets.txt ]]; then
    mc_sh "$sdir:/backup:ro" '
      while read -r b; do
        if mc ls "s3/$1$b" > /dev/null 2>&1; then
          [ "$2" = 1 ] || { echo "bucket $1$b exists; pass --replace to restore over it" >&2; exit 1; }
        fi
      done < /backup/buckets.txt' "$prefix" "$replace" || die "refusing to restore buckets"
  fi

  # Erasures recorded in the target since the backup must survive the restore (BAK-1). Keep a copy
  # next to the sets, then merge it back after the counts are checked.
  local saved="" table
  if ((!create)); then
    table=$(ledger_table "$db")
    if [[ -n $table ]]; then
      mkdir -p "$BACKUP_DIR"
      saved="$(cd "$BACKUP_DIR" && pwd)/erasures-$db-$(date -u +%Y%m%dT%H%M%SZ).tsv"
      ledger_export "$db" "$table" > "$saved" || die "cannot read the erasure ledger in $db"
      if [[ -s $saved ]]; then log "restore: saved $(wc -l < "$saved") erasure ledger entries of $db to $saved"
      else rm -f "$saved"; saved=""; fi
    fi
  fi

  ((create)) && printf "CREATE DATABASE :\"n\" TEMPLATE template0\n" | psql_at -d postgres -v n="$db"
  local -a clean=()
  ((replace)) && clean=(--clean --if-exists)
  docker exec -i "$PG_CONTAINER" pg_restore -U "$PG_USER" -d "$db" --exit-on-error --single-transaction "${clean[@]}" \
    < "$sdir/postgres.dump" || die "pg_restore into $db failed"
  diff <(table_counts "$db") "$sdir/tables.tsv" >&2 || die "row counts in $db differ from the backup"
  log "restore: database $db matches $(wc -l < "$sdir/tables.tsv") table counts"
  if [[ -n $saved ]]; then
    table=$(ledger_table "$db")
    [[ -n $table ]] || die "the backup has no erasure_ledger; run the migrate step with $saved before starting the API"
    ledger_import "$db" "$table" "$saved"
    log "restore: merged the saved erasure ledger into $db"
  fi
  log "restore: run the migrate step (src/migrate.ts) before starting the API so it replays erasures"

  [[ -s $sdir/buckets.txt ]] || return 0
  mc_sh "$sdir:/backup:ro" '
    while read -r b; do
      mc mb --ignore-existing "s3/$1$b" > /dev/null
      mc mirror --quiet --overwrite "/backup/objects/$b" "s3/$1$b" > /dev/null
    done < /backup/buckets.txt' "$prefix" || die "object restore failed"
  # Read every restored object back and compare with the backup's checksums.
  local restored
  restored=$(mktemp)
  mc_sh "$sdir:/backup:ro" '
    while read -r b; do
      mc find "s3/$1$b" | while IFS= read -r path; do
        key=${path#"s3/$1$b/"}
        printf "%s  objects/%s/%s\n" "$(mc cat "$path" | sha256sum | cut -d" " -f1)" "$b" "$key"
      done
    done < /backup/buckets.txt' "$prefix" > "$restored" || { rm -f "$restored"; die "cannot read restored objects"; }
  # Every backed-up object must be present with its checksum. With --replace, objects written
  # after the backup may also exist; they are counted, not removed.
  local missing extra
  missing=$(LC_ALL=C comm -23 <(LC_ALL=C sort "$sdir/objects.sha256") <(LC_ALL=C sort "$restored"))
  extra=$(LC_ALL=C comm -13 <(LC_ALL=C sort "$sdir/objects.sha256") <(LC_ALL=C sort "$restored") | wc -l)
  rm -f "$restored"
  [[ -z $missing ]] || { printf '%s\n' "$missing" >&2; die "restored buckets are missing or differ in the objects above"; }
  ((extra == 0)) || log "restore: $extra objects in the target buckets are not in the backup (left in place)"
  log "restore: $(wc -l < "$sdir/buckets.txt") buckets under prefix '$prefix' match $(wc -l < "$sdir/objects.sha256") object checksums"
}

cmd_ledger() {
  local db=$PG_DB table
  case ${1:-} in
    --db) db=${2:?}; shift 2 ;;
    "") ;;
    *) usage ;;
  esac
  (($# == 0)) || usage
  valid_db "$db" || die "invalid database name: $db"
  table=$(ledger_table "$db")
  [[ -n $table ]] || die "database $db has no erasure_ledger table"
  ledger_export "$db" "$table"
}

cmd_drill() {
  # Globals, because the EXIT trap runs after this function returns.
  keep=0
  local from=""
  while (($#)); do
    case $1 in
      --keep) keep=1; shift ;;
      --set) from=${2:?}; shift 2 ;;
      *) usage ;;
    esac
  done
  id=$(od -An -N4 -tx1 /dev/urandom | tr -d ' \n')
  db="drill_$id"
  prefix="drill-$id-"
  drill_cleanup() {
    ((keep)) && { log "drill: kept database $db and buckets $prefix*"; return; }
    printf "SET client_min_messages = warning; DROP DATABASE IF EXISTS :\"n\" WITH (FORCE)\n" | psql_at -d postgres -v n="$db" || log "could not drop $db"
    if [[ -n $S3_CONTAINER && -n ${sdir:-} && -s $sdir/buckets.txt ]]; then
      mc_sh "$sdir:/backup:ro" 'while read -r b; do mc rb --force "s3/$1$b" > /dev/null 2>&1 || true; done < /backup/buckets.txt' "$prefix" \
        || log "could not remove buckets $prefix*"
    fi
  }
  t0=$(date +%s)
  if [[ -n $from ]]; then sdir=$(cd "$from" && pwd); else sdir=$(cmd_backup); fi
  trap drill_cleanup EXIT
  t1=$(date +%s)
  cmd_restore "$sdir" --db "$db" --bucket-prefix "$prefix"
  t2=$(date +%s)
  # Backup age (RPO at drill time) and how far the live database has moved since the snapshot.
  local stamp taken delta
  stamp=$(basename "$sdir")
  taken=$(date -u -d "${stamp:0:4}-${stamp:4:2}-${stamp:6:2}T${stamp:9:2}:${stamp:11:2}:${stamp:13:2}Z" +%s) \
    || die "set name $stamp is not a UTC stamp"
  delta=$(LC_ALL=C join -t $'\t' -a1 -a2 -e 0 -o 0,1.2,2.2 <(table_counts "$PG_DB") "$sdir/tables.tsv" |
    awk -F'\t' '$2 != $3 {n++; d = $2 - $3; if (d > 0) a += d; else r -= d} END {printf "%d tables differ, +%d -%d rows", n, a, r}')
  {
    echo "drill $(date -u +%Y-%m-%dT%H:%M:%SZ) PASS"
    echo "set $sdir"
    echo "server $(cat "$sdir/server.txt")"
    echo "database $PG_DB: $(wc -l < "$sdir/tables.tsv") tables, $(awk -F'\t' '{s+=$2} END {print s+0}' "$sdir/tables.tsv") rows"
    echo "objects: $(wc -l < "$sdir/buckets.txt") buckets, $(wc -l < "$sdir/objects.sha256") objects, $(du -sk "$sdir/objects" | cut -f1) KiB"
    echo "size $(du -sk "$sdir" | cut -f1) KiB"
    echo "backup_taken $(date -u -d "@$taken" +%Y-%m-%dT%H:%M:%SZ)"
    echo "backup_age_seconds $((t2 - taken))"
    echo "live $PG_DB since backup: $delta"
    [[ -n $from ]] || echo "backup_seconds $((t1 - t0))"
    echo "restore_and_verify_seconds $((t2 - t1))"
  } | tee "$sdir/drill.txt"
}

(($#)) || usage
command=$1; shift
case $command in
  backup) require_env; cmd_backup ;;
  verify) require_env; cmd_verify "$@" ;;
  restore) require_env; cmd_restore "$@" ;;
  drill) require_env; cmd_drill "$@" ;;
  ledger) require_env; cmd_ledger "$@" ;;
  *) usage ;;
esac
