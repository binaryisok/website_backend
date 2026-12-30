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
	const post = (path: string, payload: Record<string, unknown>) =>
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
				assert.equal(
					(
						await post("register", {
							...bad,
							age_attested: true,
							client_surface: "web",
						})
					).statusCode,
					400,
				);
			}
		},
	);

	const registration = await post("register", {
		...account,
		age_attested: true,
		client_surface: "android",
	});
	assert.equal(registration.statusCode, 201);
	assert.deepEqual(registration.json(), { accepted: true });
	const { access_token, refresh_token } = (await post("login", account)).json<{
		access_token: string;
		refresh_token: string;
	}>();

	await t.test(
		"unknown email and wrong password have identical correlated 401s",
		async (t) => {
			const log = t.mock.method(console, "info", () => {});
			for (const payload of [
				{ ...account, email: randomUUID() + "@example.org" },
				{ ...account, password: randomValue() },
			]) {
				const id = randomUUID();
				const trace_id = randomUUID().replaceAll("-", "");
				const response = await app.inject({
					method: "POST",
					url: "/v1/auth/login",
					payload,
					headers: {
						"x-request-id": id,
						traceparent: `00-${trace_id}-${trace_id.slice(0, 16)}-01`,
					},
				});
				assert.equal(response.statusCode, 401);
				assert.equal(response.headers["x-request-id"], id);
				assert.deepEqual(response.json(), {
					code: "UNAUTHORIZED",
					message: "Invalid credentials or session",
					details: {},
					request_id: id,
				});
				const { duration_ms, ...entry } = JSON.parse(
					log.mock.calls.at(-1)?.arguments[0],
				);
				assert.ok(Number.isFinite(duration_ms) && duration_ms >= 0);
				assert.deepEqual(entry, {
					account_id: null,
					method: "POST",
					request_id: id,
					trace_id,
					route: "/v1/auth/login",
					status: 401,
					code: "UNAUTHORIZED",
				});
			}
		},
	);
	await t.test(
		"enforce unique normalized emails and verify passwords",
		async () => {
			assert.equal(
				(
					await post("register", {
						age_attested: true,
						client_surface: "web",
						...account,
						password: randomValue(),
						email: account.email.toUpperCase(),
					})
				).body,
				registration.body,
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
			const reused = winner.json();
			assert.equal((await me(reused.access_token)).statusCode, 401);
			assert.equal((await refresh(reused.refresh_token)).statusCode, 401);
			const pair = (await post("login", account)).json();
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

test("normalized account budget spans IPs and both password endpoints", async (t) => {
	const pool = new Pool({ connectionString: process.env.DATABASE_URL });
	const app = buildApp({ pool, secret: randomValue() });
	t.after(async () => {
		await app.close();
		await pool.end();
	});
	await migrate(pool);
	const email = randomUUID() + "@example.org";
	for (let i = 0; i < 12; i++) {
		const response = await app.inject({
			remoteAddress: "192.0.2." + i,
			method: "POST",
			url: "/v1/auth/" + (i % 2 ? "register" : "login"),
			payload: {
				email: i % 2 ? email.toUpperCase() : email,
				...(i % 2 ? { age_attested: true, client_surface: "android" } : {}),
				password: randomValue(),
			},
		});
		assert.equal(response.statusCode, i >= 10 ? 429 : i % 2 ? 201 : 401);
	}
});

test("registration requires explicit adult attestation and records it once", async (t) => {
	const pool = new Pool({ connectionString: process.env.DATABASE_URL });
	const app = buildApp({ pool, secret: randomValue() });
	t.after(async () => {
		await app.close();
		await pool.end();
	});
	await migrate(pool);
	const email = randomUUID() + "@example.org";
	const register = (fields: object) =>
		app.inject({
			method: "POST",
			url: "/v1/auth/register",
			payload: { email, password: randomValue(), ...fields },
		});
	for (const fields of [
		{},
		{ client_surface: "android" },
		{ age_attested: false, client_surface: "web" },
		{ age_attested: true, client_surface: "unknown" },
	]) {
		assert.equal((await register(fields)).statusCode, 422);
	}
	assert.equal(
		(await register({ age_attested: true, client_surface: "android" }))
			.statusCode,
		201,
	);
	const read = async () =>
		(
			await pool.query(
				"SELECT age_attested_at,client_surface FROM accounts WHERE email=$1",
				[email],
			)
		).rows[0];
	const first = await read();
	assert.ok(first.age_attested_at instanceof Date);
	assert.equal(first.client_surface, "android");
	await register({ age_attested: true, client_surface: "web" });
	assert.deepEqual(await read(), first);
	await assert.rejects(
		pool.query("UPDATE accounts SET client_surface='web' WHERE email=$1", [
			email,
		]),
		/immutable/,
	);
});
