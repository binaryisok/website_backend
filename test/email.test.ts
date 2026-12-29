import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import { test } from "node:test";
import { Pool } from "pg";
import { buildApp } from "../src/app.js";
import {
	type EmailMessage,
	emailConfig,
	sesProvider,
	signV4,
} from "../src/clients/email.js";
import { migrate } from "../src/db.js";
import { issueToken } from "../src/email-tokens.js";
import { emailEvents, mailOne } from "../src/workers/mail.js";
import { notificationEvents } from "../src/workers/notify.js";
import { purgeAccount } from "../src/workers/purge.js";
import { purgeArtifacts } from "../src/workers/retention.js";

const sha256 = (value: string) => createHash("sha256").update(value).digest();
const tokenIn = (message: EmailMessage) => {
	const token = /#token=([A-Za-z0-9_-]{43})\n/.exec(message.text)?.[1];
	assert.ok(token, message.text);
	return token;
};

// The fake provider used by every integration test: it records accepted
// messages and fails the next `failures` sends.
function fakeProvider() {
	const sent: EmailMessage[] = [];
	const state = { failures: 0 };
	return {
		sent,
		state,
		provider: {
			async send(message: EmailMessage) {
				if (state.failures > 0) {
					state.failures--;
					throw Error("provider unavailable");
				}
				sent.push(message);
			},
		},
	};
}

test("the outbox CHECK lists the receiver events and the email events", () => {
	const migration = readFileSync(
		"migrations/016_account_self_service.sql",
		"utf8",
	);
	const check = /event IN \(([^)]*)\)/.exec(migration)?.[1];
	assert.deepEqual(
		check?.split(",").map((value) => value.replaceAll("'", "")),
		[...notificationEvents, ...emailEvents],
	);
	const contract = JSON.parse(
		readFileSync("contracts/notifications/event.json", "utf8"),
	);
	for (const event of emailEvents)
		assert.ok(!contract.properties.type.enum.includes(event));
});

test("the published operations take and return no account data", () => {
	const spec = JSON.parse(readFileSync("openapi.json", "utf8"));
	const expected = {
		"/v1/auth/password-reset": ["requestPasswordReset", "202"],
		"/v1/auth/password-reset/confirm": ["confirmPasswordReset", "204"],
		"/v1/auth/email-verification": ["requestEmailVerification", "202"],
		"/v1/auth/email-verification/confirm": ["confirmEmailVerification", "204"],
	};
	for (const [path, [id, status]] of Object.entries(expected)) {
		const operation = spec.paths[path].post;
		assert.equal(operation.operationId, id);
		const success = Object.keys(operation.responses).filter((code) =>
			code.startsWith("2"),
		);
		assert.deepEqual(success, [status], path);
		if (status === "202")
			assert.deepEqual(
				operation.responses[202].content["application/json"].schema.required,
				["accepted"],
			);
	}
	assert.deepEqual(spec.paths["/v1/auth/email-verification"].post.security, [
		{ bearerAuth: [] },
	]);
});

test("SigV4 matches the AWS post-vanilla test vector", () => {
	// AWS's published example credentials, not a secret.
	const authorization = signV4(
		{
			method: "POST",
			url: new URL("https://example.amazonaws.com/"),
			headers: {},
			body: "",
		},
		{
			credentials: {
				accessKeyId: "AKIDEXAMPLE",
				secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
			},
			region: "us-east-1",
			service: "service",
			date: "20150830T123600Z",
		},
	);
	assert.equal(
		authorization,
		"AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=host;x-amz-date, Signature=5da7c1a2acd57cee7505fc6676e4e544621c30862966e37dddb68e92efbe5d6b",
	);
});

