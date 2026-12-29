#!/usr/bin/env bash
set -euo pipefail
repository="ghcr.io/${GITHUB_REPOSITORY,,}"
image="$repository:$1"
docker pull "$image"
digest=$(docker image inspect --format '{{json .RepoDigests}}' "$image" |
  jq -er --arg prefix "$repository@" 'map(select(startswith($prefix))) | if length == 1 then .[0] else error("Expected one registry digest") end')
[[ "${digest#*@}" =~ ^sha256:[a-f0-9]{64}$ ]]
docker pull "$digest"
if [[ -n "${2:-}" ]]; then
  test "$(docker image inspect --format '{{.Id}}' "$digest")" = "$(docker image inspect --format '{{.Id}}' "$2")"
fi
bash deploy/test-image.sh "$digest"
printf 'API_IMAGE=%s\n' "$digest" > image.env
