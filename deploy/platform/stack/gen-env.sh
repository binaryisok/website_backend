#!/usr/bin/env bash
# Writes stack/.env (random local secrets, mode 0600) if missing, and regenerates
# stack/fake-llm/models.yaml from llm_orchestration's catalog with the endpoint
# pointed at the fake HTTPS provider. Safe to run repeatedly.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SRC_DIR="${SRC_DIR:-$HERE/../src}"

catalog="$SRC_DIR/llm_orchestration/models.yaml"
[[ -f $catalog ]] || { echo "gen-env: $catalog not found (clone the services into $SRC_DIR)" >&2; exit 1; }
sed 's|https://api.openai.com/|https://fake-llm:8443/|g' "$catalog" > "$HERE/fake-llm/models.yaml"

if [[ ! -f $HERE/.env ]]; then
  umask 077
  r() { openssl rand -hex 32; }
  cat > "$HERE/.env" <<EOF
COMPOSE_PROJECT_NAME=jee-integration
SRC_DIR=$(realpath "$SRC_DIR")
BACKEND_HOST_PORT=18080
FRONTEND_HOST_PORT=13000
MINIO_HOST_PORT=19000
POSTGRES_PASSWORD=$(r)
WEBSITE_BACKEND_DB_PASSWORD=$(r)
LLM_ORCHESTRATION_DB_PASSWORD=$(r)
REDIS_PASSWORD=$(r)
MINIO_ROOT_USER=localadmin
MINIO_ROOT_PASSWORD=$(r)
JWT_SECRET=$(r)
LLM_HMAC_SECRET=$(r)
PDF_HMAC_SECRET=$(r)
PDF_AUTH_KEY=$(r)
OPENAI_API_KEY=fake-local-key
EOF
  echo "gen-env: wrote $HERE/.env"
fi
