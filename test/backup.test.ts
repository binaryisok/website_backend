import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import {
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { Pool } from "pg";
import { buildApp } from "../src/app.js";
import { migrate } from "../src/db.js";

const run = promisify(execFile);
const MINIO_IMAGE = "cgr.dev/chainguard/minio:latest";
const PG_IMAGE = "pgvector/pgvector:1.0.0-pg18-trixie";

type Result = { code: number; out: string };

// Runs deploy/backup.sh and returns its exit code with stdout and stderr combined.
function backup(env: NodeJS.ProcessEnv, ...args: string[]): Promise<Result> {
	return new Promise((resolve) => {
		const child = spawn("bash", ["deploy/backup.sh", ...args], {
			env: { ...process.env, ...env },
		});
		let out = "";
		child.stdout.on("data", (d) => (out += d));
		child.stderr.on("data", (d) => (out += d));
		child.on("close", (code) => resolve({ code: code ?? -1, out }));
	});
}

test("backup.sh backs up, verifies and restores PostgreSQL and MinIO", {
	timeout: 240_000,
}, async (t) => {
	const key = `drill${randomBytes(4).toString("hex")}`;
	const secret = randomBytes(18).toString("base64"); // includes + and /
	const pgPassword = randomBytes(16).toString("hex");
	const dir = mkdtempSync(join(tmpdir(), "backup-test-"));
	const containers: string[] = [];
	const closers: (() => Promise<void>)[] = [];
	t.after(async () => {
		for (const close of closers.reverse()) await close();
		if (containers.length) await run("docker", ["rm", "-f", ...containers]);
		rmSync(dir, { recursive: true, force: true });
	});
	const pg = (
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
	containers.push(pg);
	const s3 = (
		await run(
			"docker",
			[
				"run",
				"-d",
				"--rm",
				"--tmpfs",
				"/data",
				"--tmpfs",
				"/tmp",
				"-e",
				"HOME=/tmp",
				"-e",
				"MINIO_ROOT_USER",
				"-e",
				"MINIO_ROOT_PASSWORD",
				MINIO_IMAGE,
				"server",
				"/data",
			],
			{
				env: {
					...process.env,
					MINIO_ROOT_USER: key,
					MINIO_ROOT_PASSWORD: secret,
				},
			},
		)
	).stdout.trim();
	containers.push(s3);

	// mc against the test MinIO, credentials on stdin as in the script.
	async function mc(script: string, input = ""): Promise<string> {
		return new Promise((resolve, reject) => {
			const child = spawn("docker", [
				"run",
				"--rm",
				"-i",
				"--network",
				`container:${s3}`,
				"--tmpfs",
				"/tmp",
				"-e",
				"MC_CONFIG_DIR=/tmp/.mc",
				"--entrypoint",
				"bash",
				MINIO_IMAGE,
				"-c",
				`set -euo pipefail; { read -r k; read -r s; printf '%s\\n%s\\n' "$k" "$s" | mc alias set s3 http://127.0.0.1:9000 >/dev/null; }; ${script}`,
			]);
			let out = "";
			child.stdout.on("data", (d) => (out += d));
			child.stderr.on("data", (d) => (out += d));
			child.on("close", (code) =>
				code === 0 ? resolve(out) : reject(new Error(out)),
			);
			child.stdin.end(`${key}\n${secret}\n${input}`);
		});
	}

	const port = (await run("docker", ["port", pg, "5432/tcp"])).stdout
		.trim()
		.split(":")
		.pop();
	for (let i = 0; ; i++) {
		try {
			await run("docker", ["exec", pg, "pg_isready", "-h", "127.0.0.1"]);
			await mc("mc ready s3 >/dev/null");
			break;
		} catch (error) {
			if (i > 60) throw error;
			await delay(1000);
		}
	}
	const pool = new Pool({
		connectionString: `postgresql://postgres:${pgPassword}@127.0.0.1:${port}/postgres`,
	});
	closers.push(() => pool.end());
	await migrate(pool);
	const app = buildApp({ pool, secret: randomBytes(32).toString("hex") });
	closers.push(() => app.close());
	for (let i = 0; i < 3; i++) {
		const reply = await app.inject({
			method: "POST",
			url: "/v1/auth/register",
			payload: {
				email: `${randomUUID()}@example.org`,
				password: randomUUID(),
				age_attested: true,
				client_surface: "web",
			},
		});
		assert.equal(reply.statusCode, 201);
	}
	await pool.query("CREATE TABLE drill_writes (id bigserial PRIMARY KEY)");
	const pdf = randomBytes(200_000);
	await mc(
		"mc mb -q s3/pdf-exports s3/empty-bucket >/dev/null; head -c 200000 | mc pipe -q 's3/pdf-exports/acc 1/paper.pdf' >/dev/null; echo hi | mc pipe -q s3/pdf-exports/nested/a/b.txt >/dev/null",
		pdf.toString("latin1"),
	);
	const env = {
		PG_CONTAINER: pg,
		PG_DB: "postgres",
		S3_CONTAINER: s3,
		S3_ACCESS_KEY: key,
		S3_SECRET_KEY: secret,
		BACKUP_DIR: dir,
	};
	const databases = async () =>
		(await pool.query("SELECT datname FROM pg_database ORDER BY 1")).rows.map(
			(r) => r.datname,
		);
	const buckets = () => mc("mc ls s3");
	const before = { databases: await databases(), buckets: await buckets() };

	await t.test("drill passes while the application writes", async () => {
		let writing = true;
		const writer = (async () => {
			while (writing)
				await pool.query("INSERT INTO drill_writes DEFAULT VALUES");
		})();
		await delay(200);
		const drill = await backup(env, "drill");
		writing = false;
		await writer;
		assert.equal(drill.code, 0, drill.out);
		assert.match(drill.out, /^drill \S+ PASS$/m);
		assert.match(drill.out, /objects: 2 buckets, 2 objects/);
		assert.ok(!drill.out.includes(secret));
		const [set] = readdirSync(dir);
		const counts = readFileSync(join(dir, set, "tables.tsv"), "utf8");
		assert.match(counts, /^public\.accounts\t3$/m);
		const writes = Number(/^public\.drill_writes\t(\d+)$/m.exec(counts)?.[1]);
		const live = (
			await pool.query("SELECT count(*)::int AS n FROM drill_writes")
		).rows[0].n;
		assert.ok(writes > 0 && writes < live, `${writes} of ${live}`);
		assert.match(readFileSync(join(dir, set, "drill.txt"), "utf8"), /PASS/);
		// Scratch database and buckets are gone; live targets are untouched.
		assert.deepEqual(await databases(), before.databases);
		assert.equal(await buckets(), before.buckets);
	});

	const [set] = readdirSync(dir);
	const path = join(dir, set);

	await t.test(
		"restore refuses existing targets without --replace",
		async () => {
			const live = await backup(env, "restore", path, "--db", "postgres");
			assert.equal(live.code, 1);
			assert.match(live.out, /database postgres exists; pass --replace/);
			await mc("mc mb -q s3/restore-pdf-exports >/dev/null");
			const bucket = await backup(env, "restore", path);
			assert.equal(bucket.code, 1);
			assert.match(bucket.out, /bucket restore-pdf-exports exists/);
			assert.deepEqual(await databases(), before.databases);
			await mc("mc rb -q s3/restore-pdf-exports >/dev/null");
			const name = await backup(env, "restore", path, "--db", "x;drop");
			assert.equal(name.code, 1);
			assert.match(name.out, /invalid database name/);
		},
	);

	await t.test("verify rejects a changed object", async () => {
		const copy = join(dir, "tampered");
		await run("cp", ["-a", path, copy]);
		writeFileSync(join(copy, "objects/pdf-exports/nested/a/b.txt"), "ho\n");
		const result = await backup(env, "verify", copy);
		assert.equal(result.code, 1);
		assert.match(result.out, /failed its checksums/);
		rmSync(copy, { recursive: true });
		assert.equal((await backup(env, "verify", path)).code, 0);
	});

	await t.test("restore --replace recovers lost rows and objects", async () => {
		await pool.query("TRUNCATE accounts CASCADE");
		await mc("mc rm -q 's3/pdf-exports/acc 1/paper.pdf' >/dev/null");
		const result = await backup(
			env,
			"restore",
			path,
			"--db",
			"postgres",
			"--bucket-prefix",
			"",
			"--replace",
		);
		assert.equal(result.code, 0, result.out);
		assert.ok(!result.out.includes(secret));
		const accounts = await pool.query(
			"SELECT count(*)::int AS n FROM accounts",
		);
		assert.equal(accounts.rows[0].n, 3);
		const restored = await mc(
			"mc cat 's3/pdf-exports/acc 1/paper.pdf' | sha256sum | cut -d' ' -f1",
		);
		const expected = (
			await run("sha256sum", [
				join(path, "objects/pdf-exports/acc 1/paper.pdf"),
			])
		).stdout.split(" ")[0];
		assert.equal(restored.trim(), expected);
	});

	await t.test("PostgreSQL-only backup without object storage", async () => {
		const only = await backup(
			{ ...env, S3_CONTAINER: "", BACKUP_DIR: join(dir, "pg-only") },
			"backup",
		);
		assert.equal(only.code, 0, only.out);
		const sets = readdirSync(join(dir, "pg-only"));
		assert.equal(sets.length, 1);
		assert.equal(
			readFileSync(join(dir, "pg-only", sets[0], "buckets.txt"), "utf8"),
			"",
		);
	});
});
