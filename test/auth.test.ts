import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { decodeJwt, SignJWT } from "jose";
import { Pool } from "pg";
import { buildApp } from "../src/app.js";
import { migrate } from "../src/db.js";

const randomValue = () => randomBytes(32).toString("hex");

test("JWT accounts and sessions in PostgreSQL", async (t) => {
	const connectionString = process.env.DATABASE_URL;
	assert.ok(connectionString);
	const pool = new Pool({ connectionString });
	const secret = randomValue();
	const app = buildApp({ pool, secret });
	t.after(async () => {
		await app.close();
		await pool.end();
	});
	await migrate(pool);
	await migrate(pool);

	const account = {
		email: `${randomUUID()}@example.com`,
		password: randomValue(),
	};
	const post = (path: string, payload: Record<string, string>) =>
		app.inject({ method: "POST", url: `/v1/auth/${path}`, payload });
	const me = (token: string) =>
		app.inject({
			method: "GET",
			url: "/v1/auth/me",
			headers: { authorization: `Bearer ${token}` },
		});
	const refresh = (token: string) => post("refresh", { refresh_token: token });

	await t.test(
		"reject invalid credentials and attempted role or plan assignment",
		async () => {
			for (const bad of [
				{ ...account, password: randomUUID().slice(0, 5) },
				{ ...account, email: "invalid" },
				{ ...account, role: "admin" },
				{ ...account, plan: "pro" },
			]) {
				assert.equal((await post("register", bad)).statusCode, 400);
			}
		},
	);

	const registration = await post("register", account);
	assert.equal(registration.statusCode, 201);
	const { access_token, refresh_token } = registration.json<{
		access_token: string;
		refresh_token: string;
	}>();

	await t.test(
		"enforce unique normalized emails and verify passwords",
		async () => {
			assert.equal(
				(
					await post("register", {
						...account,
						email: account.email.toUpperCase(),
					})
				).statusCode,
				409,
			);
			assert.equal(
				(await post("login", { ...account, password: randomValue() }))
					.statusCode,
				401,
			);
			const login = await post("login", account);
			assert.equal(login.statusCode, 200);
			assert.equal((await me(login.json().access_token)).statusCode, 200);
		},
	);

	await t.test(
		"read entitlements from the account on every request",
		async () => {
			const profile = await me(access_token);
			assert.equal(profile.statusCode, 200);
			const id = profile.json().id;
			assert.deepEqual(profile.json(), {
				id,
				email: account.email,
				role: "student",
				plan: "free",
			});
			await pool.query(
				"UPDATE accounts SET role='admin',plan='pro' WHERE id=$1",
				[id],
			);
			assert.deepEqual((await me(access_token)).json(), {
				id,
				email: account.email,
				role: "admin",
				plan: "pro",
			});
		},
	);

	await t.test(
		"reject wrong signatures, expiry and token confusion",
		async () => {
			const claims = decodeJwt(access_token);
			const sign = (key: string, exp: number) =>
				new SignJWT({ ...claims, exp })
					.setProtectedHeader({ alg: "HS256" })
					.sign(Buffer.from(key));
			assert.equal(
				(
					await me(
						await sign(randomValue(), Math.floor(Date.now() / 1000) + 60),
					)
				).statusCode,
				401,
			);
			assert.equal((await me(await sign(secret, 1))).statusCode, 401);
			assert.equal((await me(refresh_token)).statusCode, 401);
			assert.equal((await refresh(access_token)).statusCode, 401);
		},
	);

	await t.test(
		"refresh once under contention and invalidate both tokens on logout",
		async () => {
			const responses = await Promise.all([
				refresh(refresh_token),
				refresh(refresh_token),
			]);
			assert.deepEqual(responses.map((r) => r.statusCode).sort(), [200, 401]);
			const winner = responses.find((r) => r.statusCode === 200);
			assert.ok(winner);
			const pair = winner.json();
			assert.equal((await refresh(refresh_token)).statusCode, 401);
			assert.equal((await me(pair.access_token)).statusCode, 200);
			const logout = await app.inject({
				method: "POST",
				url: "/v1/auth/logout",
				headers: { authorization: `Bearer ${pair.access_token}` },
			});
			assert.equal(logout.statusCode, 204);
			assert.equal((await me(pair.access_token)).statusCode, 401);
			assert.equal((await refresh(pair.refresh_token)).statusCode, 401);
		},
	);
});
