# Platform smoke test

One command that proves the whole platform works together: it clones the four service repos at
their current `main`, generates local secrets, builds and boots the eight-service compose stack,
runs the end-to-end checks, and tears everything down.

    ./deploy/platform/run.sh

    KEEP_STACK=1 ./deploy/platform/run.sh    # leave the stack up for debugging
    E2E_NO_BUILD=1 ./deploy/platform/run.sh  # reuse the images from the last build

What it checks: healthchecks for postgres, redis, minio, the fake model provider, pdf_katex,
llm_orchestration, the backend and the frontend; registration refused without the 18+ attestation
(422); registration with the attestation (201); sign-in and `/v1/auth/me`; a tutor websocket
session that streams deltas and completes; a render job accepted and a PDF returned; and one
request id traced through the backend, llm_orchestration and pdf_katex logs.

Ports default to 18080 (backend) and 13000 (frontend) on the host; `deploy/platform/stack/gen-env.sh`
writes all secrets to `deploy/platform/stack/.env`, which is git-ignored.
