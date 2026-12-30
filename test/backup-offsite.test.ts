import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import {
	existsSync,
	mkdirSync,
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
const OLD = "20000101T000000Z";

type Result = { code: number; out: string };

// Runs a deploy/ script and returns its exit code with stdout and stderr combined.
function script(
	name: string,
	env: NodeJS.ProcessEnv,
	...args: string[]
): Promise<Result & { stdout: string }> {
	return new Promise((resolve) => {
		const child = spawn("bash", [`deploy/${name}`, ...args], {
			env: { ...process.env, ...env },
		});
		let out = "";
		let stdout = "";
		child.stdout.on("data", (d) => {
			out += d;
			stdout += d;
		});
		child.stderr.on("data", (d) => (out += d));
		child.on("close", (code) => resolve({ code: code ?? -1, out, stdout }));
	});
}

async function minio(user: string, password: string): Promise<string> {
	const id = (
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
					MINIO_ROOT_USER: user,
					MINIO_ROOT_PASSWORD: password,
				},
			},
		)
	).stdout.trim();
	return id;
}

// mc against one MinIO container, credentials on stdin, an optional host directory at /work.
function mc(
	target: { id: string; key: string; secret: string },
	body: string,
	work?: string,
): Promise<string> {
	return new Promise((resolve, reject) => {
		const child = spawn("docker", [
			"run",
			"--rm",
			"-i",
			"--network",
			`container:${target.id}`,
			"--tmpfs",
			"/tmp",
			"--user",
			`${process.getuid?.() ?? 0}:${process.getgid?.() ?? 0}`,
			...(work ? ["-v", `${work}:/work`] : []),
			"-e",
			"MC_CONFIG_DIR=/tmp/.mc",
			"--entrypoint",
			"bash",
			MINIO_IMAGE,
			"-c",
			`set -euo pipefail; { read -r k; read -r s; printf '%s\\n%s\\n' "$k" "$s" | mc alias set s3 http://127.0.0.1:9000 >/dev/null; }; ${body}`,
		]);
		let out = "";
		child.stdout.on("data", (d) => (out += d));
		child.stderr.on("data", (d) => (out += d));
		child.on("close", (code) =>
			code === 0 ? resolve(out) : reject(new Error(out)),
		);
		child.stdin.end(`${target.key}\n${target.secret}\n`);
	});
}

