"""Log the correlation ID returned by the orchestration tracing middleware."""
import json
import hmac
import os
from uuid import UUID
import time
from app.main import app as service


secret = os.environ["LLM_HMAC_SECRET"].encode()
if not secret:
    raise RuntimeError("LLM_HMAC_SECRET required")
used = {}


def valid(scope, body):
    fields = (b"x-timestamp", b"x-nonce", b"x-signature", b"x-user-id")
    names = [name for name, _ in scope["headers"]]
    if b"authorization" in names or any(names.count(k) != 1 for k in fields):
        return False
    headers = dict(scope["headers"])
    owner = headers[b"x-user-id"]
    timestamp = headers.get(b"x-timestamp", b"")
    nonce = headers.get(b"x-nonce", b"")
    now = time.time()
    if not timestamp.isdigit() or len(timestamp) > 12 or abs(now-int(timestamp)) > 60:
        return False
    try:
        if any(str(UUID(v.decode("ascii"))).encode() != v for v in (nonce, owner)):
            return False
    except ValueError:
        return False
    data = b"\n".join([scope.get("method","GET").encode(), scope["path"].encode(), timestamp, nonce, owner, body])
    expected = hmac.new(secret, data, "sha256").hexdigest().encode()
    if not hmac.compare_digest(expected, headers.get(b"x-signature", b"")):
        return False
    for key in [key for key, expiry in used.items() if expiry < now]:
        del used[key]
    if nonce in used or len(used) >= 10000:
        return False
    used[nonce] = now + 121
    return True


async def app(scope, receive, send):
    if scope["type"] in ("http", "websocket") and scope["path"] != "/v1/health":
        body = bytearray()
        if scope["type"] == "http":
            incoming = receive
            while True:
                message = await incoming()
                if message["type"] == "http.disconnect":
                    return
                body.extend(message["body"])
                if len(body) > 131072 or not message.get("more_body"):
                    break

            async def replay():
                nonlocal body
                if body is None:
                    return await incoming()
                chunk, body = bytes(body), None
                return {"type": "http.request", "body": chunk}
            receive = replay

        if len(body) > 131072 or scope["query_string"] or not valid(scope, body):
            if scope["type"] == "websocket":
                await send({"type":"websocket.close","code":4401})
            else:
                await send({"type":"http.response.start","status":401,"headers":[]})
                await send({"type":"http.response.body","body":b""})
            return

    async def logged(message):
        await send(message)
        if message["type"] == "websocket.accept" and scope["path"] == "/internal/v2/tutor":
            rid = dict(message["headers"])[b"x-request-id"].decode()
            print(json.dumps({"request_id": rid, "event": "tutor.accepted"}), flush=True)

    await service(scope, receive, logged)
