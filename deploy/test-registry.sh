#!/usr/bin/env bash
set -euo pipefail
script="$PWD/deploy/verify-registry.sh"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
cd "$tmp"
mkdir deploy
export GITHUB_REPOSITORY=Example/Backend
export HASH="sha256:$(printf '%064d' 1)"
function docker() {
  if [[ "$1" == pull ]]; then
    [[ "$2" == ghcr.io/example/backend* ]]
  elif [[ "$4" == *RepoDigests* ]]; then
    printf '["candidate@%s","%s@%s"]\n' "$HASH" "$REGISTRY" "$HASH"
  else
    echo same-image
  fi
}
export -f docker
echo 'test "$1" = "ghcr.io/example/backend@$HASH"' > deploy/test-image.sh
REGISTRY=ghcr.io/example/backend bash "$script" v1.0.0 candidate
grep -Fx "API_IMAGE=ghcr.io/example/backend@$HASH" image.env
if REGISTRY=another/repo bash "$script" v1.0.0 candidate 2>/dev/null; then exit 1; fi