test("the SES provider sends a signed SendEmail request and fails closed", async (t) => {
	const requests: { headers: IncomingMessage["headers"]; body: string }[] = [];
	let status = 200;
	const server = createServer((req, res) => {
		const chunks: Buffer[] = [];
		req.on("data", (chunk) => chunks.push(chunk));
		req.on("end", () => {
			assert.equal(req.method, "POST");
			assert.equal(req.url, "/v2/email/outbound-emails");
			requests.push({
				headers: req.headers,
				body: Buffer.concat(chunks).toString(),
			});
			res
				.writeHead(status, { "content-type": "application/json" })
				.end(
					status === 200
						? '{"MessageId":"m-1"}'
						: '{"message":"Email address is not verified: to@example.org"}',
				);
		});
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	t.after(() => server.close());
	const address = server.address();
	assert.ok(address && typeof address === "object");
	const endpoint = `http://127.0.0.1:${address.port}`;
	const credentials = {
		accessKeyId: "AKIDEXAMPLE",
		secretAccessKey: randomBytes(20).toString("base64"),
		sessionToken: "session-token",
	};
	const provider = sesProvider({
		region: "ap-south-1",
		from: "no-reply@mail.example.org",
		credentials,
		endpoint,
	});
	const message = {
		id: randomUUID(),
		to: "to@example.org",
		subject: "Reset your password",
		text: "body",
	};
	await provider.send(message);
	const [{ headers, body }] = requests;
	assert.deepEqual(JSON.parse(body), {
		FromEmailAddress: "no-reply@mail.example.org",
		Destination: { ToAddresses: ["to@example.org"] },
		Content: {
			Simple: {
				Subject: { Data: "Reset your password", Charset: "UTF-8" },
				Body: { Text: { Data: "body", Charset: "UTF-8" } },
			},
		},
	});
	const date = String(headers["x-amz-date"]);
	assert.match(date, /^\d{8}T\d{6}Z$/);
	assert.equal(headers["x-amz-security-token"], "session-token");
	assert.equal(
		headers.authorization,
		signV4(
			{
				method: "POST",
				url: new URL("/v2/email/outbound-emails", endpoint),
				headers: {
					"content-type": "application/json",
					"x-amz-security-token": "session-token",
				},
				body,
			},
			{ credentials, region: "ap-south-1", service: "ses", date },
		),
	);
	assert.match(
		String(headers.authorization),
		/\/ap-south-1\/ses\/aws4_request, SignedHeaders=content-type;host;x-amz-date;x-amz-security-token,/,
	);
	status = 400;
	await assert.rejects(provider.send(message), (error: Error) => {
		assert.doesNotMatch(error.message, /example\.org/);
		return true;
	});
});

test("email configuration is all or nothing and needs https links", () => {
	const ses = {
		EMAIL_PROVIDER: "ses",
		EMAIL_FROM: "no-reply@mail.example.org",
		EMAIL_LINK_BASE_URL: "https://app.example.org",
		AWS_REGION: "ap-south-1",
		AWS_ACCESS_KEY_ID: "AKIDEXAMPLE",
		AWS_SECRET_ACCESS_KEY: randomBytes(20).toString("base64"),
	};
	assert.equal(emailConfig({}), undefined);
	const config = emailConfig(ses);
	assert.equal(config?.links.href, "https://app.example.org/");
	assert.equal(typeof config?.provider.send, "function");
	assert.ok(
		emailConfig({ ...ses, EMAIL_LINK_BASE_URL: "http://localhost:5173" }),
	);
	for (const broken of [
		{ EMAIL_FROM: ses.EMAIL_FROM },
		{ ...ses, EMAIL_PROVIDER: "smtp" },
		{ ...ses, EMAIL_FROM: "Study <no-reply@mail.example.org>" },
		{ ...ses, EMAIL_LINK_BASE_URL: undefined },
		{ ...ses, EMAIL_LINK_BASE_URL: "http://app.example.org" },
		{ ...ses, AWS_REGION: "mumbai" },
		{ ...ses, AWS_SECRET_ACCESS_KEY: "" },
	])
		assert.throws(() => emailConfig(broken), JSON.stringify(broken));
});

test("verification and password reset mail goes through the outbox with single-use tokens", async (t) => {
	const connectionString = process.env.DATABASE_URL;
	assert.ok(connectionString);
	const name = `email_${randomBytes(8).toString("hex")}`;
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
	const fake = fakeProvider();
	const config = {
		provider: fake.provider,
		links: new URL("https://app.example.test/study/"),
	};
	const deliver = () => mailOne(pool, config);
	const tokens: string[] = [];
	async function sent() {
		const message = fake.sent.at(-1);
		assert.ok(message);
		const token = tokenIn(message);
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
	async function register() {
		const credentials = {
			email: `${randomUUID()}@example.org`,
			password: randomUUID(),
		};
		const response = await post("/v1/auth/register", {
			...credentials,
			age_attested: true,
			client_surface: "android",
		});
		assert.equal(response.statusCode, 201);
		return credentials;
	}
	async function signIn(credentials: { email: string; password: string }) {
		const login = await post("/v1/auth/login", credentials);
		assert.equal(login.statusCode, 200);
		const authorization = `Bearer ${login.json().access_token}`;
		const me = await app.inject({
			url: "/v1/auth/me",
			headers: { authorization },
		});
		return {
			authorization,
			refresh: login.json().refresh_token as string,
			id: me.json().id as string,
		};
	}
	async function events(account: string) {
		const { rows } = await pool.query(
			"SELECT event,attempts FROM notification_outbox WHERE account_id=$1 ORDER BY created_at,id",
			[account],
		);
		return rows;
	}
	async function verifiedAt(authorization: string) {
		const response = await app.inject({
			url: "/v1/account/export",
			headers: { authorization },
		});
		return response.json().account.email_verified_at as string | null;
	}
	const invalidToken = (response: { statusCode: number; json(): unknown }) => {
		assert.equal(response.statusCode, 400);
		assert.deepEqual(
			{ ...(response.json() as object), request_id: undefined },
			{
				code: "BAD_REQUEST",
				message: "Invalid or expired token",
				details: {},
				request_id: undefined,
			},
		);
	};

	// Registration queues the verification email beside account.registered.
	const owner = await register();
	const session = await signIn(owner);
	assert.deepEqual(await events(session.id), [
		{ event: "account.registered", attempts: 0 },
		{ event: "email.verification", attempts: 0 },
	]);
	assert.equal(await verifiedAt(session.authorization), null);
	assert.equal(await deliver(), true);
	const verification = await sent();
	assert.equal(verification.message.to, owner.email);
	assert.equal(verification.message.subject, "Verify your email address");
	assert.ok(
		verification.message.text.includes(
			`https://app.example.test/study/verify-email#token=${verification.token}\n`,
		),
	);
	assert.equal(await deliver(), false, "the receiver's row is not mail");
	assert.deepEqual(await events(session.id), [
		{ event: "account.registered", attempts: 0 },
	]);
	// Only the hash is stored, with the address it was sent to.
	const { rows: stored } = await pool.query(
		"SELECT token_hash,purpose,email,extract(epoch FROM expires_at-created_at)::int AS ttl FROM email_tokens WHERE account_id=$1",
		[session.id],
	);
	assert.deepEqual(stored, [
		{
			token_hash: sha256(verification.token),
			purpose: "verification",
			email: owner.email,
			ttl: 86400,
		},
	]);
	const confirmVerification = (token: string) =>
		post("/v1/auth/email-verification/confirm", { token });
	assert.equal((await confirmVerification(verification.token)).statusCode, 204);
	invalidToken(await confirmVerification(verification.token));
	invalidToken(
		await confirmVerification(randomBytes(32).toString("base64url")),
	);
	assert.equal((await confirmVerification("short")).statusCode, 400);
	assert.ok(await verifiedAt(session.authorization));
	// A verified account asks for another email and gets none.
	const resend = (authorization?: string) =>
		post("/v1/auth/email-verification", undefined, authorization);
	assert.equal((await resend()).statusCode, 401);
	assert.deepEqual((await resend(session.authorization)).json(), {
		accepted: true,
	});
	assert.deepEqual(await events(session.id), [
		{ event: "account.registered", attempts: 0 },
	]);

	// Resend queues one email at a time; an expired link fails; using one
	// link invalidates the others.
	const peer = await register();
	const peerSession = await signIn(peer);
	assert.equal(await deliver(), true);
	const first = (await sent()).token;
	assert.equal((await resend(peerSession.authorization)).statusCode, 202);
	assert.equal((await resend(peerSession.authorization)).statusCode, 202);
	assert.equal(
		(await events(peerSession.id)).filter(
			(row) => row.event === "email.verification",
		).length,
		1,
	);
	assert.equal(await deliver(), true);
	const second = (await sent()).token;
	const third = await issueToken(pool, peerSession.id, "verification", "x");
	await pool.query(
		"UPDATE email_tokens SET expires_at=now()-interval '1 second' WHERE token_hash=$1",
		[sha256(first)],
	);
	invalidToken(await confirmVerification(first));
	// A token for another address does not verify this one.
	invalidToken(await confirmVerification(third));
	assert.equal((await confirmVerification(second)).statusCode, 204);
	assert.equal(
		(
			await pool.query("SELECT FROM email_tokens WHERE account_id=$1", [
				peerSession.id,
			])
		).rowCount,
		0,
	);

	// Reset requests answer the same for known and unknown addresses and
	// queue one email for a known one.
	const reset = (email: string) => post("/v1/auth/password-reset", { email });
	const known = await reset(owner.email.toUpperCase());
	const unknown = await reset(`${randomUUID()}@example.org`);
	for (const response of [known, unknown]) {
		assert.equal(response.statusCode, 202);
		assert.deepEqual(response.json(), { accepted: true });
	}
	assert.equal((await reset(owner.email)).statusCode, 202);
	assert.deepEqual(await events(session.id), [
		{ event: "account.registered", attempts: 0 },
		{ event: "email.password_reset", attempts: 0 },
	]);
	assert.equal(
		(
			await pool.query(
				"SELECT FROM notification_outbox WHERE event='email.password_reset'",
			)
		).rowCount,
		1,
	);

	// A provider failure retries later and leaves no usable token behind.
	const delivered = fake.sent.length;
	fake.state.failures = 1;
	assert.equal(await deliver(), true);
	assert.equal(fake.sent.length, delivered);
	const {
		rows: [retry],
	} = await pool.query(
		`SELECT attempts,lease_id,dead_at,available_at>clock_timestamp() AS later
 FROM notification_outbox WHERE event='email.password_reset'`,
	);
	assert.deepEqual(retry, {
		attempts: 1,
		lease_id: null,
		dead_at: null,
		later: true,
	});
	assert.equal(
		(
			await pool.query(
				"SELECT FROM email_tokens WHERE purpose='password_reset'",
			)
		).rowCount,
		0,
	);
	assert.equal(await deliver(), false, "backoff pending");
	await pool.query("UPDATE notification_outbox SET available_at=now()");
	assert.equal(await deliver(), true);
	const resetMail = await sent();
	assert.equal(resetMail.message.to, owner.email);
	assert.equal(resetMail.message.subject, "Reset your password");
	assert.ok(
		resetMail.message.text.includes(
			`https://app.example.test/study/reset-password#token=${resetMail.token}\n`,
		),
	);
	// A second link is outstanding when the first is used.
	assert.equal((await reset(owner.email)).statusCode, 202);
	assert.equal(await deliver(), true);
	const spare = (await sent()).token;
	assert.equal(
		(
			await pool.query(
				"SELECT extract(epoch FROM expires_at-created_at)::int AS ttl FROM email_tokens WHERE token_hash=$1",
				[sha256(spare)],
			)
		).rows[0].ttl,
		3600,
	);

	// Confirming sets the password and revokes every session.
	const other = await signIn(owner);
	const password = randomUUID();
	const confirmReset = (token: string, value: string = password) =>
		post("/v1/auth/password-reset/confirm", { token, password: value });
	assert.equal(
		(await confirmReset(resetMail.token, "too short")).statusCode,
		400,
	);
	assert.equal((await confirmReset(resetMail.token)).statusCode, 204);
	for (const current of [session, other]) {
		const me = await app.inject({
			url: "/v1/auth/me",
			headers: { authorization: current.authorization },
		});
		assert.equal(me.statusCode, 401);
		assert.equal(
			(await post("/v1/auth/refresh", { refresh_token: current.refresh }))
				.statusCode,
			401,
		);
	}
	assert.equal((await post("/v1/auth/login", owner)).statusCode, 401);
	const changed = { email: owner.email, password };
	const fresh = await signIn(changed);
	invalidToken(await confirmReset(resetMail.token, randomUUID()));
	invalidToken(await confirmReset(spare, randomUUID()));
	assert.equal((await post("/v1/auth/login", changed)).statusCode, 200);

	// Expired links fail, and a request older than the link lifetime is
	// dropped instead of sent late.
	assert.equal((await reset(owner.email)).statusCode, 202);
	assert.equal(await deliver(), true);
	const late = (await sent()).token;
	await pool.query(
		"UPDATE email_tokens SET expires_at=now()-interval '1 second' WHERE token_hash=$1",
		[sha256(late)],
	);
	invalidToken(await confirmReset(late));
	assert.equal((await reset(owner.email)).statusCode, 202);
	await pool.query(
		"UPDATE notification_outbox SET created_at=now()-interval '2 hours' WHERE event='email.password_reset'",
	);
	const count = fake.sent.length;
	assert.equal(await deliver(), true);
	assert.equal(fake.sent.length, count);
	assert.deepEqual(await events(fresh.id), [
		{ event: "account.registered", attempts: 0 },
	]);

	// A reset link proves the address, so it verifies an unverified account.
	const unverified = await register();
	const unverifiedSession = await signIn(unverified);
	await pool.query(
		"DELETE FROM notification_outbox WHERE account_id=$1 AND event='email.verification'",
		[unverifiedSession.id],
	);
	assert.equal((await reset(unverified.email)).statusCode, 202);
	assert.equal(await deliver(), true);
	assert.equal((await confirmReset((await sent()).token)).statusCode, 204);
	assert.ok(
		await verifiedAt((await signIn({ ...unverified, password })).authorization),
	);

	// Accounts pending deletion get no mail and cannot use an earlier link.
	const leaving = await register();
	const leavingSession = await signIn(leaving);
	assert.equal(await deliver(), true);
	assert.equal((await reset(leaving.email)).statusCode, 202);
	assert.equal(await deliver(), true);
	const before = (await sent()).token;
	assert.equal((await reset(leaving.email)).statusCode, 202);
	const removed = await app.inject({
		method: "DELETE",
		url: "/v1/account",
		headers: { authorization: leavingSession.authorization },
	});
	assert.equal(removed.statusCode, 204);
	const quiet = fake.sent.length;
	assert.equal(await deliver(), true, "queued before the deletion request");
	assert.equal(fake.sent.length, quiet);
	assert.equal((await reset(leaving.email)).statusCode, 202);
	assert.deepEqual(
		(await events(leavingSession.id)).map((row) => row.event),
		["account.registered", "account.deletion_requested"],
	);
	invalidToken(await confirmReset(before));
	// The password is unchanged and sign-in stays blocked.
	assert.equal((await post("/v1/auth/login", leaving)).statusCode, 403);
	// The purge erases the account's tokens with the account.
	await pool.query(
		"UPDATE accounts SET deletion_requested_at=now()-interval '30 days' WHERE id=$1",
		[leavingSession.id],
	);
	assert.equal(await purgeAccount(pool), true);
	assert.equal(
		(
			await pool.query("SELECT FROM email_tokens WHERE account_id=$1", [
				leavingSession.id,
			])
		).rowCount,
		0,
	);

	// Requests are limited per address like login, whether or not it exists.
	const target = `${randomUUID()}@example.org`;
	for (let i = 0; i < 10; i++)
		assert.equal((await reset(target)).statusCode, 202);
	const limited = await reset(target.toUpperCase());
	assert.equal(limited.statusCode, 429);
	assert.equal(limited.json().code, "CONFLICT");

	// Expired tokens are removed by the daily retention run.
	await issueToken(pool, fresh.id, "password_reset", owner.email);
	await pool.query(
		"UPDATE email_tokens SET expires_at=now()-interval '1 second'",
	);
	const purged = await purgeArtifacts(pool, 90);
	assert.ok((purged?.email_token ?? 0) >= 1);
	assert.equal((await pool.query("SELECT FROM email_tokens")).rowCount, 0);

	// No token reached a log line, and mail worker lines carry no address.
	assert.ok(tokens.length >= 8);
	const output = logs.join("\n");
	for (const token of tokens)
		assert.ok(!output.includes(token), "token logged");
	assert.doesNotMatch(output, /token=/);
	const mailLines = logs
		.filter((line) => line.includes('"route":"email"'))
		.map((line) => JSON.parse(line));
	assert.deepEqual([...new Set(mailLines.map((line) => line.status))].sort(), [
		"delivered",
		"expired",
		"retry",
		"suppressed",
	]);
	for (const line of mailLines) {
		assert.deepEqual(Object.keys(line).sort(), [
			"account_id",
			"duration_ms",
			"request_id",
			"route",
			"status",
		]);
	}
	assert.doesNotMatch(output, /@example\.org/);
});
