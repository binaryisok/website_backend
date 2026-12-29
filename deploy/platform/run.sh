#!/usr/bin/env bash
# One command: clone the services if needed, run e2e.sh on a fresh stack with RAM-backed state,
# then tear everything down (containers, network, volumes). Exit code is e2e.sh's.
#
#   ./run.sh                 build images from src/ and run
#   E2E_NO_BUILD=1 ./run.sh  reuse already-built images
#   KEEP_STACK=1 ./run.sh    leave the stack running afterwards for debugging
#   Any other E2E_* variable is passed through to e2e.sh.
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SRC_DIR="${SRC_DIR:-$ROOT/src}"
export SRC_DIR E2E_COMPOSE_FILES="docker-compose.yml docker-compose.ephemeral.yml"

mkdir -p "$SRC_DIR"
for repo in llm_orchestration website_backend website_frontend pdf_katex; do
  [[ -d $SRC_DIR/$repo/.git ]] || git clone -q "https://github.com/binaryisok/$repo.git" "$SRC_DIR/$repo" \
    || { echo "run.sh: cannot clone $repo" >&2; exit 1; }
  echo "run.sh: $repo @ $(git -C "$SRC_DIR/$repo" rev-parse --short HEAD)"
done

"$ROOT/stack/gen-env.sh" || exit 1
dc() { docker compose --project-directory "$ROOT/stack" -f "$ROOT/stack/docker-compose.yml" -f "$ROOT/stack/docker-compose.ephemeral.yml" "$@"; }

teardown() {
  if [[ ${KEEP_STACK:-0} == 1 ]]; then echo "run.sh: KEEP_STACK=1, stack left running"; return; fi
  dc down -v -t 5 --remove-orphans >/dev/null 2>&1 && echo "run.sh: stack torn down"
}
trap teardown EXIT

# Clean slate: drop anything left by an earlier run before booting.
dc down -v -t 5 --remove-orphans >/dev/null 2>&1
"$ROOT/e2e.sh"
