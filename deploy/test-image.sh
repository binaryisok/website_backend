#!/usr/bin/env bash
set -euo pipefail
export API_IMAGE=${1:?supply an image reference}
export PORT=${PORT:-39101}
export POSTGRES_PASSWORD JWT_SECRET
POSTGRES_PASSWORD=$(openssl rand -hex 32)
JWT_SECRET=$(openssl rand -hex 32)
unset LLM_URL LLM_HMAC_SECRET PDF_URL PDF_HMAC_SECRET PDF_AUTH_KEY
project="smoke-$(openssl rand -hex 8)"
function smoke_stack() {
  docker compose -p "$project" -f deploy/docker-compose.yml "$@"
}
trap 'smoke_stack down -v' EXIT
smoke_stack up --wait --wait-timeout 90
smoke_stack run --rm --no-deps migrate
node deploy/smoke.mjs
node deploy/drain.mjs "$(smoke_stack ps -q api)"
echo "SIGTERM drain passed"
