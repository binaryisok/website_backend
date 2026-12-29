import assert from "node:assert/strict";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import { test } from "node:test";
import { Ajv2020 } from "ajv/dist/2020.js";
import { fullFormats } from "ajv-formats/dist/formats.js";
import { Pool } from "pg";
import { buildApp } from "../src/app.js";
import { migrate } from "../src/db.js";
import { claim, finish } from "../src/queue.js";
import { processOne } from "../src/workers/jobs.js";
import {
	backoff,
	deliverOne,
	maxAttempts,
	notificationEvents,
	notificationPath,
	notifyService,
} from "../src/workers/notify.js";
import { purgeAccount } from "../src/workers/purge.js";
import { purgeArtifacts } from "../src/workers/retention.js";

const schema = JSON.parse(
	readFileSync("contracts/notifications/event.json", "utf8"),
);
const ajv = new Ajv2020({ strict: false, formats: fullFormats });
const valid = ajv.compile(schema);
type Delivered = {
	id: string;
	type: string;
	account_id: string;
	job?: { id: string; kind: string };
};

test("the event contract, the migration and the worker list the same events", () => {
	assert.deepEqual(schema.properties.type.enum, [...notificationEvents]);
	const migration = readFileSync("migrations/012_notifications.sql", "utf8");
	const check = /event IN \(([^)]*)\)/.exec(migration)?.[1];
	assert.deepEqual(
		check?.split(",").map((value) => value.replaceAll("'", "")),
		[...notificationEvents],
	);
	const id = randomUUID();
	const at = new Date().toISOString();
	assert.ok(
		valid({ id, type: "account.registered", occurred_at: at, account_id: id }),
	);
	assert.ok(
		!valid({
			id,
			type: "job.failed",
			occurred_at: at,
			account_id: id,
		}),
		"job events need a job",
	);
	assert.ok(
		!valid({
			id,
			type: "account.restored",
			occurred_at: at,
			account_id: id,
			job: { id, kind: "pdf" },
		}),
		"account events carry no job",
	);
});

test("configuration needs both settings, an http URL and a 32-byte secret", () => {
	const secret = randomBytes(32).toString("hex");
	assert.equal(notifyService(), undefined);
	assert.deepEqual(notifyService("https://notify.internal", secret), {
		url: "https://notify.internal",
		secret,
	});
	assert.throws(() => notifyService("https://notify.internal"));
	assert.throws(() => notifyService(undefined, secret));
	assert.throws(() => notifyService("ftp://notify.internal", secret));
	assert.throws(() => notifyService("not a url", secret));
	assert.throws(() => notifyService("https://notify.internal", "short"));
	assert.deepEqual(
		[1, 2, 5, 11, 12, 40].map(backoff),
		[2, 4, 32, 2048, 3600, 3600],
	);
});

