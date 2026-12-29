import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { Pool } from "pg";
import { migrate } from "../src/db.js";

test("SIGTERM refuses new connections while a blocked readiness request drains", {
	timeout: 15000,
}, async (t) => {
	const pool = new Pool({ connectionString: process.env.DATABASE_URL });
	await migrate(pool);
	const db = await pool.connect();
	const child = spawn(process.execPath, ["--import", "tsx", "src/server.ts"], {
		env: { ...process.env, JWT_SECRET: randomUUID(), PORT: "0" },
		stdio: ["ignore", "pipe", "inherit"],
	});
	const exited = once(child, "exit");
	t.after(async () => {
		child.kill("SIGKILL");
		db.release(true);
		await pool.end();
	});
	const lines = createInterface({ input: child.stdout })[
		Symbol.asyncIterator
	]();
	async function event(name: string) {
		while (true) {
			const line = await lines.next();
			if (line.done) throw Error("Server exited early");
			const item = JSON.parse(line.value);
			if (item.event === name) return item;
		}
	}
	const base = `http://127.0.0.1:${(await event("listening")).port}`;
	await db.query("BEGIN");
	await db.query("LOCK TABLE migrations IN ACCESS EXCLUSIVE MODE");
	const response = fetch(base + "/v1/ready", {
		signal: AbortSignal.timeout(5000),
	});
	for (let i = 0; ; i++) {
		const waiting = await db.query(
			"SELECT 1 FROM pg_locks WHERE relation='migrations'::regclass AND NOT granted",
		);
		if (waiting.rowCount) break;
		assert.ok(i < 100, "request never reached PostgreSQL");
		await delay(10);
	}
	child.kill("SIGTERM");
	await event("shutdown.started");
	await assert.rejects(
		fetch(base + "/v1/health"),
		(err: Error) =>
			(err.cause as NodeJS.ErrnoException)?.code === "ECONNREFUSED",
	);
	await db.query("COMMIT");
	assert.deepEqual(await (await response).json(), { status: "ok" });
	assert.deepEqual(await exited, [0, null]);
});
