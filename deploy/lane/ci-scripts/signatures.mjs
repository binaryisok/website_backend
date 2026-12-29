import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import WebSocket from "ws";
import { sign } from "./dist/src/clients/services.js";

const { PDF_URL, PDF_AUTH_KEY, PDF_HMAC_SECRET, LLM_URL, LLM_HMAC_SECRET } =
	process.env;
const path = "/v1/renders/" + randomUUID();
const headers = { authorization: "Bearer " + PDF_AUTH_KEY };
async function get(extra) {
	const res = await fetch(PDF_URL + path, {
		headers: { ...headers, ...extra },
	});
	await res.body.cancel();
	return res.status;
}
const signed = sign(PDF_HMAC_SECRET, "GET", path, "");
assert.equal(await get({}), 401);
assert.equal(await get(sign(PDF_HMAC_SECRET, "GET", path, "tampered")), 401);
assert.equal(await get(signed), 404);
assert.equal(await get(signed), 401);
const grading = "/internal/v1/grading";
const body = "{}";
const response = await fetch(LLM_URL + grading, {
	method: "POST",
	body,
	headers: sign(LLM_HMAC_SECRET, "POST", grading, body + " ", randomUUID()),
});
assert.equal(response.status, 401);
assert.equal(await response.text(), "");
async function upgrade(headers) {
	return new Promise((resolve, reject) => {
		const socket = new WebSocket(LLM_URL + "/internal/v2/tutor", {
			headers,
			handshakeTimeout: 5000,
		});
		socket.on("unexpected-response", (_, res) => {
			res.resume();
			resolve(res.statusCode);
		});
		socket.on("error", reject);
		socket.on("open", () => {
			socket.close();
			resolve(101);
		});
	});
}
assert.equal(await upgrade({}), 403);
assert.equal(await upgrade(sign(LLM_HMAC_SECRET, "GET", "/other", "", randomUUID())), 403);
