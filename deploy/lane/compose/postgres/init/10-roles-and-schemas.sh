#!/bin/sh
# Runs once, by the postgres entrypoint, on an empty data directory.
# One login role and one schema per service, so each service's migrations own their own tables.
# Changing passwords later: ALTER ROLE ... PASSWORD, then update the service env file.
set -eu
: "${WEBSITE_BACKEND_DB_PASSWORD:?must be set in env/postgres.env}"
: "${LLM_ORCHESTRATION_DB_PASSWORD:?must be set in env/postgres.env}"

psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" \
  -v db="$POSTGRES_DB" \
  -v backend_pw="$WEBSITE_BACKEND_DB_PASSWORD" \
  -v orch_pw="$LLM_ORCHESTRATION_DB_PASSWORD" <<'SQL'
CREATE EXTENSION IF NOT EXISTS vector;

CREATE ROLE website_backend LOGIN PASSWORD :'backend_pw';
CREATE ROLE llm_orchestration LOGIN PASSWORD :'orch_pw';

REVOKE CONNECT ON DATABASE :"db" FROM PUBLIC;
GRANT CONNECT ON DATABASE :"db" TO website_backend, llm_orchestration;

CREATE SCHEMA app AUTHORIZATION website_backend;
CREATE SCHEMA orchestration AUTHORIZATION llm_orchestration;
ALTER ROLE website_backend SET search_path = app, public;
ALTER ROLE llm_orchestration SET search_path = orchestration, public;
SQL
