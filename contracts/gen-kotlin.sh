#!/usr/bin/env bash
# Generate the Kotlin (JVM/Android) client from openapi.yaml and prove it compiles.
#
# Usage: ./gen-kotlin.sh [spec]        spec defaults to ./openapi.yaml
# Env:   OUT_DIR          output dir     (default ./generated/kotlin)
#        CACHE_DIR        tool cache     (default ./.cache)
#        GRADLE_USER_HOME gradle cache   (default $CACHE_DIR/gradle)
#        SKIP_COMPILE     set to 1 to only generate
# Needs: java 17+, curl, sha256sum (or shasum). Gradle comes from the generated wrapper.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SPEC="$(realpath "${1:-$ROOT/openapi.yaml}")"
OUT_DIR="${OUT_DIR:-$ROOT/generated/kotlin}"
CACHE_DIR="${CACHE_DIR:-$ROOT/.cache}"
export GRADLE_USER_HOME="${GRADLE_USER_HOME:-$CACHE_DIR/gradle}"

# Pinned tool versions. Bump deliberately; CI output depends on them.
GEN_VERSION=7.17.0
GEN_SHA256=25d6bd8273dd2be99979d544b62ea43f0ce1975f1aa582678b5093d1e7fcfce8

log() { printf '[gen-kotlin] %s\n' "$*" >&2; }
die() { log "error: $*"; exit 1; }

for bin in java curl; do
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

# openapi-generator's Kotlin target cannot express the WebSocket frame unions
# (oneOf + discriminator): it emits an interface the variants do not implement.
# Skip the two union files; Kotlin callers read `type` and decode the concrete
# Ws* class (all variants are generated). See protocol.md "Client codegen".
IGNORE_LIST="src/main/kotlin/com/jeeprep/api/models/TutorClientFrame.kt,src/main/kotlin/com/jeeprep/api/models/TutorServerFrame.kt,docs/TutorClientFrame.md,docs/TutorServerFrame.md"

log "generating kotlin (jvm-okhttp4, moshi) client into $OUT_DIR"
rm -rf "$OUT_DIR"
java -jar "$JAR" generate \
  --input-spec "$SPEC" \
  --generator-name kotlin \
  --output "$OUT_DIR" \
  --model-name-mappings Error=ApiError \
  --openapi-generator-ignore-list "$IGNORE_LIST" \
  --additional-properties=library=jvm-okhttp4,serializationLibrary=moshi,packageName=com.jeeprep.api,groupId=com.jeeprep,artifactId=api-client,artifactVersion=0.0.0-contract,hideGenerationTimestamp=true \
  >"$CACHE_DIR/gen-kotlin.log" 2>&1 || { tail -50 "$CACHE_DIR/gen-kotlin.log" >&2; die "generation failed (full log: $CACHE_DIR/gen-kotlin.log)"; }

if [[ "${SKIP_COMPILE:-0}" == 1 ]]; then
  log "SKIP_COMPILE=1, not compiling"
  exit 0
fi

[[ -f "$OUT_DIR/gradlew" ]] || die "generator did not emit a Gradle wrapper"
chmod +x "$OUT_DIR/gradlew"
log "compiling with the generated Gradle wrapper (first run downloads Gradle and Kotlin)"
(cd "$OUT_DIR" && ./gradlew --no-daemon --quiet --console=plain compileKotlin) \
  || die "generated Kotlin client does not compile"

log "ok: $OUT_DIR"
