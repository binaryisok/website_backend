import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { once } from "node:events";
import WebSocket from "ws";
const timer = setTimeout(() => process.exit(1), 10000);
const ws = new WebSocket(
	"ws://127.0.0.1:" + (process.env.PORT || 3000) + "/v1/tutor",
);
await once(ws, "open");
const message = once(ws, "message"),
	closed = once(ws, "close");
execFileSync("docker", ["kill", "--signal=TERM", process.argv[2]]);
assert.equal(JSON.parse((await message)[0]).type, "drain");
assert.equal((await closed)[0], 1012);
clearTimeout(timer);
