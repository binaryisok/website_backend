# Tutor socket drains

Symptom: the "Open sockets" panel on the **Tutor socket** dashboard drops sharply, users report
the tutor disconnecting or "reconnecting...", or abnormal closes per minute go red.

The tutor uses WebSocket protocol v2 on `website_backend` (`/v1/tutor/ws`, subprotocol
`jee-tutor.v2`): the auth frame must be frame 1, both sides heartbeat every 20 s, and clients resume
with `last_event_id`. Most of the questions below are answered by which close codes went up.

## 1. Was it us, on purpose? (2 minutes)

- **Deploy or restart in the window?** `docker compose ps website_backend` (container age), the deploy
  log, `docker events --since 30m --filter container=<name>`. Closes with code **1012** that line up with a
  restart are a normal drain. Expect sockets back within ~2 minutes and resume success above 98%.
  If they do not come back, continue below.
- **OOM kill or crash loop?** `docker inspect --format '{{.State.OOMKilled}} {{.RestartCount}}' <container>`
  and `docker compose logs --since 30m website_backend | tail -100`. A restart without a deploy is the
  incident; look at memory growth (open sockets × per-socket buffers, audio frames).

## 2. Read the close codes (Tutor socket dashboard, "Closes by close code" and "by protocol reason")

| Rising | Meaning | Check |
|---|---|---|
| `1012` | server restart / drain | step 1 |
| `1006` (no close frame) | connection cut below the app: proxy, network, process died | step 3 |
| `1001` | client going away (tab closed, app backgrounded) | usually normal; a spike with a frontend or Android release means a client bug |
| `4401` / `ws_code=auth_timeout`, `auth_required` | auth frame missing, late, or token rejected | step 4 |
| `ws_code=heartbeat_timeout` | one side missed heartbeats for too long | step 5 |
| `ws_code=replaced` | same session opened elsewhere | a client reconnect loop; look at one user's logs |
| `ws_code=resume_unavailable` (Resume outcomes: `unavailable`) | resume buffer missing | step 6 |
| `ws_code=frame_too_large`, `malformed_frame`, `unsupported_version` | client and server disagree on the protocol | a client release went out against an older server, or the reverse; compare versions |

## 3. Proxy and network (1006)

- Is a reverse proxy or load balancer in front? Its idle timeout must be well above the 20 s
  heartbeat (60 s or more) and it must pass `Upgrade`/`Connection` headers. A proxy config change or
  a proxy restart shows up as 1006 across all instances at the same time.
- `docker compose logs --since 30m website_backend | grep -iE 'ECONNRESET|EPIPE|socket hang up' | wc -l`
- File descriptors: `docker exec <backend> sh -c 'ls /proc/1/fd | wc -l; cat /proc/1/limits | grep "open files"'`.
  Near the limit, new upgrades fail and existing sockets survive; raise `ulimits.nofile` in compose.
- Host: `dmesg | tail` for OOM or conntrack table full (`nf_conntrack: table full`).

## 4. Auth (4401, auth_timeout)

- Supabase status and JWKS reachability from the container:
  `docker exec <backend> node -e "fetch(process.env.SUPABASE_JWKS_URL).then(r=>console.log(r.status))"`
- Key rotation at Supabase: if the backend caches JWKS and does not refetch on unknown `kid`, every
  new token fails. Restarting the backend refreshes the cache (and drains sockets with 1012).
- Clock skew: `date -u` on the host vs. a reliable clock. Skew beyond the token leeway rejects fresh tokens.
- HTTP side: the HTTP dashboard's "4xx rate per route" will show `401` rising on all routes at once
  if it is auth-wide.
- Someone called `POST /v1/auth/session/revoke` in bulk (support tooling, account deletion job)?
  That closes sockets with 4401 by design.

## 5. Heartbeats (heartbeat_timeout)

The server misses client pings, or the client misses the server's, when either side is too busy.

- **Event loop delay** panel (website_backend p99). Above ~1 s, heartbeats go out late. Usual causes:
  a synchronous JSON parse of a large frame, CPU-bound work on the request path, GC pressure.
  `docker stats --no-stream` for CPU and memory.
- Only one instance affected? Compare "Open sockets per instance".
- Only Android or only web? Filter backend logs by user agent. Android kills sockets in the
  background (Doze); those should be `1001` from the client, not heartbeat timeouts.

## 6. Resume (resume_unavailable)

Resume replays events after `last_event_id` from a buffer kept in Redis.

- Redis healthy? `docker compose ps redis`, then
  `docker compose exec redis sh -c 'REDISCLI_AUTH="$REDIS_PASSWORD" redis-cli info memory | grep -E "used_memory_human|maxmemory_human"'`.
  Redis is `noeviction`: when full, writes fail rather than evict, so the buffer stops growing and
  resumes fail. Free memory or raise `maxmemory`.
- Redis restarted? Buffers are gone; resumes fail once, then clients start fresh sessions. Expected
  after a Redis restart, not otherwise.

## 7. Upstream: the sockets are open but the tutor is silent

Not a drain, but users describe it the same way.

- "p95 time to first token" and "Backend to llm_orchestration p95" up together: the model provider
  or `llm_orchestration` is slow. Check the llm_orchestration 5xx panel and its logs; check the
  provider status page; check the Model spend dashboard for a sudden drop (calls not completing).
- `llm_orchestration` health: `docker compose ps llm_orchestration`; a failing healthcheck means
  the backend's tutor turns fail with `upstream_unavailable`.
- Trace one turn: take a `request_id` from an `error` frame or backend log and search Jaeger for
  tag `app.request_id=<id>` (see `../otel/README.md`).

## After

- If it was a deploy drain that recovered: nothing to do.
- Otherwise write down: start/end time, peak sockets lost, close codes, cause, fix. If the cause was a
  missing signal (no panel showed it), add the metric to `../otel/README.md`'s contract and a panel.
