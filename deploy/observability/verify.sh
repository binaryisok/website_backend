#!/usr/bin/env bash
# Checks prometheus.yml, rules/ and every dashboard in dashboards/ against a running platform stack.
#
#   KEEP_STACK=1 deploy/platform/run.sh     # boot the stack, run the e2e traffic, leave it up
#   deploy/observability/verify.sh          # exit 0 when every scrape target is up and every query checks out
#
# Starts Prometheus with prometheus.yml on the stack's Compose network, waits for three scrapes,
# runs check.mjs on each dashboard (see its header for what it checks), requires every alert rule
# to have evaluated without error, and removes the container again.
#
#   STACK_NETWORK     Compose network to join (default: ${COMPOSE_PROJECT_NAME:-jee-integration}_default)
#   PROMETHEUS_IMAGE  default prom/prometheus:v3.17.0
#   PROMETHEUS_BIN    a local prometheus binary, mounted into PROMETHEUS_IMAGE as its entrypoint
#                     (for hosts that cannot pull the image; any image that is already present works)
#   REQUIRE_SAMPLES=1 also fail on queries whose metrics have no samples yet
#   KEEP_PROMETHEUS=1 leave the container running; it prints the URL
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
NETWORK="${STACK_NETWORK:-${COMPOSE_PROJECT_NAME:-jee-integration}_default}"
IMAGE="${PROMETHEUS_IMAGE:-prom/prometheus:v3.17.0}"
NAME="observability-verify-$$"

docker network inspect "$NETWORK" >/dev/null 2>&1 \
  || { echo "verify.sh: network $NETWORK not found; start the stack with KEEP_STACK=1 deploy/platform/run.sh" >&2; exit 2; }

run=(docker run -d --rm --name "$NAME" --network "$NETWORK" -p 127.0.0.1::9090 --user 65534:65534
  --read-only --tmpfs /prometheus:mode=1777 -v "$HERE/prometheus.yml:/etc/prometheus/prometheus.yml:ro" -v "$HERE/rules:/etc/prometheus/rules:ro")
[[ -n ${PROMETHEUS_BIN:-} ]] && run+=(-v "$PROMETHEUS_BIN:/usr/local/bin/prometheus-verify:ro" --entrypoint /usr/local/bin/prometheus-verify)
"${run[@]}" "$IMAGE" --config.file=/etc/prometheus/prometheus.yml --storage.tsdb.path=/prometheus \
  --web.listen-address=0.0.0.0:9090 >/dev/null
if [[ ${KEEP_PROMETHEUS:-0} != 1 ]]; then trap 'docker rm -f "$NAME" >/dev/null 2>&1' EXIT; fi
URL="http://127.0.0.1:$(docker port "$NAME" 9090/tcp | head -1 | cut -d: -f2)"

for _ in $(seq 60); do curl -fsS "$URL/-/ready" >/dev/null 2>&1 && break; sleep 1; done
curl -fsS "$URL/-/ready" >/dev/null || { docker logs "$NAME" >&2; exit 1; }
interval=$(sed -n 's/^ *scrape_interval: *\([0-9]*\)s *$/\1/p' "$HERE/prometheus.yml" | head -1)
echo "verify.sh: Prometheus at $URL on $NETWORK; waiting $((3 * interval + 5))s for three scrapes"
sleep $((3 * interval + 5))

flags=(); [[ ${REQUIRE_SAMPLES:-0} == 1 ]] && flags+=(--require-samples)
status=0
for dashboard in "$HERE"/dashboards/*.json; do
  echo "verify.sh: $(basename "$dashboard")"
  node "$HERE/check.mjs" "${flags[@]}" "$URL" "$dashboard" || status=1
done
# Every rule file loaded and every rule evaluated cleanly (health "ok", no lastError).
curl -fsS "$URL/api/v1/rules" | node -e '
  const { data } = JSON.parse(require("fs").readFileSync(0, "utf8"));
  const rules = data.groups.flatMap((g) => g.rules);
  const bad = rules.filter((r) => r.health !== "ok");
  for (const r of rules) console.log(`${r.health === "ok" ? "OK     " : "FAIL   "} rule ${r.name}${r.lastError ? `: ${r.lastError}` : ""}`);
  console.log(`verify.sh: ${rules.length - bad.length} of ${rules.length} rules ok, ${rules.filter((r) => r.state === "firing").length} firing`);
  process.exit(rules.length && !bad.length ? 0 : 1);
' || status=1
exit $status
