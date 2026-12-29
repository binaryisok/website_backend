#!/usr/bin/env bash
# Scheduled backup with an encrypted off-host copy (BAK-2), and the drill that restores that copy.
# Wraps deploy/backup.sh. Schedule: deploy/systemd/. Procedure and drill log: docs/backup-restore.md.
#
#   deploy/backup-offsite.sh run                 backup, export the ledger, encrypt, upload, read back, metric, prune
#   deploy/backup-offsite.sh list                list the off-host sets, oldest first
#   deploy/backup-offsite.sh fetch [STAMP] DIR   download a set (default: newest), decrypt and verify it into DIR/STAMP
#   deploy/backup-offsite.sh drill [STAMP]       fetch, restore into scratch targets, compare, clean up, record RTO and RPO
#
# Environment, in addition to deploy/backup.sh's (PG_*, S3_*, MC_IMAGE, BACKUP_DIR):
#   OFFHOST_S3_ENDPOINT         URL of S3-compatible storage at another provider or site
#   OFFHOST_S3_TARGET           bucket[/prefix] that holds sets/ and ledger/
#   OFFHOST_S3_ACCESS_KEY, OFFHOST_S3_SECRET_KEY  credentials for that bucket
#   OFFHOST_DOCKER_NETWORK      Docker network of the mc container (default bridge)
#   BACKUP_GPG_RECIPIENT_FILE   OpenPGP public key the copies are encrypted to (run)
#   BACKUP_GPG_SECRET_KEY_FILE  the matching secret key (fetch and drill only; keep it off the stack host)
#   BACKUP_GPG_PASSPHRASE       passphrase of the secret key, if it has one
#   BACKUP_RETENTION_DAYS       off-host copies older than this are deleted after a good run (default 29)
#   BACKUP_LOCAL_RETENTION_DAYS local sets and ledger exports older than this are deleted (default 7)
#   BACKUP_METRICS_FILE         Prometheus textfile with backup_last_success_timestamp (optional)
#   BACKUP_LEDGER               1 exports the erasure ledger with every run, 0 skips it (default 1)
set -euo pipefail
umask 077

HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
BACKUP_SH="$HERE/backup.sh"
BACKUP_DIR=${BACKUP_DIR:-./backups}
OFFHOST_DOCKER_NETWORK=${OFFHOST_DOCKER_NETWORK:-bridge}
BACKUP_RETENTION_DAYS=${BACKUP_RETENTION_DAYS:-29}
BACKUP_LOCAL_RETENTION_DAYS=${BACKUP_LOCAL_RETENTION_DAYS:-7}
BACKUP_LEDGER=${BACKUP_LEDGER:-1}
STAMP_RE='^[0-9]{8}T[0-9]{6}Z$'

log() { printf 'backup-offsite.sh: %s\n' "$*" >&2; }
die() { log "error: $*"; exit 1; }
usage() { sed -n '2,9p' "$0" | sed 's/^# \{0,1\}//' >&2; exit 2; }

