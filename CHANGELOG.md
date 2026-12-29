# v1.0.0 — 2026-12-29

First packaged release of the Fastify API and tutor gateway for Linux amd64.

* JWT rotation and revocation, owner-scoped asynchronous jobs, signed
  evaluation and rendering workers, and resumable text and voice tutoring.
* Database-backed account limits, HTTP 429 responses, socket drain on
  SIGTERM, and indexed queue selection. Migration 004 requires a maintenance
  window for existing installations.
* Compose deployment, image digest, generated OpenAPI and recovery guide
  accompany this release. Worksheet jobs support submission and status only.
  Tutor, grading and PDF services require separate configuration.
