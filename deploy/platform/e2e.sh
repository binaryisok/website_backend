#!/usr/bin/env bash
# End-to-end check of the integration stack in ./stack.
#
#   ./e2e.sh            boot (or reuse) the stack and run every step; exit 1 at the first failure
#   E2E_KEEP_GOING=1    record failures and continue where possible (exit 1 at the end if any failed)
#   E2E_NO_BUILD=1      skip `--build` on boot
#   E2E_SKIP_FRONTEND=1 boot without website_frontend (its checks are reported as failed, not passed)
#   E2E_ATTESTATION     JSON merged into the register body (default: 18+ attestation, surface "web")
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
STACK="$ROOT/stack"
ATTESTATION="${E2E_ATTESTATION:-{\"age_attested\":true,\"client_surface\":\"web\"}}"
KEEP_GOING="${E2E_KEEP_GOING:-0}"
FAILED=()
trap 'rm -f /tmp/e2e.$$.*' EXIT

# E2E_COMPOSE_FILES: space-separated compose files relative to stack/ (run.sh adds the ephemeral overlay).
read -ra _files <<<"${E2E_COMPOSE_FILES:-docker-compose.yml}"
_fargs=(); for f in "${_files[@]}"; do _fargs+=(-f "$STACK/$f"); done
dc() { docker compose --project-directory "$STACK" "${_fargs[@]}" "$@"; }
log() { printf '\033[1m[e2e]\033[0m %s\n' "$*"; }
pass() { printf '\033[32m[PASS]\033[0m %s\n' "$*"; }
fail() {
  printf '\033[31m[FAIL]\033[0m %s\n' "$*" >&2
  FAILED+=("$1")
  if [[ $KEEP_GOING != 1 ]]; then exit 1; fi
}
die() { printf '\033[31m[FAIL]\033[0m %s\n' "$*" >&2; exit 1; }

for bin in docker curl jq openssl; do command -v "$bin" >/dev/null || die "missing host tool: $bin"; done

# ---------------------------------------------------------------- 1. boot
"$STACK/gen-env.sh" >/dev/null || die "stack/gen-env.sh failed"
set -a; . "$STACK/.env"; set +a
API="http://127.0.0.1:${BACKEND_HOST_PORT}"
WEB="http://127.0.0.1:${FRONTEND_HOST_PORT}"

log "booting stack (project ${COMPOSE_PROJECT_NAME})"
build=(--build); [[ ${E2E_NO_BUILD:-0} == 1 ]] && build=()
services=(); SKIP_FE=${E2E_SKIP_FRONTEND:-0}
[[ $SKIP_FE == 1 ]] && services=(postgres redis minio fake-llm pdf_katex llm_orchestration website_backend)
if ! dc up -d "${build[@]}" --wait --wait-timeout 300 "${services[@]}"; then
  dc ps -a >&2
  for s in $(dc ps -a --format '{{.Service}} {{.Health}} {{.State}}' | awk '$2=="unhealthy"||$3=="exited"{print $1}'); do
    echo "--- last logs: $s" >&2; dc logs --no-color --tail 30 "$s" >&2
  done
  die "stack did not become healthy"
fi

# ---------------------------------------------------------------- 2. healthchecks
for svc in postgres redis minio fake-llm pdf_katex llm_orchestration website_backend website_frontend; do
  if [[ $svc == website_frontend && $SKIP_FE == 1 ]]; then fail "healthcheck website_frontend: SKIPPED (E2E_SKIP_FRONTEND=1)"; continue; fi
  h=$(dc ps --format '{{.Health}}' "$svc" 2>/dev/null)
  [[ $h == healthy ]] && pass "healthcheck $svc" || fail "healthcheck $svc: status '${h:-missing}'"
done
# Probe the health paths from outside too, so a wrong path in compose cannot hide.
[[ $(curl -fsS "$API/v1/health" | jq -r .status) == ok ]] && pass "GET $API/v1/health" || fail "backend GET /v1/health"
if [[ $SKIP_FE != 1 ]]; then
  curl -fsS "$WEB/health" | jq -e '.status=="ok"' >/dev/null && pass "GET $WEB/health" || fail "frontend GET /health"
fi
dc exec -T llm_orchestration .venv/bin/python -c "import urllib.request as u,json; assert json.load(u.urlopen('http://127.0.0.1:8000/v1/health'))=={'status':'ok'}" \
  && pass "llm_orchestration GET /v1/health" || fail "llm_orchestration GET /v1/health"
