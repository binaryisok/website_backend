"""Log the correlation ID returned by the orchestration tracing middleware."""
import json
from app.main import app as service


async def app(scope, receive, send):
    async def logged(message):
        await send(message)
        if message["type"] == "websocket.accept" and scope["path"] == "/internal/v2/tutor":
            rid = dict(message["headers"])[b"x-request-id"].decode()
            print(json.dumps({"request_id": rid, "event": "tutor.accepted"}), flush=True)

    await service(scope, receive, logged)
