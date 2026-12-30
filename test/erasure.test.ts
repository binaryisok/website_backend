import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { Pool } from "pg";
import { buildApp } from "../src/app.js";
import { migrate } from "../src/db.js";
import { erasurePepper, parseLedger, replayErasures } from "../src/erasure.js";
import { purgeAccount } from "../src/workers/purge.js";

const run = promisify(execFile);
const PG_IMAGE = "pgvector/pgvector:1.0.0-pg18-trixie";

type Result = { code: number; out: string };

function spawned(
	command: string,
	args: string[],
	env: NodeJS.ProcessEnv,
): Promise<Result> {
	return new Promise((resolve) => {
		const child = spawn(command, args, { env: { ...process.env, ...env } });
		let out = "";
		child.stdout.on("data", (d) => (out += d));
		child.stderr.on("data", (d) => (out += d));
		child.on("close", (code) => resolve({ code: code ?? -1, out }));
	});
}

const sha256 = (text: string) =>
	createHash("sha256").update(text, "utf8").digest("hex");

test("erasurePepper accepts unset or long values only", () => {
	assert.equal(erasurePepper(undefined), "");
	assert.equal(erasurePepper(""), "");
	assert.throws(() => erasurePepper("short"), /at least 32/);
	const pepper = "p".repeat(32);
	assert.equal(erasurePepper(pepper), pepper);
});

test("parseLedger rejects any malformed line", () => {
	const hash = "a".repeat(64);
	assert.deepEqual(parseLedger(`${hash}\t2026-12-29T10:00:00.123456Z\n`), [
		{ account_hash: hash, erased_at: "2026-12-29T10:00:00.123456Z" },
	]);
	assert.deepEqual(parseLedger(""), []);
	for (const bad of [
		`${hash}\n`,
		`${hash.slice(1)}\t2026-12-29T10:00:00Z`,
		`${hash}\t2026-12-29 10:00:00+00`,
		`${hash}\t2026-12-29T10:00:00Z\n\n`,
		`${hash.toUpperCase()}\t2026-12-29T10:00:00Z`,
	])
		assert.throws(() => parseLedger(bad), /malformed/, bad);
});

