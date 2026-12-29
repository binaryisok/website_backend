import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { Pool } from "pg";
import { buildApp } from "../src/app.js";
import type { EmailMessage } from "../src/clients/email.js";
import { migrate } from "../src/db.js";
import { issueToken, purposes } from "../src/email-tokens.js";
import { emailEvents, mailOne } from "../src/workers/mail.js";
import { notificationEvents } from "../src/workers/notify.js";
import { purgeArtifacts } from "../src/workers/retention.js";

const sha256 = (value: string) => createHash("sha256").update(value).digest();
const migration = readFileSync(
	"migrations/016_account_self_service.sql",
	"utf8",
);
const checkList = (pattern: RegExp) =>
	pattern
		.exec(migration)?.[1]
		.split(",")
		.map((value) => value.replaceAll("'", ""));

test("the migration CHECKs list every token purpose and outbox event", () => {
	assert.deepEqual(checkList(/purpose IN \(([^)]*)\)/), Object.keys(purposes));
	assert.deepEqual(checkList(/event IN \(([^)]*)\)/), [
		...notificationEvents,
		...emailEvents,
	]);
});

test("the self-service operations are published with their errors", () => {
	const spec = JSON.parse(readFileSync("openapi.json", "utf8"));
	const expected = {
		"/v1/auth/password": ["changePassword", "204", true],
		"/v1/auth/email-change": ["requestEmailChange", "202", true],
		"/v1/auth/email-change/confirm": ["confirmEmailChange", "204", false],
	} as const;
	for (const [path, [id, status, signedIn]] of Object.entries(expected)) {
		const operation = spec.paths[path].post;
		assert.equal(operation.operationId, id);
		assert.deepEqual(
			Object.keys(operation.responses).filter((code) => code.startsWith("2")),
			[status],
		);
		assert.deepEqual(
			operation.security,
			signedIn ? [{ bearerAuth: [] }] : undefined,
		);
		const body =
			operation.requestBody.content["application/json"].schema.properties;
		for (const field of ["current_password", "new_password", "password"])
			if (body[field]) assert.equal(body[field].writeOnly, true, field);
		if (signedIn)
			for (const code of ["401", "403", "429"])
				assert.ok(operation.responses[code], `${path} ${code}`);
	}
	assert.ok(spec.paths["/v1/auth/email-change/confirm"].post.responses[409]);
});

