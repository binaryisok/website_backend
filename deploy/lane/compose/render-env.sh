#!/usr/bin/env bash
# Split a filled copy of .env.example into the files docker-compose.yml references.
#
# Usage: ./render-env.sh [stack.env]
#   Writes ./.env and ./env/<service>.env (mode 0600) next to this script.
#   Fails if a non-optional key is empty, if a key from .env.example is missing,
#   or if stack.env has a key or section that .env.example does not.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SRC="${1:-$HERE/stack.env}"
TEMPLATE="$HERE/.env.example"
[[ -f "$SRC" ]] || { echo "render-env: $SRC not found (cp .env.example stack.env first)" >&2; exit 1; }

# Emit "section<TAB>key<TAB>optional(0|1)" for every key in a file.
keys() {
  awk '
    /^# >>> / { section = $3; opt = 0; after_key = 0; next }
    /^[[:space:]]*$/ { opt = 0; after_key = 0; next }
    /^#/ { if (after_key) { opt = 0; after_key = 0 } if ($0 ~ /\(optional\)/) opt = 1; next }
    /^[A-Za-z_][A-Za-z0-9_]*=/ {
      if (section == "") { printf "render-env: %s:%d: key outside a section\n", FILENAME, NR > "/dev/stderr"; exit 1 }
      k = $0; sub(/=.*/, "", k); printf "%s\t%s\t%d\n", section, k, opt; after_key = 1; next
    }
    { printf "render-env: %s:%d: unparseable line\n", FILENAME, NR > "/dev/stderr"; exit 1 }
  ' "$1"
}

expected="$(keys "$TEMPLATE" | cut -f1,2 | sort)"
actual="$(keys "$SRC" | cut -f1,2 | sort)"
if [[ "$expected" != "$actual" ]]; then
  echo "render-env: $SRC does not match .env.example (< missing, > unknown):" >&2
  diff <(echo "$expected") <(echo "$actual") | grep '^[<>]' >&2 || true
  exit 1
fi

umask 077
mkdir -p "$HERE/env"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

# Write each section, checking values. Values are copied verbatim, never echoed.
awk -v out="$tmp" -v tpl_opts="$(keys "$TEMPLATE" | awk -F'\t' '$3==1 {printf "%s|%s ", $1, $2}')" '
  BEGIN { n = split(tpl_opts, a, " "); for (i = 1; i <= n; i++) optional[a[i]] = 1; bad = 0 }
  /^# >>> / { sec = $3; name = sec; gsub("/", "__", name); f = out "/" name; printf "" > f; next }
  /^[A-Za-z_][A-Za-z0-9_]*=/ {
    k = $0; sub(/=.*/, "", k); v = $0; sub(/^[^=]*=/, "", v)
    if (v ~ /@[[:alnum:]_]+@/) { print "render-env: unresolved placeholder in " k > "/dev/stderr"; bad = 1 }
    if (v == "" && !((sec "|" k) in optional)) { printf "render-env: %s: %s is empty\n", sec, k > "/dev/stderr"; bad = 1 }
    if (v != "") print $0 >> f
  }
  END { exit bad }
' "$SRC"

shopt -s dotglob
for f in "$tmp"/*; do
  rel="$(basename "$f" | sed 's#__#/#g')"
  install -m 600 "$f" "$HERE/$rel"
  echo "render-env: wrote $rel"
done
