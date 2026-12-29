import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { requestId } from "../src/request-id.js";

test("only a single canonical UUID can be forwarded into logs and the queue", () => {
	const id = randomUUID();
	assert.equal(requestId(id), id);
	for (const header of [undefined, [id, id], id + "\n", "arbitrary text", ""]) {
		const generated = requestId(header);
		assert.match(generated, /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
		assert.notEqual(generated, requestId(header));
	}
});
