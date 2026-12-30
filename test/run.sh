#!/usr/bin/env bash
set -eu
export POSTGRES_PASSWORD=$(openssl rand -hex 32)
db=$(docker run --rm -d --tmpfs /var/lib/postgresql -e POSTGRES_PASSWORD -p 127.0.0.1::5432 pgvector/pgvector:1.0.0-pg18-trixie)
trap 'docker rm -f "$db" >/dev/null' EXIT
port=$(docker port "$db" 5432/tcp | cut -d: -f2)
for i in {1..60}; do
  if docker exec "$db" pg_isready -h 127.0.0.1 -U postgres >/dev/null; then break; fi
  sleep 1
done
export DATABASE_URL="postgresql://postgres:$POSTGRES_PASSWORD@127.0.0.1:$port/postgres"
tsx --test --test-concurrency=1 test/*.test.ts