# Temporary files and directories removed on exit, plus gpg homes whose agent must be stopped.
CLEANUP=()
GPG_HOMES=()
cleanup() {
  local h
  for h in "${GPG_HOMES[@]}"; do
    gpgconf --homedir "$h" --kill gpg-agent > /dev/null 2>&1 || true
    # The agent stops asynchronously; wait up to 5 s so no decrypting process outlives the run.
    for _ in {1..25}; do pgrep -f "gpg-agent --homedir $h " > /dev/null || break; sleep 0.2; done
  done
  ((${#CLEANUP[@]} == 0)) || rm -rf "${CLEANUP[@]}"
}
trap cleanup EXIT

stamp_epoch() { local s=$1; date -u -d "${s:0:4}-${s:4:2}-${s:6:2}T${s:9:2}:${s:11:2}:${s:13:2}Z" +%s; }
cutoff_stamp() { date -u -d "@$(($(date +%s) - $1 * 86400))" +%Y%m%dT%H%M%SZ; }

abs_backup_dir() {
  mkdir -p "$BACKUP_DIR"
  BACKUP_DIR=$(cd "$BACKUP_DIR" && pwd)
  export BACKUP_DIR
}

require_offhost() {
  local v
  for v in OFFHOST_S3_ENDPOINT OFFHOST_S3_TARGET OFFHOST_S3_ACCESS_KEY OFFHOST_S3_SECRET_KEY; do
    [[ -n ${!v:-} ]] || die "$v is not set"
  done
  [[ $OFFHOST_S3_ENDPOINT =~ ^https?://[^[:space:]\'\"]+$ ]] || die "OFFHOST_S3_ENDPOINT must be an http(s) URL"
  [[ $OFFHOST_S3_TARGET =~ ^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9](/[A-Za-z0-9._-]+)*$ ]] \
    || die "OFFHOST_S3_TARGET must be bucket[/prefix]"
  if [[ -z ${MC_IMAGE:-} ]]; then
    [[ -n ${S3_CONTAINER:-} ]] || die "set MC_IMAGE to an image with mc when S3_CONTAINER is unset"
    MC_IMAGE=$(docker inspect -f '{{.Config.Image}}' "$S3_CONTAINER")
  fi
  export MC_IMAGE
}

# mc in a throwaway container, with HOST_DIR (if not empty) mounted at /work. The credentials reach
# mc's prompt on stdin, never a command line or environment. In SCRIPT, $t is the target and $1.. are ARGS.
off_mc() { # off_mc HOST_DIR SCRIPT [ARGS...]
  local script=$2 mount=()
  [[ -z $1 ]] || mount=(-v "$1:/work")
  shift 2
  printf '%s\n%s\n' "$OFFHOST_S3_ACCESS_KEY" "$OFFHOST_S3_SECRET_KEY" |
    docker run --rm -i --network "$OFFHOST_DOCKER_NETWORK" --read-only --tmpfs /tmp \
      --user "$(id -u):$(id -g)" -e MC_CONFIG_DIR=/tmp/.mc "${mount[@]}" --entrypoint bash "$MC_IMAGE" \
      -c 'set -euo pipefail; mc alias set off "$1" > /dev/null; t=$2; shift 2; '"$script" \
      bash "$OFFHOST_S3_ENDPOINT" "$OFFHOST_S3_TARGET" "$@"
}

# Stamps of the off-host sets, oldest first.
off_list() {
  off_mc "" '
    { mc ls "off/$t/sets/" 2> /dev/null || true; } | while read -r line; do
      n=${line##* }
      case $n in *.tar.gpg) echo "${n%.tar.gpg}" ;; esac
    done' | grep -E "$STAMP_RE" | LC_ALL=C sort || true
}

# Sets GPG_HOME to a new empty keyring directory. Not called in a subshell, so cleanup sees it.
new_gpg_home() {
  GPG_HOME=$(mktemp -d /tmp/backup-gpg-XXXXXX)
  CLEANUP+=("$GPG_HOME"); GPG_HOMES+=("$GPG_HOME")
}
encrypt() { # encrypt GPG_HOME < plain > cipher
  gpg --batch --quiet --no-tty --homedir "$1" --trust-model always --recipient-file "$BACKUP_GPG_RECIPIENT_FILE" \
    --cipher-algo AES256 --compress-algo none --encrypt
}
decrypt() { # decrypt GPG_HOME FILE > plain; fails if the ciphertext was changed
  local -a pass=()
  [[ -z ${BACKUP_GPG_PASSPHRASE:-} ]] || pass=(--pinentry-mode loopback --passphrase-fd 3)
  gpg --batch --quiet --no-tty --homedir "$1" "${pass[@]}" --decrypt "$2" 3< <(printf '%s' "${BACKUP_GPG_PASSPHRASE:-}")
}

write_metric() { # write_metric EPOCH
  [[ -n ${BACKUP_METRICS_FILE:-} ]] || return 0
  local tmp="$BACKUP_METRICS_FILE.$$.tmp"
  mkdir -p "$(dirname "$BACKUP_METRICS_FILE")"
  {
    echo '# HELP backup_last_success_timestamp Unix time of the snapshot in the newest backup set whose encrypted off-host copy was read back intact.'
    echo '# TYPE backup_last_success_timestamp gauge'
    echo "backup_last_success_timestamp $1"
  } > "$tmp"
  chmod 0644 "$tmp"
  mv "$tmp" "$BACKUP_METRICS_FILE"
}

prune_local() { # prune_local KEEP_STAMP
  local cutoff entry name s
  cutoff=$(cutoff_stamp "$BACKUP_LOCAL_RETENTION_DAYS")
  for entry in "$BACKUP_DIR"/*; do
    name=$(basename "$entry")
    s=${name#ledger-}; s=${s%.partial}; s=${s%.tsv}
    [[ $s =~ $STAMP_RE && $s != "$1" && $s < $cutoff ]] || continue
    [[ $name == "$s" || $name == "$s.partial" || $name == "ledger-$s.tsv" ]] || continue
    rm -rf -- "$entry"
    log "pruned local $name"
  done
}

prune_offhost() { # prune_offhost KEEP_STAMP
  off_mc "" '
    for d in sets ledger; do
      { mc ls "off/$t/$d/" 2> /dev/null || true; } | while read -r line; do
        n=${line##* }; s=${n%%.*}
        [[ $s =~ ^[0-9]{8}T[0-9]{6}Z$ && $s != "$2" && $s < "$1" ]] || continue
        mc rm --quiet "off/$t/$d/$n" > /dev/null
        echo "pruned off-host $d/$n"
      done
    done' "$(cutoff_stamp "$BACKUP_RETENTION_DAYS")" "$1" | while read -r line; do log "$line"; done
}

cmd_run() {
  (($# == 0)) || usage
  require_offhost
  [[ -r ${BACKUP_GPG_RECIPIENT_FILE:-} ]] || die "BACKUP_GPG_RECIPIENT_FILE is not a readable file"
  [[ $BACKUP_RETENTION_DAYS =~ ^[1-9][0-9]{0,3}$ ]] || die "BACKUP_RETENTION_DAYS must be a positive number of days"
  [[ $BACKUP_LOCAL_RETENTION_DAYS =~ ^[1-9][0-9]{0,3}$ ]] || die "BACKUP_LOCAL_RETENTION_DAYS must be a positive number of days"
  [[ $BACKUP_LEDGER == [01] ]] || die "BACKUP_LEDGER must be 0 or 1"
  abs_backup_dir
  exec 9> "$BACKUP_DIR/.offsite.lock"
  flock -n 9 || die "another run holds $BACKUP_DIR/.offsite.lock"

  local t0 sdir stamp work
  t0=$(date +%s)
  sdir=$("$BACKUP_SH" backup) || die "backup failed"
  stamp=$(basename "$sdir")
  work=$(mktemp -d "$BACKUP_DIR/.upload-XXXXXX"); CLEANUP+=("$work")
  new_gpg_home
  tar -C "$BACKUP_DIR" -cf - "$stamp" | encrypt "$GPG_HOME" > "$work/$stamp.tar.gpg" || die "cannot encrypt $sdir"
  if ((BACKUP_LEDGER)); then
    "$BACKUP_SH" ledger > "$BACKUP_DIR/ledger-$stamp.tsv" || die "cannot export the erasure ledger"
    encrypt "$GPG_HOME" < "$BACKUP_DIR/ledger-$stamp.tsv" > "$work/$stamp.ledger.tsv.gpg" || die "cannot encrypt the ledger"
  fi

  # Upload, then read every copy back and compare it byte for byte with what was sent.
  off_mc "$work" '
    up() {
      mc cp --quiet "/work/$1" "off/$t/$2" > /dev/null
      [ "$(sha256sum < "/work/$1" | cut -d" " -f1)" = "$(mc cat "off/$t/$2" | sha256sum | cut -d" " -f1)" ] \
        || { echo "off-host $2 differs from the upload" >&2; exit 1; }
    }
    up "$1.tar.gpg" "sets/$1.tar.gpg"
    [ ! -e "/work/$1.ledger.tsv.gpg" ] || up "$1.ledger.tsv.gpg" "ledger/$1.tsv.gpg"' "$stamp" \
    || die "off-host copy of $stamp failed"
  log "run $stamp: encrypted copy of $(du -k "$work/$stamp.tar.gpg" | cut -f1) KiB read back intact off-host in $(($(date +%s) - t0)) s"

  # Only a good run records success or deletes anything, so failing runs keep every older copy.
  write_metric "$(stamp_epoch "$stamp")"
  prune_offhost "$stamp" || die "off-host pruning failed"
  prune_local "$stamp"
  printf '%s\n' "$sdir"
}

cmd_list() {
  (($# == 0)) || usage
  require_offhost
  off_list
}

cmd_fetch() {
  local stamp=latest dir
  case $# in
    1) dir=$1 ;;
    2) stamp=$1; dir=$2 ;;
    *) usage ;;
  esac
  require_offhost
  [[ -r ${BACKUP_GPG_SECRET_KEY_FILE:-} ]] || die "BACKUP_GPG_SECRET_KEY_FILE is not a readable file"
  if [[ $stamp == latest ]]; then
    stamp=$(off_list | tail -n 1)
    [[ -n $stamp ]] || die "no off-host sets under $OFFHOST_S3_TARGET"
  fi
  [[ $stamp =~ $STAMP_RE ]] || die "invalid set stamp: $stamp"
  mkdir -p "$dir"
  dir=$(cd "$dir" && pwd)
  [[ ! -e $dir/$stamp ]] || die "$dir/$stamp already exists"

  local work
  work=$(mktemp -d "$dir/.fetch-XXXXXX"); CLEANUP+=("$work")
  off_mc "$work" '
    mc cp --quiet "off/$t/sets/$1.tar.gpg" /work/set.tar.gpg > /dev/null
    if mc stat "off/$t/ledger/$1.tsv.gpg" > /dev/null 2>&1; then
      mc cp --quiet "off/$t/ledger/$1.tsv.gpg" /work/ledger.tsv.gpg > /dev/null
    fi' "$stamp" || die "cannot download $stamp"
  new_gpg_home
  gpg --batch --quiet --no-tty --homedir "$GPG_HOME" --import "$BACKUP_GPG_SECRET_KEY_FILE" 2> /dev/null \
    || die "cannot import BACKUP_GPG_SECRET_KEY_FILE"
  decrypt "$GPG_HOME" "$work/set.tar.gpg" > "$work/set.tar" || die "cannot decrypt $stamp (wrong key or changed copy)"
  rm "$work/set.tar.gpg"
  # Anyone with the public key can write a copy, so accept only plain files and directories in $stamp/.
  tar -tvf "$work/set.tar" > "$work/types" && tar -tf "$work/set.tar" > "$work/names" || die "$stamp is not a tar archive"
  ! grep -qv '^[-d]' "$work/types" || die "$stamp contains entries that are not files or directories"
  ! grep -Evq "^$stamp(/|$)" "$work/names" || die "$stamp contains paths outside $stamp/"
  mkdir "$work/x"
  tar -C "$work/x" --no-same-owner --no-same-permissions -xf "$work/set.tar"
  if [[ -e $work/ledger.tsv.gpg ]]; then
    decrypt "$GPG_HOME" "$work/ledger.tsv.gpg" > "$dir/$stamp.ledger.tsv" || die "cannot decrypt the ledger of $stamp"
  fi
  mv "$work/x/$stamp" "$dir/$stamp"
  "$BACKUP_SH" verify "$dir/$stamp" || die "fetched set $stamp failed verification"
  log "fetch $stamp: decrypted and verified into $dir/$stamp"
  printf '%s\n' "$dir/$stamp"
}

cmd_drill() {
  local stamp=latest
  case $# in
    0) ;;
    1) stamp=$1 ;;
    *) usage ;;
  esac
  abs_backup_dir
  local dir t0 t1 t2 sdir
  dir=$(mktemp -d "$BACKUP_DIR/.drill-XXXXXX"); CLEANUP+=("$dir")
  t0=$(date +%s)
  # Not in a subshell, so the fetch's temporary files and gpg agent are cleaned up on exit too.
  cmd_fetch "$stamp" "$dir" > "$dir/.path"
  sdir=$(cat "$dir/.path")
  t1=$(date +%s)
  "$BACKUP_SH" drill --set "$sdir" > /dev/null
  t2=$(date +%s)
  {
    cat "$sdir/drill.txt"
    echo "source off-host $OFFHOST_S3_TARGET/sets/$(basename "$sdir").tar.gpg"
    echo "fetch_and_decrypt_seconds $((t1 - t0))"
    echo "rto_seconds $((t2 - t0))"
  } > "$dir/drill.txt"
  # The decrypted set is deleted on exit; the record is kept.
  { cat "$dir/drill.txt"; echo; } >> "$BACKUP_DIR/drills.log"
  cat "$dir/drill.txt"
}

(($#)) || usage
command=$1; shift
case $command in
  run) cmd_run "$@" ;;
  list) cmd_list "$@" ;;
  fetch) cmd_fetch "$@" ;;
  drill) cmd_drill "$@" ;;
  *) usage ;;
esac