test("backup-offsite.sh copies encrypted sets off-host, prunes them and drills a restore", {
	timeout: 300_000,
}, async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "offsite-test-"));
	const backups = join(dir, "backups");
	const keys = mkdtempSync("/tmp/offsite-gpg-");
	const containers: string[] = [];
	const closers: (() => Promise<void>)[] = [];
	t.after(async () => {
		for (const close of closers.reverse()) await close();
		if (containers.length) await run("docker", ["rm", "-f", ...containers]);
		await run("gpgconf", ["--homedir", keys, "--kill", "gpg-agent"]).catch(
			() => {},
		);
		rmSync(dir, { recursive: true, force: true });
		rmSync(keys, { recursive: true, force: true });
	});

	// An OpenPGP key pair with a passphrase. Only the public half is given to `run`. RSA, because
	// libgcrypt 1.12.0 randomly refuses imported cv25519 keys (docs/backup-restore.md#encryption-key).
	const passphrase = randomBytes(12).toString("hex");
	const gpg = (...args: string[]) =>
		run("gpg", [
			"--batch",
			"--quiet",
			"--homedir",
			keys,
			"--pinentry-mode",
			"loopback",
			"--passphrase",
			passphrase,
			...args,
		]);
	await gpg(
		"--quick-gen-key",
		"Study backup <backup@example.org>",
		"rsa3072",
		"cert",
		"never",
	);
	const fpr = /^fpr:+([0-9A-F]{40}):/m.exec(
		(await gpg("--with-colons", "--list-keys")).stdout,
	)?.[1];
	assert.ok(fpr);
	await gpg("--quick-add-key", fpr, "rsa3072", "encr", "never");
	const recipient = join(dir, "recipient.asc");
	const secretKey = join(dir, "secret.asc");
	writeFileSync(recipient, (await gpg("--armor", "--export")).stdout);
	writeFileSync(
		secretKey,
		(await gpg("--armor", "--export-secret-keys")).stdout,
	);

	const pgPassword = randomBytes(16).toString("hex");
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
	const source = {
		key: `src${randomBytes(4).toString("hex")}`,
		secret: randomBytes(18).toString("base64"),
		id: "",
	};
	source.id = await minio(source.key, source.secret);
	containers.push(source.id);
	const off = {
		key: `off${randomBytes(4).toString("hex")}`,
		secret: randomBytes(18).toString("base64"),
		id: "",
	};
	off.id = await minio(off.key, off.secret);
	containers.push(off.id);

	const port = (await run("docker", ["port", pg, "5432/tcp"])).stdout
		.trim()
		.split(":")
		.pop();
	for (let i = 0; ; i++) {
		try {
			await run("docker", ["exec", pg, "pg_isready", "-h", "127.0.0.1"]);
			await mc(source, "mc ready s3 >/dev/null");
			await mc(off, "mc ready s3 >/dev/null");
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
	for (let i = 0; i < 2; i++) {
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
	const erased = randomBytes(32).toString("hex");
	await pool.query(
		"INSERT INTO erasure_ledger VALUES (decode($1, 'hex'), now())",
		[erased],
	);
	await pool.query("CREATE TABLE drill_writes (id bigserial PRIMARY KEY)");
	const marker = `MARKER-${randomBytes(8).toString("hex")}`;
	await mc(
		source,
		`mc mb -q s3/uploads >/dev/null; echo ${marker} | mc pipe -q s3/uploads/a/script.txt >/dev/null`,
	);
	await mc(off, "mc mb -q s3/study-backups >/dev/null");

	// Copies from before the retention window, and an unrelated file that must survive pruning.
	mkdirSync(join(backups, OLD), { recursive: true });
	mkdirSync(join(backups, `${OLD}.partial`));
	writeFileSync(join(backups, `ledger-${OLD}.tsv`), "");
	writeFileSync(join(backups, "notes.txt"), "keep");
	await mc(
		off,
		`echo x | mc pipe -q s3/study-backups/prod/sets/${OLD}.tar.gpg >/dev/null; echo x | mc pipe -q s3/study-backups/prod/ledger/${OLD}.tsv.gpg >/dev/null`,
	);
	const offList = async () =>
		(await mc(off, "mc find s3/study-backups/prod | sort")).trim().split("\n");

	const metrics = join(dir, "textfile", "backup.prom");
	const env = {
		PG_CONTAINER: pg,
		PG_DB: "postgres",
		S3_CONTAINER: source.id,
		S3_ACCESS_KEY: source.key,
		S3_SECRET_KEY: source.secret,
		BACKUP_DIR: backups,
		OFFHOST_S3_ENDPOINT: "http://127.0.0.1:9000",
		OFFHOST_S3_TARGET: "study-backups/prod",
		OFFHOST_S3_ACCESS_KEY: off.key,
		OFFHOST_S3_SECRET_KEY: off.secret,
		OFFHOST_DOCKER_NETWORK: `container:${off.id}`,
		BACKUP_GPG_RECIPIENT_FILE: recipient,
		BACKUP_METRICS_FILE: metrics,
	};
	// Every run removes its gpg keyrings and stops their agents.
	const gpgHomes = () =>
		readdirSync("/tmp").filter((n) => n.startsWith("backup-gpg-"));
	const homesBefore = gpgHomes();
	const secrets = [source.secret, off.secret, passphrase];
	const noSecrets = (out: string) => {
		for (const s of secrets) assert.ok(!out.includes(s), "secret in output");
	};

	await t.test(
		"a failed upload records no success and deletes nothing",
		async () => {
			const bad = await script(
				"backup-offsite.sh",
				{
					...env,
					OFFHOST_S3_SECRET_KEY: "wrong-secret-0123456789",
				},
				"run",
			);
			assert.equal(bad.code, 1, bad.out);
			assert.match(bad.out, /error: off-host copy of \S+ failed/);
			noSecrets(bad.out);
			assert.ok(!existsSync(metrics));
			assert.ok(existsSync(join(backups, OLD)));
			assert.ok(existsSync(join(backups, `ledger-${OLD}.tsv`)));
			assert.equal((await offList()).length, 2);
			assert.deepEqual(
				readdirSync(backups).filter((n) => n.startsWith(".upload-")),
				[],
			);
			await delay(1100); // the next set gets a new stamp
		},
	);

	let stamp = "";
	await t.test(
		"run uploads an encrypted set and ledger, records the metric and prunes old copies",
		async () => {
			const good = await script("backup-offsite.sh", env, "run");
			assert.equal(good.code, 0, good.out);
			noSecrets(good.out);
			assert.match(good.out, /read back intact off-host/);
			stamp = good.stdout.trim().split("/").pop() ?? "";
			assert.match(stamp, /^\d{8}T\d{6}Z$/);
			assert.deepEqual(await offList(), [
				`s3/study-backups/prod/ledger/${stamp}.tsv.gpg`,
				`s3/study-backups/prod/sets/${stamp}.tar.gpg`,
			]);
			const local = readdirSync(backups).sort();
			assert.ok(!local.includes(OLD) && !local.includes(`${OLD}.partial`));
			assert.ok(!local.includes(`ledger-${OLD}.tsv`));
			assert.ok(local.includes("notes.txt") && local.includes(stamp));
			assert.match(
				readFileSync(join(backups, `ledger-${stamp}.tsv`), "utf8"),
				new RegExp(`^${erased}\\t`),
			);
			const iso = stamp.replace(
				/^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/,
				"$1-$2-$3T$4:$5:$6Z",
			);
			const metric = readFileSync(metrics, "utf8");
			assert.match(metric, /^# TYPE backup_last_success_timestamp gauge$/m);
			assert.match(
				metric,
				new RegExp(
					`^backup_last_success_timestamp ${Date.parse(iso) / 1000}$`,
					"m",
				),
			);

			// The off-host object is OpenPGP ciphertext to our key, with no plaintext in it.
			const copy = join(dir, "copy");
			mkdirSync(copy);
			await mc(
				off,
				`mc cp -q s3/study-backups/prod/sets/${stamp}.tar.gpg /work/set.gpg >/dev/null`,
				copy,
			);
			const bytes = readFileSync(join(copy, "set.gpg"));
			assert.ok(!bytes.includes(marker));
			assert.ok(!bytes.includes("PGDMP"));
			const packets = await run("gpg", [
				"--batch",
				"--homedir",
				keys,
				"--list-packets",
				"--pinentry-mode",
				"loopback",
				"--passphrase",
				"wrong",
				join(copy, "set.gpg"),
			]).catch((e) => e);
			assert.match(packets.stdout, /:pubkey enc packet:/);

			const list = await script("backup-offsite.sh", env, "list");
			assert.equal(list.code, 0, list.out);
			assert.equal(list.stdout, `${stamp}\n`);
		},
	);

	await t.test("a concurrent run is refused by the lock", async () => {
		const holder = spawn("flock", [
			join(backups, ".offsite.lock"),
			"sleep",
			"30",
		]);
		await delay(300);
		const locked = await script("backup-offsite.sh", env, "run");
		holder.kill();
		assert.equal(locked.code, 1);
		assert.match(locked.out, /another run holds/);
	});

	await t.test(
		"drill restores the off-host copy into scratch targets and records RTO and RPO",
		async () => {
			const databases = async () =>
				(
					await pool.query("SELECT datname FROM pg_database ORDER BY 1")
				).rows.map((r) => r.datname);
			const before = await databases();
			const buckets = await mc(source, "mc ls s3");
			await pool.query(
				"INSERT INTO drill_writes SELECT FROM generate_series(1, 5)",
			);
			const drill = await script(
				"backup-offsite.sh",
				{
					...env,
					BACKUP_GPG_SECRET_KEY_FILE: secretKey,
					BACKUP_GPG_PASSPHRASE: passphrase,
				},
				"drill",
			);
			assert.equal(drill.code, 0, drill.out);
			noSecrets(drill.out);
			assert.match(drill.stdout, /^drill \S+ PASS$/m);
			assert.match(drill.stdout, /^objects: 1 buckets, 1 objects/m);
			assert.match(
				drill.stdout,
				new RegExp(
					`^source off-host study-backups/prod/sets/${stamp}\\.tar\\.gpg$`,
					"m",
				),
			);
			assert.match(drill.stdout, /^backup_age_seconds \d+$/m);
			assert.match(drill.stdout, /^rto_seconds \d+$/m);
			assert.match(
				drill.stdout,
				/^live postgres since backup: 1 tables differ, \+5 -0 rows$/m,
			);
			assert.doesNotMatch(drill.stdout, /^backup_seconds/m);
			assert.equal(
				readFileSync(join(backups, "drills.log"), "utf8"),
				`${drill.stdout}\n`,
			);
			// Scratch targets and the decrypted set are gone.
			assert.deepEqual(await databases(), before);
			assert.equal(await mc(source, "mc ls s3"), buckets);
			assert.deepEqual(
				readdirSync(backups).filter((n) => n.startsWith(".drill-")),
				[],
			);
		},
	);

	await t.test("fetch rejects a changed or foreign copy", async () => {
		const fetchEnv = {
			...env,
			BACKUP_GPG_SECRET_KEY_FILE: secretKey,
			BACKUP_GPG_PASSPHRASE: passphrase,
		};
		const work = join(dir, "tamper");
		mkdirSync(work);
		await mc(
			off,
			`mc cp -q s3/study-backups/prod/sets/${stamp}.tar.gpg /work/set.gpg >/dev/null`,
			work,
		);
		const bytes = readFileSync(join(work, "set.gpg"));
		bytes[Math.floor(bytes.length / 2)] ^= 0xff;
		writeFileSync(join(work, "changed.gpg"), bytes);
		// A well-formed copy anyone with the public key could write, escaping its directory.
		const foreign = "29991230T000000Z";
		mkdirSync(join(work, "evil"));
		writeFileSync(join(work, "evil", "x"), "x");
		await run("bash", [
			"-c",
			`tar -C "$1" -cf - evil | gpg --batch --homedir "$2" --trust-model always --recipient-file "$3" --encrypt > "$1/foreign.gpg"`,
			"bash",
			work,
			keys,
			recipient,
		]);
		await mc(
			off,
			`mc cp -q /work/changed.gpg s3/study-backups/prod/sets/29991231T000000Z.tar.gpg >/dev/null; mc cp -q /work/foreign.gpg s3/study-backups/prod/sets/${foreign}.tar.gpg >/dev/null`,
			work,
		);
		const out = join(dir, "fetched");
		const changed = await script("backup-offsite.sh", fetchEnv, "fetch", out);
		assert.equal(changed.code, 1, changed.out);
		assert.match(changed.out, /cannot decrypt 29991231T000000Z/);
		const evil = await script(
			"backup-offsite.sh",
			fetchEnv,
			"fetch",
			foreign,
			out,
		);
		assert.equal(evil.code, 1, evil.out);
		assert.match(evil.out, /contains paths outside/);
		assert.deepEqual(readdirSync(out), []);
		const good = await script(
			"backup-offsite.sh",
			fetchEnv,
			"fetch",
			stamp,
			out,
		);
		assert.equal(good.code, 0, good.out);
		assert.equal(good.stdout.trim(), join(out, stamp));
		assert.match(
			readFileSync(join(out, `${stamp}.ledger.tsv`), "utf8"),
			new RegExp(`^${erased}\\t`),
		);
	});

	await t.test("no gpg keyring or agent is left behind", async () => {
		assert.deepEqual(gpgHomes(), homesBefore);
		const agents = await run("pgrep", [
			"-f",
			"gpg-agent --homedir /tmp/backup-gpg-",
		]).catch((e) => e);
		assert.equal(agents.stdout.trim(), "", "gpg-agent left running");
	});
});

test("systemd units for the schedule are valid and documented", async (t) => {
	const units = "deploy/systemd";
	const env = readFileSync(join(units, "study-backup.env.example"), "utf8");
	const header = [
		readFileSync("deploy/backup.sh", "utf8"),
		readFileSync("deploy/backup-offsite.sh", "utf8"),
	]
		.join("\n")
		.split("\n")
		.filter((l) => l.startsWith("#"))
		.join("\n");
	for (const [, name] of env.matchAll(/^([A-Z0-9_]+)=/gm))
		assert.ok(header.includes(name), `${name} is not documented`);
	assert.doesNotMatch(env, /^[A-Z0-9_]*(SECRET|PASSPHRASE)[A-Z0-9_]*=.+$/m);
	const timer = readFileSync(join(units, "study-backup.timer"), "utf8");
	assert.match(timer, /^OnCalendar=\*-\*-\* 02:30:00 UTC$/m);
	assert.match(timer, /^Persistent=true$/m);
	const service = readFileSync(join(units, "study-backup.service"), "utf8");
	assert.match(service, /^ExecStart=\S+\/deploy\/backup-offsite\.sh run$/m);

	const which = await run("which", ["systemd-analyze"]).catch(() => null);
	if (!which) return t.skip("systemd-analyze is not installed");
	const tmp = mkdtempSync(join(tmpdir(), "units-"));
	t.after(() => rmSync(tmp, { recursive: true, force: true }));
	writeFileSync(
		join(tmp, "study-backup.service"),
		service.replace(
			/^ExecStart=\S+\/deploy\//m,
			`ExecStart=${process.cwd()}/deploy/`,
		),
	);
	writeFileSync(join(tmp, "study-backup.timer"), timer);
	const verify = await run("systemd-analyze", [
		"verify",
		join(tmp, "study-backup.service"),
		join(tmp, "study-backup.timer"),
	]).catch((e) => e);
	// systemd-analyze also reports problems in the host's own units; only ours count.
	const ours = `${verify.stdout ?? ""}${verify.stderr ?? ""}`
		.split("\n")
		.filter((l) => l.includes("study-backup"));
	assert.deepEqual(ours, []);
	assert.equal(verify.code ?? 0, 0, `${verify.stdout}${verify.stderr}`);
});
