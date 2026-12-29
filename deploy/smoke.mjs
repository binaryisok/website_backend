import assert from "node:assert/strict";
import { once } from "node:events";
import WebSocket from "ws";

const base = new URL(`http://127.0.0.1:${process.env.PORT || 3000}/v1/`);
const timer = setTimeout(() => process.exit(1), 15000);
let token;
async function request(path, status, body, key) {
	const headers = {};
	if (path.startsWith("jobs/")) headers.accept = "application/vnd.study.worksheet+json";
	if (token) headers.authorization = `Bearer ${token}`;
	if (key) headers["idempotency-key"] = key;
	if (body) headers["content-type"] = "application/json";
	const response = await fetch(new URL(path, base), {
		method: body || path === "auth/logout" ? "POST" : "GET",
		headers,
		body: JSON.stringify(body),
	});
	assert.equal(response.status, status, path);
	if (status !== 204) return response.json();
}
assert.equal((await request("health", 200)).status, "ok");
assert.equal((await request("ready", 200)).status, "ok");
const email = crypto.randomUUID() + "@example.org";
const credentials = { email, password: crypto.randomUUID() };
await request("auth/register", 201, { ...credentials, age_attested: true, client_surface: "web" });
token = (await request("auth/login", 200, credentials)).access_token;
assert.equal((await request("auth/me", 200)).email, email);
const key = crypto.randomUUID();
const submit = () =>
	request(
		"jobs",
		202,
		{ kind: "worksheet", topic: "Optics", question_count: 2 },
		key,
	);
const job = await submit();
assert.equal((await submit()).id, job.id);
let status;
do {
 await new Promise(resolve => setTimeout(resolve, 100));
 status = await request("jobs/" + job.id, 200);
} while (["queued","running"].includes(status.status));
assert.equal(status.id, job.id);
assert.equal(status.status, "succeeded");
assert.equal(status.result.questions.length, 2);
const ws = new WebSocket(new URL("tutor", base));
await once(ws, "open");
const conversation_id = crypto.randomUUID();
const frame = once(ws, "message");
ws.send(JSON.stringify({ type: "auth", access_token: token, conversation_id }));
assert.deepEqual(JSON.parse((await frame)[0]), {
	type: "ready",
	conversation_id,
});
ws.close();
await once(ws, "close");
await request("auth/logout", 204);
await request("auth/me", 401);
clearTimeout(timer);
console.log("HTTP, database, session, job replay and tutor smoke passed");
