# Single-host deployment

Use Docker Compose v2+ on Linux. Run from the repository root with
`function stack() { docker compose -f deploy/docker-compose.yml "$@"; }`.
Inject POSTGRES_PASSWORD (random hex), JWT_SECRET (at least 32 random bytes
encoded as hex) and API_IMAGE from the deployment secret store. Keep them
stable across restarts. Supply LLM_URL and LLM_HMAC_SECRET for grading and
tutoring, PDF_URL, PDF_HMAC_SECRET and PDF_AUTH_KEY for rendering.
Without those services jobs stay queued and live tutor turns fail.
Worksheet generation is pending. Keep these features disabled at the edge
until their workers are available.

Authenticate Docker to GHCR with read-only package access. Run
`stack pull && stack up -d --wait`. PostgreSQL starts first. The API migrates
under an advisory lock before listening. Check `stack ps` and
`curl -fsS http://127.0.0.1:3000/v1/health`. Health measures liveness.
Terminate TLS at a local proxy forwarding /v1 and WebSocket upgrades.
The password budget sees the immediate peer, so a proxy shares its allowance.
Apply per-client limits there too. Monitor 429s, socket disconnects, oldest
queued work, disk and migration errors.

Before upgrading, remove traffic and run `stack stop api`. SIGTERM announces
drain, allows three seconds for turns, then forces stragglers off. Reconnect
using last_event_id. Compose allows four minutes for leased workers.
Run `umask 077` and `stack exec -T db pg_dump -U postgres -Fc postgres > backup.dump`
outside the checkout with an absolute protected output path. Encrypt and
retain off-host. Rehearse restore into an empty isolated database with
`pg_restore -U postgres --exit-on-error -d postgres < backup.dump`.
Migration 004 backfills the queue and tutor turns, so stop all old writers.
For a compatible rollback set API_IMAGE to the previous digest and recreate
the API. Returning to pre-004 requires restoring the matching backup to a
fresh volume and switching stacks. Reconcile writes since backup first.
Never delete the live volume during rollback.

## Release and verification

Run `npm ci` with Node 22. From a green main commit matching package.json
and CHANGELOG.md, push a version tag such as v1.0.0. The CI release job
checks ancestry and version, smoke-tests the candidate, pushes to GHCR,
pulls and checks image identity, then smoke-tests the digest before
publishing GitHub release assets. If a job fails after push, withhold
rollout until the release and its image.env exist.

Download the digest with
`gh release download v1.0.0 -p image.env -D /tmp/study-release`
into a fresh private directory and export API_IMAGE using the value in
that file. Verify it names ghcr.io/binaryisok/website_backend at a sha256
digest. Run `docker pull "$API_IMAGE"` then
`bash deploy/test-image.sh "$API_IMAGE"` on a test host. It creates a
random Compose project on loopback port 39101, verifies authentication,
PostgreSQL writes, job replay and socket readiness, sends SIGTERM and
removes only its own database. Use the same digest for deployment.
After cutover check health and confirm login and tutor readiness using a
designated test account. Check configured upstream services separately.

If a legacy image.env references candidate@sha256, push a repair-vX.Y.Z
tag from green main for the affected vX.Y.Z. CI pulls from GHCR on a fresh
runner, tests the registry digest and replaces the asset only if the hash
is unchanged. This leaves the image and original version tag intact.
