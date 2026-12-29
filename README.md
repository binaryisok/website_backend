# website_backend

Only public surface: /v1 REST + tutor WebSocket, auth, domain data, jobs. Owns Postgres migrations, the OpenAPI contract and deploy/. Source: TotalEducationn/website_backend (read-only).

Stack: TypeScript / Fastify 5

See AGENTS.md for the rules agents follow here, and docs/plan.md for the milestone plan.

## Local development

Use Node 22, npm, OpenSSL and Docker. Run `npm ci` and `npm run check`
for lint, formatting checks, type checking, tests and build. Tests provision
and remove an isolated PostgreSQL 18 container. Run `npm run format` to
format TypeScript and `npm run openapi` after route changes.

Set DATABASE_URL to a dedicated backend PostgreSQL database and JWT_SECRET
to a randomly generated secret of at least 32 bytes via the environment.
Run `npm start` after building. Migrations run on startup. PORT defaults to
3000. See openapi.json for request bodies and response schemas.
