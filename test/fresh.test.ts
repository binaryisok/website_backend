import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { Pool } from "pg";
import { buildApp } from "../src/app.js";
import { migrate, migrationFiles } from "../src/db.js";

test("empty database supports registration and sign-in after migration", async (t) => {
	const url = new URL(process.env.DATABASE_URL!);
	const admin = new Pool({ connectionString: url.href });
	t.after(() => admin.end());
	const name = "fresh_" + randomBytes(8).toString("hex");
	await admin.query(`CREATE DATABASE ${name} TEMPLATE template0`);
	url.pathname = "/" + name;
	const pool = new Pool({ connectionString: url.href });
	const app = buildApp({ pool, secret: randomBytes(32).toString("hex") });
	t.after(async () => {
		await app.close();
		await pool.end();
	});
	await migrate(pool);
	assert.deepEqual(
		(await pool.query("SELECT name FROM migrations ORDER BY name")).rows.map(
			(row) => row.name,
		),
		await migrationFiles(),
	);
	const credentials = {
		email: randomUUID() + "@example.org",
		password: randomUUID(),
	};
	const registration = await app.inject({
		method: "POST",
		url: "/v1/auth/register",
		payload: { ...credentials, age_attested: true, client_surface: "web" },
	});
	assert.equal(registration.statusCode, 201);
	const login = await app.inject({
		method: "POST",
		url: "/v1/auth/login",
		payload: credentials,
	});
	assert.equal(login.statusCode, 200);
	const token = login.json().access_token;
	assert.ok(token);
	assert.equal(
		(
			await app.inject({
				url: "/v1/auth/me",
				headers: { authorization: `Bearer ${token}` },
			})
		).statusCode,
		200,
	);
});