test("password and email changes check the current password and verify the new address", async (t) => {
	const connectionString = process.env.DATABASE_URL;
	assert.ok(connectionString);
	const name = `self_${randomBytes(8).toString("hex")}`;
	const pool = new Pool({
		connectionString,
		options: `-c search_path=${name}`,
	});
	const app = buildApp({ pool, secret: randomBytes(32).toString("hex") });
	const logs: string[] = [];
	const original = { info: console.info, error: console.error };
	for (const level of ["info", "error"] as const)
		console[level] = (...args: unknown[]) => {
			logs.push(args.map(String).join(" "));
		};
	t.after(async () => {
		Object.assign(console, original);
		await app.close();
		try {
			await pool.query(`DROP SCHEMA IF EXISTS ${name} CASCADE`);
		} finally {
			await pool.end();
		}
	});
	await pool.query(`CREATE SCHEMA ${name}`);
	await migrate(pool);
	await app.ready();

	const sent: EmailMessage[] = [];
	const config = {
		provider: {
			async send(message: EmailMessage) {
				sent.push(message);
			},
		},
		links: new URL("https://app.example.test/"),
	};
	const deliver = () => mailOne(pool, config);
	const tokens: string[] = [];
	function lastToken() {
		const message = sent.at(-1);
		assert.ok(message);
		const token = /confirm-email#token=([A-Za-z0-9_-]{43})\n/.exec(
			message.text,
		)?.[1];
		assert.ok(token, message.text);
		tokens.push(token);
		return { message, token };
	}
	const post = (url: string, payload?: object, authorization?: string) =>
		app.inject({
			method: "POST",
			url,
			payload,
			headers: authorization ? { authorization } : {},
		});
	const me = async (authorization: string) =>
		app.inject({ url: "/v1/auth/me", headers: { authorization } });
	const exported = async (authorization: string) =>
		(
			await app.inject({
				url: "/v1/account/export",
				headers: { authorization },
			})
		).json().account;
	const envelope = (
		response: { statusCode: number; json(): unknown },
		status: number,
		code: string,
		message: string,
	) => {
		assert.equal(response.statusCode, status);
		assert.deepEqual(
			{ ...(response.json() as object), request_id: undefined },
			{ code, message, details: {}, request_id: undefined },
		);
	};
	async function register() {
		const credentials = {
			email: `${randomUUID()}@example.org`,
			password: randomUUID(),
		};
		const response = await post("/v1/auth/register", {
			...credentials,
			age_attested: true,
			client_surface: "web",
		});
		assert.equal(response.statusCode, 201);
		return credentials;
	}
	async function signIn(credentials: { email: string; password: string }) {
		const login = await post("/v1/auth/login", credentials);
		assert.equal(login.statusCode, 200, login.body);
		const authorization = `Bearer ${login.json().access_token}`;
		return {
			authorization,
			refresh: login.json().refresh_token as string,
			id: (await me(authorization)).json().id as string,
		};
	}
	async function changeRows(account: string) {
		const { rows } = await pool.query(
			"SELECT id FROM notification_outbox WHERE account_id=$1 AND event='email.change'",
			[account],
		);
		return rows.length;
	}
	// Registration queues a verification email; these tests do not need it.
	const clearOutbox = () => pool.query("DELETE FROM notification_outbox");
	const wrong = (response: { statusCode: number; json(): unknown }) =>
		envelope(response, 403, "UNAUTHORIZED", "Current password is incorrect");

	await t.test("change password", async () => {
		const owner = await register();
		const here = await signIn(owner);
		const elsewhere = await signIn(owner);
		const change = (body: object, authorization?: string) =>
			post("/v1/auth/password", body, authorization);
		const next = randomUUID();

		assert.equal(
			(await change({ current_password: owner.password, new_password: next }))
				.statusCode,
			401,
		);
		wrong(
			await change(
				{ current_password: randomUUID(), new_password: next },
				here.authorization,
			),
		);
		assert.equal((await post("/v1/auth/login", owner)).statusCode, 200);
		assert.equal(
			(
				await change(
					{ current_password: owner.password, new_password: "short" },
					here.authorization,
				)
			).statusCode,
			400,
		);
		const reset = await issueToken(
			pool,
			here.id,
			"password_reset",
			owner.email,
		);

		const changed = await change(
			{ current_password: owner.password, new_password: next },
			here.authorization,
		);
		assert.equal(changed.statusCode, 204);
		assert.equal(changed.body, "");
		// This session stays; the other session and its refresh token do not.
		assert.equal((await me(here.authorization)).statusCode, 200);
		assert.equal((await me(elsewhere.authorization)).statusCode, 401);
		assert.equal(
			(await post("/v1/auth/refresh", { refresh_token: elsewhere.refresh }))
				.statusCode,
			401,
		);
		assert.equal(
			(await post("/v1/auth/refresh", { refresh_token: here.refresh }))
				.statusCode,
			200,
		);
		assert.equal((await post("/v1/auth/login", owner)).statusCode, 401);
		assert.equal(
			(await post("/v1/auth/login", { email: owner.email, password: next }))
				.statusCode,
			200,
		);
		// A reset link issued before the change no longer works.
		envelope(
			await post("/v1/auth/password-reset/confirm", {
				token: reset,
				password: randomUUID(),
			}),
			400,
			"BAD_REQUEST",
			"Invalid or expired token",
		);
		// The old password is now the wrong current password.
		wrong(
			await change(
				{ current_password: owner.password, new_password: randomUUID() },
				here.authorization,
			),
		);
	});

	await t.test("wrong current passwords are limited per account", async () => {
		const owner = await register();
		const session = await signIn(owner);
		const attempt = () =>
			post(
				"/v1/auth/password",
				{ current_password: randomUUID(), new_password: randomUUID() },
				session.authorization,
			);
		for (let i = 0; i < 10; i++) wrong(await attempt());
		envelope(await attempt(), 429, "CONFLICT", "Too many password attempts");
		envelope(
			await post(
				"/v1/auth/email-change",
				{ email: `${randomUUID()}@example.org`, password: owner.password },
				session.authorization,
			),
			429,
			"CONFLICT",
			"Too many password attempts",
		);
		// Another account has its own budget.
		const other = await signIn(await register());
		wrong(
			await post(
				"/v1/auth/password",
				{ current_password: randomUUID(), new_password: randomUUID() },
				other.authorization,
			),
		);
	});

	await t.test("change email with verification", async () => {
		const owner = await register();
		const session = await signIn(owner);
		const second = await signIn(owner);
		await clearOutbox();
		const request = (email: string, password = owner.password) =>
			post("/v1/auth/email-change", { email, password }, session.authorization);
		const confirm = (token: string) =>
			post("/v1/auth/email-change/confirm", { token });
		const invalid = (response: { statusCode: number; json(): unknown }) =>
			envelope(response, 400, "BAD_REQUEST", "Invalid or expired token");

		assert.equal(
			(
				await post("/v1/auth/email-change", {
					email: "a@example.org",
					password: owner.password,
				})
			).statusCode,
			401,
		);
		wrong(await request(`${randomUUID()}@example.org`, randomUUID()));
		envelope(
			await request(owner.email.toUpperCase()),
			400,
			"BAD_REQUEST",
			"This is already the account's email",
		);
		assert.equal((await request("not an email")).statusCode, 400);
		assert.equal(await changeRows(session.id), 0);

		// Two requests before the worker runs: one email, to the latest address.
		const first = `${randomUUID()}@example.org`;
		const target = `${randomUUID()}@Example.org`;
		const accepted = await request(first);
		assert.equal(accepted.statusCode, 202);
		assert.deepEqual(accepted.json(), { accepted: true });
		assert.equal((await request(target)).statusCode, 202);
		assert.equal(await changeRows(session.id), 1);
		assert.equal(
			(await exported(session.authorization)).pending_email,
			target.toLowerCase(),
		);
		assert.equal(await deliver(), true);
		assert.equal(await deliver(), false);
		const { message, token } = lastToken();
		assert.equal(message.to, target.toLowerCase());
		assert.equal(message.subject, "Confirm your new email address");
		assert.ok(
			message.text.includes(
				`https://app.example.test/confirm-email#token=${token}\n`,
			),
		);
		const { rows: stored } = await pool.query(
			"SELECT token_hash,email,extract(epoch FROM expires_at-created_at)::int AS ttl FROM email_tokens WHERE account_id=$1 AND purpose='email_change'",
			[session.id],
		);
		assert.deepEqual(stored, [
			{ token_hash: sha256(token), email: target.toLowerCase(), ttl: 86400 },
		]);
		// Nothing changes until the link is confirmed.
		assert.equal((await me(session.authorization)).json().email, owner.email);
		assert.equal((await post("/v1/auth/login", owner)).statusCode, 200);

		const reset = await issueToken(
			pool,
			session.id,
			"password_reset",
			owner.email,
		);
		invalid(await confirm(randomBytes(32).toString("base64url")));
		assert.equal((await confirm(token)).statusCode, 204);
		invalid(await confirm(token));
		assert.equal(
			(await me(session.authorization)).json().email,
			target.toLowerCase(),
		);
		assert.equal((await me(second.authorization)).statusCode, 200);
		const account = await exported(session.authorization);
		assert.equal(account.pending_email, null);
		assert.ok(account.email_verified_at);
		assert.equal((await post("/v1/auth/login", owner)).statusCode, 401);
		assert.equal(
			(
				await post("/v1/auth/login", {
					email: target,
					password: owner.password,
				})
			).statusCode,
			200,
		);
		// Links sent to the old address stop working.
		invalid(
			await post("/v1/auth/password-reset/confirm", {
				token: reset,
				password: randomUUID(),
			}),
		);
	});

	await t.test("replaced, expired and taken addresses", async () => {
		const owner = await register();
		const session = await signIn(owner);
		const taken = await register();
		await clearOutbox();
		const request = (email: string) =>
			post(
				"/v1/auth/email-change",
				{ email, password: owner.password },
				session.authorization,
			);
		const confirm = (token: string) =>
			post("/v1/auth/email-change/confirm", { token });
		const invalid = (response: { statusCode: number; json(): unknown }) =>
			envelope(response, 400, "BAD_REQUEST", "Invalid or expired token");

		// A link for a replaced request fails, and so does an expired link.
		assert.equal(
			(await request(`${randomUUID()}@example.org`)).statusCode,
			202,
		);
		assert.equal(await deliver(), true);
		const replaced = lastToken().token;
		const latest = `${randomUUID()}@example.org`;
		assert.equal((await request(latest)).statusCode, 202);
		assert.equal(await deliver(), true);
		const current = lastToken();
		assert.equal(current.message.to, latest);
		invalid(await confirm(replaced));
		await pool.query(
			"UPDATE email_tokens SET expires_at=now()-interval '1 second' WHERE token_hash=$1",
			[sha256(current.token)],
		);
		invalid(await confirm(current.token));
		assert.equal((await me(session.authorization)).json().email, owner.email);

		// An address that belongs to another account gets no email, and the
		// response does not say so.
		const before = sent.length;
		assert.equal((await request(taken.email)).statusCode, 202);
		assert.equal(await deliver(), true);
		assert.equal(sent.length, before);
		assert.equal(await changeRows(session.id), 0);

		// An address taken after the email was sent returns 409 and keeps the
		// token for a later attempt.
		const contested = `${randomUUID()}@example.org`;
		assert.equal((await request(contested)).statusCode, 202);
		assert.equal(await deliver(), true);
		const late = lastToken().token;
		await pool.query("UPDATE accounts SET email=$1 WHERE email=$2", [
			contested,
			taken.email,
		]);
		envelope(
			await confirm(late),
			409,
			"CONFLICT",
			"Email address already in use",
		);
		assert.equal((await me(session.authorization)).json().email, owner.email);

		// A request while the worker holds the previous row queues a new one.
		assert.equal(
			(await request(`${randomUUID()}@example.org`)).statusCode,
			202,
		);
		await pool.query(
			"UPDATE notification_outbox SET lease_id=gen_random_uuid() WHERE account_id=$1",
			[session.id],
		);
		assert.equal(
			(await request(`${randomUUID()}@example.org`)).statusCode,
			202,
		);
		assert.equal(await changeRows(session.id), 2);
		await clearOutbox();

		// A request older than the link lifetime is not sent, and retention
		// clears the pending address.
		assert.equal(
			(await request(`${randomUUID()}@example.org`)).statusCode,
			202,
		);
		await pool.query(
			"UPDATE accounts SET pending_email_requested_at=now()-interval '25 hours' WHERE id=$1",
			[session.id],
		);
		const sentBefore = sent.length;
		assert.equal(await deliver(), true);
		assert.equal(sent.length, sentBefore);
		const purged = await purgeArtifacts(pool, 90);
		assert.equal(purged?.pending_email, 1);
		assert.equal((await exported(session.authorization)).pending_email, null);
	});

	// No token or new address reached a log line.
	assert.ok(tokens.length >= 4);
	const output = logs.join("\n");
	for (const token of tokens)
		assert.ok(!output.includes(token), "token logged");
	for (const message of sent)
		assert.ok(!output.includes(message.to), "address logged");
});