dc exec -T pdf_katex node -e "fetch('http://127.0.0.1:3001/health').then(r=>r.json()).then(j=>process.exit(j.pool&&j.pool.ready?0:1),()=>process.exit(1))" \
  && pass "pdf_katex GET /health (pool ready)" || fail "pdf_katex GET /health"

# ---------------------------------------------------------------- 3. register with 18+ attestation
RID=$(cat /proc/sys/kernel/random/uuid)
EMAIL="e2e-$(openssl rand -hex 6)@example.org"
PASSWORD="$(openssl rand -hex 16)"
# One W3C trace for the whole run; every call below sends it as its parent.
TRACE_ID=$(openssl rand -hex 16)
TRACEPARENT="00-$TRACE_ID-$(openssl rand -hex 8)-01"
log "request_id for this run: $RID, trace_id: $TRACE_ID"

post() { # path json [extra curl args...] -> prints "<status>\n<body>"
  local path=$1 body=$2; shift 2
  curl -sS -o /tmp/e2e.$$.body -w '%{http_code}' -X POST "$API$path" \
    -H 'content-type: application/json' -H "x-request-id: $RID" -H "traceparent: $TRACEPARENT" "$@" --data "$body"
}
creds=$(jq -nc --arg e "$EMAIL" --arg p "$PASSWORD" '{email:$e,password:$p}')

code=$(post /v1/auth/register "$creds")
if [[ $code == 422 ]]; then pass "register without attestation refused (422)"
else fail "register without attestation: expected 422 (privacy-decisions.md §2 fail closed), got $code $(cat /tmp/e2e.$$.body)"; fi

attested=$(jq -c --argjson a "$ATTESTATION" '. + $a' <<<"$creds")
code=$(post /v1/auth/register "$attested")
if [[ $code == 201 ]]; then pass "register with 18+ attestation ($EMAIL)"
else
  fail "register with 18+ attestation: expected 201, got $code $(cat /tmp/e2e.$$.body)"
  # Keep-going only: the plain registration above may have created the account already.
  [[ $code == 201 ]] || post /v1/auth/register "$creds" >/dev/null
fi

# ---------------------------------------------------------------- 4. sign in
code=$(post /v1/auth/login "$creds")
TOKEN=$(jq -r '.access_token // empty' /tmp/e2e.$$.body 2>/dev/null)
[[ $code == 200 && -n $TOKEN ]] || die "sign in: expected 200 with access_token, got $code $(cat /tmp/e2e.$$.body)"
me=$(curl -fsS "$API/v1/auth/me" -H "authorization: Bearer $TOKEN" | jq -r .email)
[[ $me == "$EMAIL" ]] && pass "sign in + /v1/auth/me" || fail "/v1/auth/me returned '$me'"