test("account and job changes write outbox rows that a signed worker delivers once", async (t) => {
	const connectionString = process.env.DATABASE_URL;
	assert.ok(connectionString);
	const name = `notify_${randomBytes(8).toString("hex")}`;
	const pool = new Pool({
		connectionString,
		options: `-c search_path=${name}`,
	});
	const app = buildApp({ pool, secret: randomBytes(32).toString("hex") });
	const secret = randomBytes(32).toString("hex");
	const received: { body: string; headers: IncomingMessage["headers"] }[] = [];
	let status = 204;
	const receiver = createServer((req, res) => {
		const chunks: Buffer[] = [];
		req.on("data", (chunk) => chunks.push(chunk));
		req.on("end", () => {
			assert.equal(req.method, "POST");
			assert.equal(req.url, notificationPath);
			received.push({
				body: Buffer.concat(chunks).toString(),
				headers: req.headers,
			});
			res.writeHead(status).end();
		});
	});
	receiver.listen(0, "127.0.0.1");
	await once(receiver, "listening");
	const address = receiver.address();
	assert.ok(address && typeof address === "object");
	const service = { url: `http://127.0.0.1:${address.port}`, secret };
	t.after(async () => {
		receiver.close();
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

	async function outbox(account?: string) {
		const { rows } = await pool.query(
			`SELECT event,account_id,job_id,job_kind FROM notification_outbox
 WHERE ($1::uuid IS NULL OR account_id=$1) AND event=ANY($2::text[])
 ORDER BY created_at,id`,
			[account, notificationEvents],
		);
		return rows;
	}
	async function register(email = `${randomUUID()}@example.org`) {
		const credentials = { email, password: randomUUID() };
		const response = await app.inject({
			method: "POST",
			url: "/v1/auth/register",
			payload: { ...credentials, age_attested: true, client_surface: "web" },
		});
		assert.equal(response.statusCode, 201);
		return credentials;
	}
	async function signIn(credentials: { email: string; password: string }) {
		const login = await app.inject({
			method: "POST",
			url: "/v1/auth/login",
			payload: credentials,
		});
		const authorization = `Bearer ${login.json().access_token}`;
		const me = await app.inject({
			url: "/v1/auth/me",
			headers: { authorization },
		});
		return { authorization, id: me.json().id as string };
	}

	// Registration emits once; a repeated email changes nothing and still answers 201.
	const owner = await register();
	await register(owner.email);
	const { authorization, id } = await signIn(owner);
	const other = await signIn(await register());
	assert.deepEqual(await outbox(id), [
		{
			event: "account.registered",
			account_id: id,
			job_id: null,
			job_kind: null,
		},
	]);

	// Jobs emit only on the lease-guarded terminal transition, never on replay.
	const key = randomUUID();
	const sheet = { kind: "worksheet", topic: "Optics", question_count: 2 };
	const submit = (path: string, payload: object, idempotency = randomUUID()) =>
		app.inject({
			method: "POST",
			url: path,
			headers: { authorization, "idempotency-key": idempotency },
			payload,
		});
	const worksheet = (await submit("/v1/jobs", sheet, key)).json().id;
	assert.equal((await submit("/v1/jobs", sheet, key)).json().id, worksheet);
	assert.equal((await outbox(id)).length, 1, "queued jobs emit nothing");
	assert.equal(await processOne(pool, {}), true);
	const grading = (await submit("/v1/evaluations", { script: "x" })).json().id;
	const lease = await claim(pool, 60, ["evaluation"]);
	assert.ok(lease);
	assert.equal(lease.id, grading);
	assert.equal(await finish(pool, lease, "failed"), true);
	assert.equal(await finish(pool, lease, "succeeded", {}), false);
	assert.deepEqual((await outbox(id)).slice(1), [
		{
			event: "job.succeeded",
			account_id: id,
			job_id: worksheet,
			job_kind: "worksheet",
		},
		{
			event: "job.failed",
			account_id: id,
			job_id: grading,
			job_kind: "evaluation",
		},
	]);

	// Deletion request, restore and a second request each emit once.
	const remove = () =>
		app.inject({
			method: "DELETE",
			url: "/v1/account",
			headers: { authorization },
		});
	assert.equal((await remove()).statusCode, 204);
	const restore = () =>
		app.inject({ method: "POST", url: "/v1/account/restore", payload: owner });
	assert.equal((await restore()).statusCode, 204);
	assert.equal((await restore()).statusCode, 409);
	const again = await signIn(owner);
	assert.equal(
		(
			await app.inject({
				method: "DELETE",
				url: "/v1/account",
				headers: { authorization: again.authorization },
			})
		).statusCode,
		204,
	);
	assert.deepEqual(
		(await outbox(id)).slice(3).map((row) => row.event),
		[
			"account.deletion_requested",
			"account.restored",
			"account.deletion_requested",
		],
	);

	// Deliver everything so far, concurrently from two workers.
	const pending = (await outbox()).length;
	assert.equal(pending, 7);
	const runs: boolean[] = [];
	while (true) {
		const pair = await Promise.all([
			deliverOne(pool, service),
			deliverOne(pool, service),
		]);
		runs.push(...pair);
		if (!pair.some(Boolean)) break;
	}
	assert.equal(runs.filter(Boolean).length, pending);
	assert.equal(received.length, pending);
	assert.deepEqual(await outbox(), []);
	// Verification emails belong to the mail worker (test/email.test.ts); the
	// receiver never leases them.
	const { rows: email } = await pool.query(
		"DELETE FROM notification_outbox WHERE event LIKE 'email.%' RETURNING event,attempts",
	);
	assert.deepEqual(email, [
		{ event: "email.verification", attempts: 0 },
		{ event: "email.verification", attempts: 0 },
	]);
	const bodies = received.map(({ body, headers }) => {
		assert.ok(valid(JSON.parse(body)), ajv.errorsText(valid.errors));
		const event: Delivered = JSON.parse(body);
		assert.equal(headers["idempotency-key"], event.id);
		assert.equal(headers["x-request-id"], event.id);
		assert.equal(headers["content-type"], "application/json");
		assert.equal(headers["x-user-id"], undefined);
		const signed = [
			"POST",
			notificationPath,
			headers["x-timestamp"],
			headers["x-nonce"],
			body,
		].join("\n");
		assert.equal(
			headers["x-signature"],
			createHmac("sha256", secret).update(signed).digest("hex"),
		);
		assert.doesNotMatch(body, /@example\.org|Optics|password/);
		return event;
	});
	assert.equal(new Set(bodies.map((event) => event.id)).size, pending);
	assert.deepEqual(
		bodies.find((event) => event.type === "job.succeeded")?.job,
		{
			id: worksheet,
			kind: "worksheet",
		},
	);
	assert.deepEqual(
		bodies.filter((event) => event.account_id === other.id).map((e) => e.type),
		["account.registered"],
	);

	// The purge erases the account's undelivered rows, then emits account.deleted.
	const stale = await pool.query(
		"INSERT INTO notification_outbox(event,account_id) VALUES('account.restored',$1)",
		[id],
	);
	assert.equal(stale.rowCount, 1);
	await pool.query(
		"UPDATE accounts SET deletion_requested_at=now()-interval '30 days' WHERE id=$1",
		[id],
	);
	assert.equal(await purgeAccount(pool), true);
	assert.deepEqual(await outbox(), [
		{ event: "account.deleted", account_id: id, job_id: null, job_kind: null },
	]);

	// Receiver errors schedule a backoff and end in dead letters.
	status = 503;
	received.length = 0;
	assert.equal(await deliverOne(pool, service), true);
	assert.equal(await deliverOne(pool, service), false, "backoff pending");
	const {
		rows: [retry],
	} = await pool.query(
		"SELECT attempts,lease_id,dead_at,available_at>clock_timestamp()+interval '1 second' AS later FROM notification_outbox",
	);
	assert.deepEqual(retry, {
		attempts: 1,
		lease_id: null,
		dead_at: null,
		later: true,
	});
	await pool.query(
		"UPDATE notification_outbox SET attempts=$1,available_at=now()",
		[maxAttempts - 1],
	);
	assert.equal(await deliverOne(pool, service), true);
	assert.equal(await deliverOne(pool, service), false, "dead letters stay put");
	const {
		rows: [dead],
	} = await pool.query(
		"SELECT attempts,dead_at IS NOT NULL AS dead FROM notification_outbox",
	);
	assert.deepEqual(dead, { attempts: maxAttempts, dead: true });
	assert.equal(received.length, 2);

	// An unreachable receiver counts as a failed attempt too.
	await pool.query(
		"UPDATE notification_outbox SET attempts=0,dead_at=NULL,available_at=now()",
	);
	receiver.close();
	await once(receiver, "close");
	assert.equal(await deliverOne(pool, service), true);
	assert.equal(
		(await pool.query("SELECT attempts FROM notification_outbox")).rows[0]
			.attempts,
		1,
	);

	// Dead or undelivered rows expire with the retention period.
	await pool.query(
		"UPDATE notification_outbox SET created_at=now()-interval '91 days'",
	);
	assert.deepEqual(await purgeArtifacts(pool, 90), { notification: 1 });
	assert.deepEqual(await outbox(), []);
});
