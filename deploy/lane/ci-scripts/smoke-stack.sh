#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
scripts=$PWD
root=$(realpath ../../..)
export WEBSITE_BACKEND_SRC=$root
export LLM_ORCHESTRATION_SRC=${LLM_ORCHESTRATION_SRC:-$root/../llm_orchestration}
export PDF_KATEX_SRC=${PDF_KATEX_SRC:-$root/../pdf_katex}
export WEBSITE_FRONTEND_SRC=${WEBSITE_FRONTEND_SRC:-$root/../website_frontend}
tmp=$(mktemp -d)
project=smoke-$(openssl rand -hex 6)
export IMAGE_REGISTRY=$project
export WEBSITE_BACKEND_TAG=local LLM_ORCHESTRATION_TAG=local PDF_KATEX_TAG=local WEBSITE_FRONTEND_TAG=local
export HOST_BIND_ADDR=127.0.0.1
unset COMPOSE_PROFILES
export FIXTURE_KEY=$(openssl rand -hex 32)
export FRONTEND_HOST_PORT=0 BACKEND_HOST_PORT=0 MINIO_API_HOST_PORT=0 MINIO_CONSOLE_HOST_PORT=0
compose() { docker compose -p "$project" -f docker-compose.yml -f smoke.yml "$@"; }
cleanup() {
  if [[ -f .env ]]; then
    compose down -v --remove-orphans || echo "Cleanup failed for $project" >&2
    if [[ $IMAGE_REGISTRY == "$project" ]]; then
      for service in website_backend pdf_katex website_frontend llm_orchestration; do
        docker image rm "$project/$service:local" >/dev/null 2>&1 || true
      done
    fi
  fi
  rm -rf "$tmp"
}
cp -r ../compose/{docker-compose.yml,.env.example,*.sh,*.py,*.cjs,minio,postgres} smoke.yml provider.cjs "$tmp/"
cd "$tmp"
trap cleanup EXIT
./local.sh
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=provider \
  -addext subjectAltName=DNS:provider -keyout key.pem -out cert.pem 2>/dev/null
# Only the disposable TLS key is readable by the fixture container's non-root UID.
chmod 644 key.pem cert.pem
sed 's|https://api.openai.com/|https://provider:8443/|g' "$LLM_ORCHESTRATION_SRC/models.yaml" > models.yaml
compose config -q
if [[ ${SMOKE_PREBUILT:-0} == 1 ]]; then
  export IMAGE_REGISTRY=jee
else
  compose build website_backend llm_orchestration pdf_katex website_frontend
fi
compose up --no-build -d --wait --wait-timeout 300
compose exec -T website_backend node --input-type=module < "$scripts/signatures.mjs"
rid=$(node "$scripts/probe.mjs" "http://$(compose port website_backend 8080)")
check_log() {
  compose logs --no-color --no-log-prefix "$1" | python3 -c '
import json, sys
rid, event = sys.argv[1:]
found = False
for line in sys.stdin:
    try:
        row = json.loads(line)
    except ValueError:
        continue
    if isinstance(row, dict) and row.get("request_id") == rid and row.get("event") == event:
        found = True
if not found:
    sys.exit("Missing " + event + " for request_id " + rid)
' "$rid" "$2"
  echo "$1 $2 request_id=$rid"
}
check_log website_backend tutor.ready
check_log llm_orchestration tutor.accepted
check_log website_backend pdf.accepted
check_log pdf_katex render.accepted
