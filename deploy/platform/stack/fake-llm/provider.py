"""Deterministic OpenAI-compatible SSE stand-in so the stack runs without a real key.

Serves /v1/chat/completions over HTTPS (llm_orchestration's catalog requires https).
Logs the X-Request-ID and the traceparent trace ID it receives so the harness can see
propagation past the gateway.
"""

import asyncio
import json

from fastapi import FastAPI, Request
from fastapi.responses import StreamingResponse

app = FastAPI()


@app.get("/health")
def health() -> dict[str, str]:
    return {"status": "ok"}


@app.post("/v1/chat/completions")
async def complete(request: Request) -> StreamingResponse:
    await request.body()
    rid = request.headers.get("x-request-id", "")
    parent = request.headers.get("traceparent", "").split("-")
    trace_id = parent[1] if len(parent) == 4 and len(parent[1]) == 32 else ""
    print(
        json.dumps(
            {"event": "fake_llm.completion", "request_id": rid, "trace_id": trace_id}
        ),
        flush=True,
    )
    chunks = ["Step 1: ", "2 + 2 ", "= 4."]

    async def stream():
        for chunk in chunks:
            packet = {"choices": [{"delta": {"content": chunk}}]}
            yield f"data: {json.dumps(packet)}\n\n"
            await asyncio.sleep(0.1)
        yield 'data: {"choices":[],"usage":{"prompt_tokens":50,"completion_tokens":6}}\n\n'
        yield "data: [DONE]\n\n"

    return StreamingResponse(stream(), media_type="text/event-stream")
