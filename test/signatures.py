from uuid import uuid4
import asyncio
import json
import runpy
import sys
import types


async def service(scope, receive, send):
    if scope["type"] == "http":
        assert (await receive())["body"] == b"{}"
    await send({"type": "accepted"})


sys.modules["app.main"] = types.SimpleNamespace(app=service)
app = runpy.run_path("deploy/lane/compose/lane.py")["app"]


async def exercise(frame):
    method = frame["method"]
    ws = method == "GET"
    body = frame["body"].encode()
    rejected = "websocket.close" if ws else "http.response.start"

    async def request(headers):
        messages = []

        async def send(message):
            messages.append(message)

        async def receive():
            return {"type": "http.request", "body": body}

        scope = dict(type="websocket" if ws else "http", path=frame["path"],
                     raw_path=frame["path"].encode(), headers=list(headers.items()), query_string=b"")
        if not ws:
            scope["method"] = method
        await app(scope, receive, send)
        return messages[0]["type"]

    headers = {k.encode(): v.encode() for k, v in frame["headers"].items()}
    assert await request({}) == rejected
    assert await request({**headers, b"x-signature": b"invalid"}) == rejected
    assert await request({**headers, b"authorization": b""}) == rejected
    assert await request({**headers, b"x-user-id": str(uuid4()).encode()}) == rejected
    assert await request(headers) == "accepted"
    assert await request(headers) == rejected


for frame in json.load(sys.stdin):
    asyncio.run(exercise(frame))
