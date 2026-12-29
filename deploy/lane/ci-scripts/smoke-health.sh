#!/usr/bin/env bash
# Hit every repo's health endpoint and fail if any is not HTTP 200.
#
#   bash scripts/smoke-health.sh                # local defaults below
#   BACKEND_URL=https://staging-api.jeeprep.example bash scripts/smoke-health.sh
#
# Per service, override the base URL (<NAME>_URL) or the path (<NAME>_HEALTH_PATH).
# Set <NAME>_URL=skip to leave a service out. Defaults:
#   website_backend    BACKEND_URL   http://localhost:8080  /v1/healthz   (contracts/openapi.yaml)
#   llm_orchestration  LLM_URL       http://localhost:8000  /healthz
#   pdf_katex          PDF_URL       http://localhost:3001  /healthz
#   website_frontend   FRONTEND_URL  http://localhost:3000  /api/healthz
# 5thbrain-android has no server; android-ci covers it.
#
# SMOKE_RETRIES (default 5) attempts per service, SMOKE_TIMEOUT (default 5) seconds each,
# with a linear backoff, so the script can run straight after `docker compose up`.
set -euo pipefail

RETRIES="${SMOKE_RETRIES:-5}"
TIMEOUT="${SMOKE_TIMEOUT:-5}"

services=(
  "website_backend|${BACKEND_URL:-http://localhost:8080}|${BACKEND_HEALTH_PATH:-/v1/healthz}"
  "llm_orchestration|${LLM_URL:-http://localhost:8000}|${LLM_HEALTH_PATH:-/healthz}"
  "pdf_katex|${PDF_URL:-http://localhost:3001}|${PDF_HEALTH_PATH:-/healthz}"
  "website_frontend|${FRONTEND_URL:-http://localhost:3000}|${FRONTEND_HEALTH_PATH:-/api/healthz}"
)

failed=()
body_file="$(mktemp)"
trap 'rm -f "$body_file"' EXIT

check() {
  local name="$1" url="$2" code="000" attempt
  for ((attempt = 1; attempt <= RETRIES; attempt++)); do
    code="$(curl -sS -o "$body_file" -w '%{http_code}' --max-time "$TIMEOUT" \
      -H "X-Request-Id: $(cat /proc/sys/kernel/random/uuid 2>/dev/null || echo smoke)" \
      "$url" 2>/dev/null)" || code="000"
    if [[ "$code" == "200" ]]; then
      printf 'PASS  %-18s %s  %s\n' "$name" "$url" "$(head -c 120 "$body_file" | tr -d '\n')"
      return 0
    fi
    ((attempt < RETRIES)) && sleep "$attempt"
  done
  printf 'FAIL  %-18s %s  HTTP %s after %s attempts\n' "$name" "$url" "$code" "$RETRIES"
  return 1
}

for entry in "${services[@]}"; do
  IFS='|' read -r name base path <<<"$entry"
  if [[ "$base" == "skip" ]]; then
    printf 'SKIP  %-18s\n' "$name"
    continue
  fi
  check "$name" "${base%/}${path}" || failed+=("$name")
done
printf 'N/A   %-18s client app, no health endpoint\n' "5thbrain-android"

if ((${#failed[@]})); then
  echo "smoke: ${#failed[@]} unhealthy: ${failed[*]}" >&2
  exit 1
fi
echo "smoke: all healthy"