# ---------------------------------------------------------------- 5. tutor socket, streamed reply
# Runs inside the backend container (it ships the `ws` client); goes through the public /v1/tutor
# upgrade on the backend's own listener, with our X-Request-ID and traceparent on the handshake.
log "tutor: opening ws /v1/tutor"
tutor_out=$(dc exec -T -e TOKEN="$TOKEN" -e RID="$RID" -e TRACEPARENT="$TRACEPARENT" -e CONV="$(cat /proc/sys/kernel/random/uuid)" website_backend node --input-type=module -e '
import WebSocket from "ws";
const ws = new WebSocket("ws://127.0.0.1:8080/v1/tutor", { headers: { "x-request-id": process.env.RID, traceparent: process.env.TRACEPARENT } });
const deltas = [];
const timer = setTimeout(() => { console.log(JSON.stringify({ ok: false, why: "timeout", deltas })); process.exit(1); }, 45000);
ws.on("open", () => ws.send(JSON.stringify({ type: "auth", access_token: process.env.TOKEN, conversation_id: process.env.CONV })));
ws.on("close", (code) => { console.log(JSON.stringify({ ok: false, why: "closed " + code, deltas })); process.exit(1); });
ws.on("message", (raw) => {
  const f = JSON.parse(raw.toString());
  if (f.type === "ready") return ws.send(JSON.stringify({ type: "text", client_message_id: "e2e-1", text: "What is 2+2?" }));
  if (f.type === "delta") return deltas.push(f.data);
  clearTimeout(timer);
  const ok = f.type === "done" && deltas.length > 0;
  console.log(JSON.stringify({ ok, why: f.type, frame: f, deltas }));
  ws.removeAllListeners("close"); ws.close(); process.exit(ok ? 0 : 1);
});
' 2>&1)
if jq -e .ok <<<"$tutor_out" >/dev/null 2>&1; then
  pass "tutor streamed $(jq '.deltas|length' <<<"$tutor_out") deltas then done: $(jq -r '.deltas|join("")' <<<"$tutor_out")"
else
  fail "tutor socket: $tutor_out"
fi

# ---------------------------------------------------------------- 6. render job -> PDF
html='<p>Energy: $E = mc^2$</p><p>$$\int_0^1 x^2\,dx = \frac{1}{3}$$</p>'
code=$(post /v1/pdfs "$(jq -nc --arg h "$html" '{html:$h}')" -H "authorization: Bearer $TOKEN" -H "idempotency-key: e2e-$RID")
JOB=$(jq -r '.id // empty' /tmp/e2e.$$.body 2>/dev/null)
if [[ $code != 202 || -z $JOB ]]; then
  fail "POST /v1/pdfs: expected 202 with id, got $code $(cat /tmp/e2e.$$.body)"
else
  pass "render job accepted: $JOB"
  status=""
  for _ in $(seq 1 120); do
    curl -sS "$API/v1/pdfs/$JOB" -H "authorization: Bearer $TOKEN" -o /tmp/e2e.$$.job
    status=$(jq -r .status /tmp/e2e.$$.job)
    [[ $status == succeeded || $status == failed ]] && break
    sleep 0.5
  done
  if [[ $status == succeeded ]]; then
    jq -r .result.pdf_base64 /tmp/e2e.$$.job | base64 -d > /tmp/e2e.$$.pdf
    if [[ $(head -c 5 /tmp/e2e.$$.pdf) == "%PDF-" ]]; then pass "PDF received ($(wc -c </tmp/e2e.$$.pdf) bytes)"
    else fail "render job succeeded but result is not a PDF"; fi
  else
    fail "render job $JOB ended with status '${status:-none}'. backend log: $(dc logs --no-color --tail 5 website_backend | tr '\n' ' ')"
  fi
fi

# ---------------------------------------------------------------- 7. request_id in all three services' logs
sleep 1
for svc in website_backend llm_orchestration pdf_katex; do
  hits=$(dc logs --no-color "$svc" 2>/dev/null | grep -c -- "$RID")
  [[ $hits -gt 0 ]] && pass "request_id $RID in $svc logs ($hits lines)" || fail "request_id $RID not found in $svc logs"
done
# Informational: did the ID reach the model provider (propagation past llm_orchestration)?
if dc logs --no-color fake-llm 2>/dev/null | grep -q -- "$RID"; then log "info: request_id also reached the fake model provider"; fi

# ---------------------------------------------------------------- 8. traceparent end to end
# The backend logs the inbound trace ID on its request lines, the tutor upgrade and the PDF job
# attempt (stored with the job). llm_orchestration continues the trace from the backend's
# traceparent and sends its own child to the model provider, which logs the trace ID it got.
# pdf_katex does not log trace IDs; the job line shows what the worker sent it.
backend_log=$(dc logs --no-color website_backend 2>/dev/null)
traced() { grep -o '{.*}' <<<"$backend_log" | jq -cR --arg t "$TRACE_ID" "fromjson? | select(.trace_id? == \$t) | $1" | head -1; }
[[ -n $(traced 'select(.route == "/v1/auth/login")') ]] && pass "trace_id $TRACE_ID on backend request log" \
  || fail "trace_id $TRACE_ID not on the backend's POST /v1/auth/login log line"
[[ -n $(traced 'select(.route == "/v1/tutor" and .status == 101)') ]] && pass "trace_id on backend tutor upgrade log" \
  || fail "trace_id $TRACE_ID not on the backend's /v1/tutor upgrade log line"
if [[ -n ${JOB:-} ]]; then
  [[ -n $(traced "select(.job_id == \"$JOB\" and .route == \"pdf\")") ]] && pass "trace_id on backend PDF job log (sent to pdf_katex)" \
    || fail "trace_id $TRACE_ID not on the backend's log line for PDF job $JOB"
fi
fake_hits=$(dc logs --no-color fake-llm 2>/dev/null | grep -c -- "\"trace_id\": \"$TRACE_ID\"")
[[ $fake_hits -gt 0 ]] && pass "trace_id $TRACE_ID reached the model provider via llm_orchestration ($fake_hits calls)" \
  || fail "trace_id $TRACE_ID did not reach the fake model provider (backend -> llm_orchestration -> provider)"

if ((${#FAILED[@]})); then
  printf '\033[31m[e2e] %d check(s) failed:\033[0m\n' "${#FAILED[@]}" >&2
  printf '  - %s\n' "${FAILED[@]}" >&2
  exit 1
fi
log "all checks passed"
