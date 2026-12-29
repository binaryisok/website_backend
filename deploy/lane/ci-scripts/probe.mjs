import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { on } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import WebSocket from "ws";

const origin = process.argv[2];
const request_id = randomUUID();
const headers = { "x-request-id": request_id };
const signal = AbortSignal.timeout(60000);

async function api(path, status, body, extra) {
  const res = await fetch(origin + "/v1/" + path, {
    method: body ? "POST" : "GET",
    headers: { ...headers, ...extra, "content-type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
  assert.equal(res.headers.get("x-request-id"), request_id);
  assert.equal(res.status, status, path + " returned " + res.status);
  return res.json();
}

const credentials = { email: randomUUID() + "@example.org", password: randomUUID() };
await api("auth/register", 201, { ...credentials, age_attested: true, client_surface: "web" });
const { access_token } = await api("auth/login", 200, credentials);
assert.ok(access_token);
const socket = new WebSocket(origin + "/v1/tutor", { headers });
socket.once("upgrade", res => assert.equal(res.headers["x-request-id"], request_id));
const conversation_id = randomUUID();
const client_message_id = randomUUID();
const send = (frame) => socket.send(JSON.stringify(frame));
socket.once("open", () => send({ type: "auth", access_token, conversation_id }));
const chunks = [];
let last = 0, ready = false, done = false;
try {
  for await (const [raw] of on(socket, "message", { close: ["close"], signal })) {
    const frame = JSON.parse(raw.toString());
    if (!ready) {
      assert.deepEqual(frame, { type: "ready", conversation_id });
      ready = true;
      send({ type: "text", client_message_id, text: "What is 2 + 2?" });
      continue;
    }
    assert.equal(frame.client_message_id, client_message_id);
    assert.ok(frame.event_id > last);
    last = frame.event_id;
    if (frame.type === "done") {
      done = true;
      break;
    }
    assert.equal(frame.type, "delta");
    chunks.push(frame.data);
  }
} finally {
  socket.terminate();
}
assert.ok(done);
if (process.argv[3]) {
  assert.ok(chunks.length > 1);
  assert.equal(chunks.join(""), process.argv[3]);
} else {
  assert.deepEqual(chunks, ["Answer ", "4"]);
}

headers.authorization = "Bearer " + access_token;
const job = await api("pdfs", 202, { html: "$2+2=4$" }, { "idempotency-key": randomUUID() });
for (;;) {
  const row = await api("pdfs/" + job.id, 200);
  assert.equal(row.id, job.id);
  if (row.status === "succeeded") {
    const pdf = Buffer.from(row.result.pdf_base64, "base64");
    assert.equal(pdf.toString("ascii", 0, 5), "%PDF-");
    assert.ok(pdf.includes("%%EOF"));
    break;
  }
  assert.ok(["queued", "running"].includes(row.status), "PDF job failed");
  await sleep(250, undefined, { signal });
}
console.log(request_id);