test("a restored database cannot resurrect a purged account", {
	timeout: 240_000,
}, async (t) => {
	const pgPassword = randomBytes(16).toString("hex");
	const pepper = randomBytes(24).toString("hex");
	const dir = mkdtempSync(join(tmpdir(), "erasure-test-"));
	const closers: (() => Promise<void>)[] = [];
	let container = "";
	t.after(async () => {
		for (const close of closers.reverse()) await close();
		if (container) await run("docker", ["rm", "-f", container]);
		rmSync(dir, { recursive: true, force: true });
	});
	container = (
		await run("docker", [
			"run",
			"-d",
			"--rm",
			"--tmpfs",
			"/var/lib/postgresql",
			"-e",
			`POSTGRES_PASSWORD=${pgPassword}`,
			"-p",
			"127.0.0.1::5432",
			PG_IMAGE,
		])
	).stdout.trim();
	const port = (await run("docker", ["port", container, "5432/tcp"])).stdout
		.trim()
		.split(":")
		.pop();
	for (let i = 0; ; i++) {
		try {
			await run("docker", ["exec", container, "pg_isready", "-h", "127.0.0.1"]);
			break;
		} catch (error) {
			if (i > 60) throw error;
			await delay(1000);
		}
	}
	const url = (db: string) =>
		`postgresql://postgres:${pgPassword}@127.0.0.1:${port}/${db}`;
	const pool = new Pool({ connectionString: url("postgres") });
	closers.push(() => pool.end());
	await migrate(pool);
	const app = buildApp({ pool, secret: randomBytes(32).toString("hex") });
	closers.push(() => app.close());

	async function register() {
		const credentials = {
			email: `${randomUUID()}@example.org`,
			password: randomUUID(),
		};
		const reply = await app.inject({
			method: "POST",
			url: "/v1/auth/register",
			payload: { ...credentials, age_attested: true, client_surface: "web" },
		});
		assert.equal(reply.statusCode, 201, reply.body);
		const {
			rows: [{ id }],
		} = await pool.query("SELECT id FROM accounts WHERE email=$1", [
			credentials.email,
		]);
		return { ...credentials, id: id as string };
	}
	const login = async (credentials: { email: string; password: string }) =>
		(
			await app.inject({
				method: "POST",
				url: "/v1/auth/login",
				payload: { email: credentials.email, password: credentials.password },
			})
		).statusCode;

	const purged = await register();
	const pending = await register();
	const kept = await register();
	assert.equal(await login(purged), 200);
	await pool.query(
		"UPDATE accounts SET deletion_requested_at=now()-interval '1 day' WHERE id=$1",
		[pending.id],
	);
	const owned = async (p: Pool, id: string) => {
		const counts: Record<string, number> = {};
		for (const table of ["accounts", "sessions", "notification_outbox"]) {
			const column = table === "accounts" ? "id" : "account_id";
			counts[table] = (
				await p.query(`SELECT FROM ${table} WHERE ${column}=$1`, [id])
			).rowCount as number;
		}
		return counts;
	};
	const before = await owned(pool, purged.id);
	assert.ok(before.accounts === 1 && before.sessions > 0, `${before}`);
	const other = {
		pending: await owned(pool, pending.id),
		kept: await owned(pool, kept.id),
	};

	// The backup predates the purge.
	const env = { PG_CONTAINER: container, PG_DB: "postgres", BACKUP_DIR: dir };
	const backup = (...args: string[]) =>
		spawned("bash", ["deploy/backup.sh", ...args], env);
	const taken = await backup("backup");
	assert.equal(taken.code, 0, taken.out);
	const [set] = readdirSync(dir);
	const setPath = join(dir, set);

	await pool.query(
		"UPDATE accounts SET deletion_requested_at=now()-interval '31 days' WHERE id=$1",
		[purged.id],
	);
	assert.equal(await purgeAccount(pool, undefined, pepper), true);
	assert.equal(await purgeAccount(pool, undefined, pepper), false);
	const ledger = await pool.query(
		"SELECT encode(account_hash,'hex') AS h FROM erasure_ledger",
	);
	assert.deepEqual(ledger.rows, [{ h: sha256(purged.id + pepper) }]);

	const exported = await backup("ledger");
	assert.equal(exported.code, 0, exported.out);
	const entries = parseLedger(exported.out);
	assert.deepEqual(
		entries.map((e) => e.account_hash),
		[sha256(purged.id + pepper)],
	);
	assert.ok(!exported.out.includes(purged.id));
	const ledgerFile = join(dir, "off-host-ledger.tsv");
	writeFileSync(ledgerFile, exported.out);

	const migrateStep = (db: string, ...files: string[]) =>
		spawned("npx", ["tsx", "src/migrate.ts", ...files], {
			DATABASE_URL: url(db),
			ERASURE_PEPPER: pepper,
		});
	const replayed = (result: Result) => {
		assert.equal(result.code, 0, result.out);
		const line = result.out
			.split("\n")
			.find((l) => l.includes('"erasure.replayed"'));
		assert.ok(line, result.out);
		return JSON.parse(line);
	};

	await t.test(
		"restore --replace keeps the ledger and the replay erases the account again",
		async () => {
			const restored = await backup(
				"restore",
				setPath,
				"--db",
				"postgres",
				"--replace",
			);
			assert.equal(restored.code, 0, restored.out);
			assert.match(restored.out, /saved 1 erasure ledger entries of postgres/);
			assert.match(restored.out, /merged the saved erasure ledger/);
			// The dump brought the account back, and the ledger survived.
			assert.equal((await owned(pool, purged.id)).accounts, 1);
			assert.equal(await login(purged), 200);
			assert.equal(
				(await pool.query("SELECT FROM erasure_ledger")).rowCount,
				1,
			);

			const first = replayed(await migrateStep("postgres"));
			assert.equal(first.accounts, 1);
			assert.ok(first.rows_removed > 2, `${first.rows_removed}`);
			assert.equal(first.peppered, true);
			assert.deepEqual(await owned(pool, purged.id), {
				accounts: 0,
				sessions: 0,
				notification_outbox: 0,
			});
			assert.equal(await login(purged), 401);
			// Accounts without a ledger entry are untouched.
			assert.deepEqual(await owned(pool, pending.id), other.pending);
			assert.deepEqual(await owned(pool, kept.id), other.kept);
			assert.equal(await login(kept), 200);
			const state = await pool.query(
				"SELECT pending_deletion FROM accounts WHERE id=$1",
				[pending.id],
			);
			assert.deepEqual(state.rows, [{ pending_deletion: true }]);

			const second = replayed(await migrateStep("postgres"));
			assert.equal(second.accounts, 0);
			assert.equal(second.rows_removed, 0);
			assert.equal((await owned(pool, purged.id)).accounts, 0);
		},
	);

	await t.test(
		"a fresh restore replays the off-host ledger export",
		async () => {
			const restored = await backup("restore", setPath, "--db", "fresh");
			assert.equal(restored.code, 0, restored.out);
			const fresh = new Pool({ connectionString: url("fresh") });
			try {
				assert.equal((await owned(fresh, purged.id)).accounts, 1);
				// The backup's own ledger predates the purge, so it cannot help.
				const without = replayed(await migrateStep("fresh"));
				assert.equal(without.accounts, 0);
				assert.equal((await owned(fresh, purged.id)).accounts, 1);

				const bad = join(dir, "bad-ledger.tsv");
				writeFileSync(bad, `${exported.out}not a ledger line\n`);
				const rejected = await migrateStep("fresh", bad);
				assert.notEqual(rejected.code, 0);
				assert.match(rejected.out, /line 2 is malformed/);
				assert.equal((await owned(fresh, purged.id)).accounts, 1);

				const result = replayed(await migrateStep("fresh", ledgerFile));
				assert.equal(result.ledger_imported, 1);
				assert.equal(result.accounts, 1);
				assert.deepEqual(await owned(fresh, purged.id), {
					accounts: 0,
					sessions: 0,
					notification_outbox: 0,
				});
				assert.equal((await owned(fresh, kept.id)).accounts, 1);
				assert.equal((await owned(fresh, pending.id)).accounts, 1);
				const again = replayed(await migrateStep("fresh", ledgerFile));
				assert.equal(again.ledger_imported, 0);
				assert.equal(again.accounts, 0);
			} finally {
				await fresh.end();
			}
		},
	);

	await t.test(
		"entries written without a pepper still match after one is set",
		async () => {
			const early = await register();
			await pool.query(
				"UPDATE accounts SET deletion_requested_at=now()-interval '31 days' WHERE id=$1",
				[early.id],
			);
			assert.equal(await purgeAccount(pool, undefined, ""), true);
			const row = await pool.query(
				"SELECT FROM erasure_ledger WHERE account_hash=decode($1,'hex')",
				[sha256(early.id)],
			);
			assert.equal(row.rowCount, 1);
			await pool.query("TRUNCATE erasure_ledger");
			// Simulate a restore of the account, then replay with a ledger whose
			// entry was written before the pepper was configured.
			const resurrected = await register();
			await pool.query(
				"INSERT INTO erasure_ledger VALUES (decode($1,'hex'),now()),(decode($2,'hex'),now())",
				[sha256(resurrected.id), sha256(kept.id + randomUUID())],
			);
			const result = await replayErasures(pool, pepper);
			assert.equal(result.accounts, 1);
			assert.ok(result.rows_removed >= 1);
			assert.equal((await owned(pool, resurrected.id)).accounts, 0);
			assert.equal((await owned(pool, kept.id)).accounts, 1);
		},
	);

	await t.test("ledger rejects a bad database name", async () => {
		const result = await backup("ledger", "--db", "x;drop");
		assert.equal(result.code, 1);
		assert.match(result.out, /invalid database name/);
	});
});
