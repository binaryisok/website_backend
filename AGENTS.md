# website_backend

Only public surface: /v1 REST + tutor WebSocket, auth, domain data, jobs. Owns Postgres migrations, the OpenAPI contract and deploy/. Source: TotalEducationn/website_backend (read-only).

Stack: TypeScript / Fastify 5.

## Rules for every agent working here
- Read `docs/plan.md` first; if it is a stub, write the full plan before spawning any sub-agent.
- One task, one commit on main, green CI. A task is done when its tests exist and pass, not when the code is written.
- Tests: unit on domain code, contract tests against the OpenAPI or protocol, integration against real containers where the service has a database or queue.
- Never talk to another service's database. Cross-service calls are versioned HTTP with a contract.
- No secrets in the repo, in logs or in test fixtures. Read them from the environment.
- Keep modules small: if a file passes ~600 lines it is split before the next task lands.

## Repo-specific rules
- OpenAPI 3.1 is generated from route schemas and committed; breaking changes gated with oasdiff
- one error envelope {code,message,details,request_id}; code is a closed enum
- JWT access+refresh, plan and role from our own table, never a client-writable claim
- tutor WS: auth frame first, typed discriminated union, client_message_id idempotency, resume by last_event_id
- long work is a job row plus queue; every POST that creates a job takes an Idempotency-Key

## Context
The platform is a JEE study product rebuilt from the TotalEducationn org repos, which stay read-only as reference.
Product surface: AI tutor over text and voice, question bank with pgvector search, PYQ papers, answer-script
evaluation with AI grading, lessons and roadmap, mastery tracking, SRS flashcards, generated worksheets.
The shared contracts (OpenAPI, socket protocol, error envelope, job model) live in website_backend and are the
only source of truth for shapes.
