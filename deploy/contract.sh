#!/usr/bin/env bash
set -euo pipefail
# Compare the committed bytes as well as the release's wire compatibility.
npm run openapi -- --check
repo=${GITHUB_REPOSITORY:-binaryisok/website_backend}
# An API error must fail the gate. Bootstrap only when no stable release exists.
tag=$(gh api "repos/$repo/releases?per_page=100" --paginate --slurp | jq -r 'add | map(select(.draft == false and .prerelease == false)) | max_by(.published_at) | .tag_name // ""')
base=0721806c4e93c6a3942e65232567dca6c52fb9b1
if [[ -n "$tag" ]]; then base="refs/tags/$tag"; fi
echo "Checking against $base"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
git show "$base:openapi.json" > "$tmp/baseline.json"
cp openapi.json "$tmp/current.json"
cp deploy/register-migration.txt "$tmp/"
docker run --rm -v "$tmp:/spec:ro" tufin/oasdiff:v1.46.0 breaking /spec/baseline.json /spec/current.json --err-ignore /spec/register-migration.txt --fail-on ERR
contract=$(git describe --tags --abbrev=0 --match 'contracts-v*' 2>/dev/null || true)
if [[ -n "$contract" ]]; then
  git show "$contract:contracts/openapi.contract.yaml" > "$tmp/base.yaml"
  cp contracts/openapi.contract.yaml "$tmp/head.yaml"
  docker run --rm -v "$tmp:/spec:ro" tufin/oasdiff:v1.46.0 breaking /spec/base.yaml /spec/head.yaml --fail-on ERR
fi
