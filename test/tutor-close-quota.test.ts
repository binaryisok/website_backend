import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import test from "node:test";
import { Pool } from "pg";
import { WebSocket } from "ws";
import { buildApp } from "../src/app.js";
import { migrate } from "../src/db.js";
import {
	maxCloseReason,
	quotaReason,
	readQuota,
	type Quota,
} from "../src/quota.js";

const free: Quota = {
	plan: "free",
	limit: 20,
	remaining: 3,
	reset: "1767225600",
};

test("the close reason appends the quota as parameters within 123 bytes", async () => {
	assert.equal(
		quotaReason("idle_timeout", free),
		"idle_timeout;plan=free;limit=20;remaining=3;reset=1767225600",
	);
	assert.equal(quotaReason("idle_timeout", undefined), "idle_timeout");
	const widest = quotaReason("heartbeat_timeout", {
		plan: "pro",
		limit: Number.MAX_SAFE_INTEGER,
		remaining: Number.MAX_SAFE_INTEGER,
		reset: "99999999999",
	});
	assert.ok(widest.startsWith("heartbeat_timeout;plan=pro;"));
	assert.ok(Buffer.byteLength(widest) <= maxCloseReason);
	// A reason that would not fit keeps only the cause.
	const long = "x".repeat(100);
	assert.equal(quotaReason(long, free), long);
	// A failed read gives no quota, so the reason stays the bare cause.
	assert.equal(
		await readQuota({ query: () => Promise.reject(Error("down")) }, "a"),
		undefined,
	);
});

test("v2 socket close reasons carry the plan quota after auth, not on 4401", {
	timeout: 30000,
}, async (t) => {
	const pool = new Pool({
		connectionString: process.env.DATABASE_URL,
		options: "-c timezone=Asia/Kolkata",
	});
	await migrate(pool);
	const app = buildApp({
		pool,
		secret: randomBytes(32).toString("hex"),
		limits: { free: 3, pro: 7 },
		idleTimeout: 400,
		authTimeout: 300,
	});
	const base = await app.listen({ host: "127.0.0.1", port: 0 });
	t.after(async () => {
		await app.close();
		await pool.end();
	});
	const payload = {
		email: randomUUID() + "@example.org",
		password: randomUUID(),
	};
	await app.inject({
		url: "/v1/auth/register",
		method: "POST",
		payload: { ...payload, age_attested: true, client_surface: "web" },
	});
	const {
		rows: [{ id: account }],
	} = await pool.query("SELECT id FROM accounts WHERE email=$1", [
		payload.email,
	]);
	const login = async (): Promise<string> =>
		(
			await app.inject({ url: "/v1/auth/login", method: "POST", payload })
		).json().access_token;
	const usage = (turns: number, day = "(now() AT TIME ZONE 'UTC')::date") =>
		pool.query(
			`INSERT INTO tutor_usage VALUES($1,${day},$2) ON CONFLICT(account_id,day) DO UPDATE SET turns=$2`,
			[account, turns],
		);
	const reset = async () =>
		(
			await pool.query(
				"SELECT extract(epoch FROM (((now() AT TIME ZONE 'UTC')::date+1)::timestamp AT TIME ZONE 'UTC'))::bigint AS reset",
			)
		).rows[0].reset as string;

	function connect() {
		const ws = new WebSocket(new URL("/v1/tutor/ws", base), "jee-tutor.v2");
		const frames: Record<string, unknown>[] = [];
		ws.on("message", (raw) => frames.push(JSON.parse(raw.toString())));
		const closed = once(ws, "close").then(([code, reason]) => ({
			code: code as number,
			reason: String(reason),
		}));
		const opened = once(ws, "open");
		return {
			ws,
			frames,
			closed,
			opened,
			send: (frame: object) => ws.send(JSON.stringify(frame)),
			async auth(token: string, session_id?: string) {
				await opened;
				this.send({
					type: "auth",
					token,
					protocol_version: 2,
					session_id,
					client: { platform: "web", app_version: "1" },
				});
				for (;;) {
					const frame = frames.find((f) => f.type === "auth_ok");
					if (frame) return frame as { session_id: string };
					assert.equal(ws.readyState, WebSocket.OPEN, JSON.stringify(frames));
					await Promise.race([once(ws, "message"), closed]);
				}
			},
		};
	}

	await t.test(
		"an idle close reports the free plan and turns left today",
		async () => {
			await usage(1, "(now() AT TIME ZONE 'UTC')::date-1");
			await usage(1);
			const quiet = connect();
			await quiet.auth(await login());
			const closed = await quiet.closed;
			assert.deepEqual(closed, {
				code: 1000,
				reason: `idle_timeout;plan=free;limit=3;remaining=2;reset=${await reset()}`,
			});
			assert.ok(Buffer.byteLength(closed.reason) <= maxCloseReason);
		},
	);

	await t.test(
		"a plan change applies and usage over the limit reads 0",
		async () => {
			await pool.query("UPDATE accounts SET plan='pro' WHERE id=$1", [account]);
			const quiet = connect();
			await quiet.auth(await login());
			await usage(9);
			assert.deepEqual(await quiet.closed, {
				code: 1000,
				reason: `idle_timeout;plan=pro;limit=7;remaining=0;reset=${await reset()}`,
			});
			await pool.query("UPDATE accounts SET plan='free' WHERE id=$1", [
				account,
			]);
			await usage(0);
		},
	);

	await t.test("a replaced socket closes 4409 with the quota", async () => {
		const token = await login();
		const first = connect();
		const { session_id } = await first.auth(token);
		const second = connect();
		await second.auth(token, session_id);
		assert.deepEqual(await first.closed, {
			code: 4409,
			reason: `replaced;plan=free;limit=3;remaining=3;reset=${await reset()}`,
		});
		second.ws.close();
		await second.closed;
	});

	await t.test(
		"4401 closes and closes before auth carry no quota",
		async () => {
			const token = await login();
			const revoked = connect();
			await revoked.auth(token);
			await app.inject({
				url: "/v1/auth/logout",
				method: "POST",
				headers: { authorization: "Bearer " + token },
			});
			// The revocation check runs on the 20 s heartbeat; a command finds it now.
			revoked.send({
				type: "voice_mode",
				client_message_id: randomUUID(),
				enabled: false,
			});
			assert.deepEqual(await revoked.closed, {
				code: 4401,
				reason: "auth_required",
			});
			const late = connect();
			assert.deepEqual(await late.closed, {
				code: 4401,
				reason: "auth_timeout",
			});
			const malformed = connect();
			await malformed.opened;
			malformed.ws.send("{");
			assert.deepEqual(await malformed.closed, {
				code: 4400,
				reason: "malformed_frame",
			});
		},
	);
});
