# M4 measurements, 2026-12-29

On a fresh local Linux Compose stack with Node 22 Alpine and PostgreSQL 18,
run `docker run --rm --network host -i -e BASE=http://127.0.0.1:3000/v1 grafana/k6:1.4.2 run -q - <load/public.js`.
Use a disposable database. Four virtual users each completed ten flows,
creating a fresh user each time. [Results](k6.txt) include all 480 HTTP
requests and 40 authenticated upgrades. Budgets are p95 below 750 ms for
scrypt routes (worst 480.12), 150 ms for every other HTTP route (worst
37.08) and 150 ms from connect to tutor ready (30.19). All checks passed.
This short loopback run excludes external grading, rendering, AI generation
and TLS. It measures submission and lookup, not completion latency.

## Limits

Free/pro accounts can have 1/4 queued or running jobs per kind and 1/4
simultaneous live tutor turns across conversations. PostgreSQL serializes
admission on the account row. New jobs share a rolling 10/40 per minute
budget across kinds. Replays bypass both limits. HTTP 429 uses CONFLICT.
Registration and login share 100 attempts per peer per process per fixed
minute. Tutor limits use BUSY and QUOTA (20/200 new turns per UTC day).
Scripts are write-only evaluation inputs. Owner/peer tests cover job aliases,
queued and terminal results and conversation resume.

## PostgreSQL review

After the run, capture [31 generic plans](plans.txt) with
`python3 docs/explain.py | docker compose -f deploy/docker-compose.yml exec -T db psql -U postgres -XqAt -v ON_ERROR_STOP=1`.
The extractor covers literal application DML and SELECT calls, excluding
transaction control and migration DDL. EXPLAIN does not execute writes.
These are planner choices on a small fixture, not runtime guarantees.

* Migration names, account email, session rotation/revocation, access checks
  and owner lookups use unique keys or primary keys. Inserts also rely on
  foreign key checks and unique constraints.
* Account admission uses the primary key. Jobs use the owner/key constraint,
  jobs_recent for time windows and jobs_active for unfinished work.
  Queue polling now stores kind locally to eliminate per-candidate joins.
  PostgreSQL chose job_queue_available for ordered pickup with a kind filter.
  queue_kind_available supports selective backlogs. Recheck with ANALYZE
  on large mixed queues because filtering can still walk skipped entries.
  Lease updates, completion and deletion use primary keys.
* Conversation locking and increments use the conversation key. Turn
  replay, cleanup and completion use message keys or the partial busy index.
  tutor_active bounds account checks. Daily usage conflicts on account/day.
  Event history uses the conversation/event key in cursor order.
