#!/usr/bin/env bash
# Generate the TypeScript client from openapi.yaml and prove it compiles (tsc --strict).
#
# Usage: ./gen-ts.sh [spec]            spec defaults to ./openapi.yaml
# Env:   OUT_DIR       output dir           (default ./generated/ts)
#        CACHE_DIR     tool cache           (default ./.cache)
#        SKIP_COMPILE  set to 1 to only generate
# Needs: java 11+, node 18+, curl, sha256sum (or shasum).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SPEC="$(realpath "${1:-$ROOT/openapi.yaml}")"
OUT_DIR="${OUT_DIR:-$ROOT/generated/ts}"
CACHE_DIR="${CACHE_DIR:-$ROOT/.cache}"

# Pinned tool versions. Bump deliberately; CI output depends on them.
GEN_VERSION=7.17.0
GEN_SHA256=25d6bd8273dd2be99979d544b62ea43f0ce1975f1aa582678b5093d1e7fcfce8
TS_VERSION=5.9.3

log() { printf '[gen-ts] %s\n' "$*" >&2; }
die() { log "error: $*"; exit 1; }

for bin in java node npm curl; do
  command -v "$bin" >/dev/null || die "$bin not found on PATH"
done
[[ -f "$SPEC" ]] || die "spec not found: $SPEC"

sha256() { if command -v sha256sum >/dev/null; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi; }

fetch_generator() {
  local jar="$CACHE_DIR/openapi-generator-cli-$GEN_VERSION.jar"
  if [[ ! -f "$jar" ]] || [[ "$(sha256 "$jar")" != "$GEN_SHA256" ]]; then
    mkdir -p "$CACHE_DIR"
    log "downloading openapi-generator-cli $GEN_VERSION"
    curl -fsSL --retry 3 -o "$jar.tmp" \
      "https://repo1.maven.org/maven2/org/openapitools/openapi-generator-cli/$GEN_VERSION/openapi-generator-cli-$GEN_VERSION.jar"
    [[ "$(sha256 "$jar.tmp")" == "$GEN_SHA256" ]] || { rm -f "$jar.tmp"; die "checksum mismatch for generator jar"; }
    mv "$jar.tmp" "$jar"
  fi
  printf '%s' "$jar"
}

JAR="$(fetch_generator)"

log "generating typescript-fetch client into $OUT_DIR"
rm -rf "$OUT_DIR"
java -jar "$JAR" generate \
  --input-spec "$SPEC" \
  --generator-name typescript-fetch \
  --output "$OUT_DIR" \
  --model-name-mappings Error=ApiError \
  --additional-properties=npmName=@jeeprep/api-client,npmVersion=0.0.0-contract,supportsES6=true,stringEnums=true,withInterfaces=true,hideGenerationTimestamp=true \
  >"$CACHE_DIR/gen-ts.log" 2>&1 || { tail -50 "$CACHE_DIR/gen-ts.log" >&2; die "generation failed (full log: $CACHE_DIR/gen-ts.log)"; }

if [[ "${SKIP_COMPILE:-0}" == 1 ]]; then
  log "SKIP_COMPILE=1, not compiling"
  exit 0
fi

TOOLS="$CACHE_DIR/ts-toolchain-$TS_VERSION"
if [[ ! -x "$TOOLS/node_modules/.bin/tsc" ]]; then
  log "installing typescript $TS_VERSION"
  mkdir -p "$TOOLS"
  (cd "$TOOLS" && printf '{"private":true}\n' >package.json \
    && npm_config_cache="$CACHE_DIR/npm" npm install --silent --no-audit --no-fund --save-exact "typescript@$TS_VERSION")
fi

log "compiling with tsc --strict"
# The generated client uses fetch/Blob/FormData, hence the dom lib.
(cd "$OUT_DIR" && "$TOOLS/node_modules/.bin/tsc" -p tsconfig.json --noEmit --strict --lib es2020,dom) \
  || die "generated TypeScript client does not compile"

log "ok: $OUT_DIR"
