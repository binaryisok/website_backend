import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { sign } from "../src/clients/services.js";

async function start(server: Server) {
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const address = server.address();
	assert(address && typeof address === "object");
	return address.port;
}
test("PDF gateway rejects missing, tampered and replayed signatures before forwarding", async (t) => {
	const secret = randomBytes(32).toString("hex");
	const gateway = createRequire(import.meta.url)(
		"../deploy/lane/compose/pdf-gateway.cjs",
	);
	let calls = 0;
	const renderer = createServer((req, res) => {
		calls++;
		req.pipe(res);
	});
	const server = gateway(secret, "127.0.0.1", await start(renderer));
	t.after(() => {
		server.close();
		renderer.close();
	});
	const port = await start(server);
	const path = "/v1/renders";
	const body = JSON.stringify({ html: "π" });
	const headers = sign(secret, "POST", path, body);
	const send = (headers: Record<string, string>, payload = body) =>
		fetch(`http://127.0.0.1:${port}${path}`, {
			headers,
			method: "POST",
			body: payload,
		});
	assert.equal((await send({})).status, 401);
	assert.equal((await send(headers, body + " ")).status, 401);
	assert.equal(await (await send(headers)).text(), body);
	assert.equal((await send(headers)).status, 401);
	assert.equal(calls, 1);
});
test("ASGI entry verifies backend signatures for both HTTP and websocket", () => {
	const secret = randomBytes(32).toString("hex");
	const frames = [
		["POST", "/internal/v1/grading", "{}"],
		["GET", "/internal/v2/tutor", ""],
	].map(([method, path, body]) => ({
		method,
		path,
		body,
		headers: sign(secret, method, path, body, randomUUID()),
	}));
	const check = spawnSync("python3", ["-B", "test/signatures.py"], {
		input: JSON.stringify(frames),
		env: { ...process.env, LLM_HMAC_SECRET: secret },
	});
	assert.equal(check.status, 0, check.stderr.toString());
});
