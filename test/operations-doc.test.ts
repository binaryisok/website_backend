// Checks docs/operations.md against what it describes: the links, the backup
// subcommands, the backup schedule and retention, the release Compose file and
// the replica override, the per-process limits quoted in the scaling table,
// the SQL it tells an operator to run, and the rollback rule that an older
// image is ready on a newer schema.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { Pool } from "pg";
import { parse } from "yaml";
import { buildApp } from "../src/app.js";
import { migrate } from "../src/db.js";

const docPath = "docs/operations.md";
const doc = readFileSync(docPath, "utf8");
const read = (path: string) => readFileSync(path, "utf8");
const blocks = (lang: string) =>
	Array.from(
		doc.matchAll(new RegExp(`\`\`\`${lang}\\n([\\s\\S]*?)\`\`\``, "g")),
		(m) => m[1],
	);
const section = (heading: string) => {
	const start = doc.indexOf(`\n${heading}\n`);
	assert(start >= 0, `${heading} is present`);
	const next = doc.slice(start + heading.length + 2).search(/\n#{2,3} /);
	return doc.slice(
		start,
		next < 0 ? undefined : start + heading.length + 2 + next,
	);
};

// GitHub heading anchors: lowercase, punctuation dropped, spaces to hyphens.
const anchor = (heading: string) =>
	heading
		.toLowerCase()
		.replace(/[^\p{L}\p{N} -]/gu, "")
		.replace(/ /g, "-");
const anchors = (text: string) =>
	new Set(
		Array.from(text.matchAll(/^#{1,6} (.+)$/gm), (m) => anchor(m[1].trim())),
	);

test("every link resolves to a file and heading", () => {
	const links = Array.from(doc.matchAll(/\]\(([^)\s]+)\)/g), (m) => m[1]);
	assert(links.length >= 15, `found ${links.length} links`);
	for (const link of links) {
		if (/^https?:/.test(link)) continue;
		const [file, hash] = link.split("#");
		const path = file ? join(dirname(docPath), file) : docPath;
		assert(existsSync(path), `${link}: ${path} exists`);
		if (hash) assert(anchors(read(path)).has(hash), `${link}: #${hash}`);
	}
});

test("the backup subcommands it runs exist", () => {
	for (const script of ["backup.sh", "backup-offsite.sh"]) {
		const dispatched = new Set(
			Array.from(
				read(`deploy/${script}`).matchAll(/^ {2}([a-z]+)\) /gm),
				(m) => m[1],
			),
		);
		const used = Array.from(
			doc.matchAll(
				new RegExp(`deploy/${script.replace(".", "\\.")} ([a-z]+)`, "g"),
			),
			(m) => m[1],
		);
		assert(used.length >= 2, `${script} is used`);
		for (const name of used) assert(dispatched.has(name), `${script} ${name}`);
	}
});

test("the cadence table matches the systemd units and retention defaults", () => {
	const timer = read("deploy/systemd/study-backup.timer");
	const service = read("deploy/systemd/study-backup.service");
	const env = read("deploy/systemd/study-backup.env.example");
	assert.match(timer, /^OnCalendar=\*-\*-\* 02:30:00 UTC$/m);
	assert.match(timer, /^RandomizedDelaySec=15min$/m);
	assert.match(timer, /^Persistent=true$/m);
	assert.match(env, /^BACKUP_RETENTION_DAYS=29$/m);
	assert.match(env, /^BACKUP_LOCAL_RETENTION_DAYS=7$/m);
	const nightly = doc.match(/^\| Backup set, erasure ledger.+$/m)?.[0] ?? "";
	for (const fact of [
		"02:30 UTC",
		"15 minutes",
		"after boot",
		"`deploy/backup-offsite.sh run`",
		"29 days",
		"7 days",
	])
		assert(nightly.includes(fact), `nightly row says ${fact}`);
	assert.match(
		service,
		/^ExecStart=\/srv\/website_backend\/deploy\/backup-offsite\.sh run$/m,
	);
	// as_backup runs commands with the unit's user, groups, environment and directory.
	const asBackup = blocks("sh").find((b) => b.includes("function as_backup"));
	assert(asBackup, "as_backup is defined");
	for (const [key, value] of [
		["User", "study-backup"],
		["Group", "study-backup"],
		["SupplementaryGroups", "docker"],
		["EnvironmentFile", "/etc/study-backup/backup.env"],
		["WorkingDirectory", "/srv/backups/study"],
	]) {
		assert.match(service, new RegExp(`^${key}=${value}$`, "m"));
		const flag =
			key === "User" ? "--uid=" : key === "Group" ? "--gid=" : `-p ${key}=`;
		assert(asBackup.includes(flag + value), `as_backup sets ${key}`);
	}
	// The release stack's environment lines use only documented variables.
	const configured = section("### Configure the schedule for this stack");
	const lines = blocks("sh")
		.find((b) => b.startsWith("PG_CONTAINER="))
		?.trim()
		.split("\n");
	assert(lines && configured.includes(lines[0]));
	const backupSh = read("deploy/backup.sh");
	for (const line of lines) {
		const name = line.split("=")[0];
		assert(
			env.includes(`\n${name}=`) || backupSh.includes(`#   ${name} `),
			name,
		);
	}
	assert(lines.includes("PG_CONTAINER=deploy-db-1"));
});

test("the release Compose file and the replica override match the text", () => {
	const compose = parse(read("deploy/docker-compose.yml"));
	assert.deepEqual(Object.keys(compose.services), ["db", "migrate", "api"]);
	const api = compose.services.api;
	// One fixed host port is why --scale fails and replicas are services.
	assert.deepEqual(api.ports, [`127.0.0.1:\${PORT:-3000}:3000`]);
	assert.equal(api.stop_grace_period, "4m");
	assert.equal(
		api.depends_on.migrate.condition,
		"service_completed_successfully",
	);
	assert(doc.includes("4-minute"));
	assert.match(
		doc,
		/Bind for 127\.0\.0\.1:3000 failed: port is already allocated/,
	);

	const override = blocks("yaml");
	assert.equal(override.length, 1);
	assert.match(override[0], /ports: !override\n/);
	const replica = parse(override[0].replace("!override", "")).services["api-2"];
	assert.deepEqual(replica.extends, {
		file: "/srv/website_backend/deploy/docker-compose.yml",
		service: "api",
	});
	assert.deepEqual(replica.ports, [`127.0.0.1:\${API_2_PORT:?required}:3000`]);
	assert(doc.includes("-f /etc/study/api-replicas.yml"));
});

test("the scaling table quotes the code's per-process values", () => {
	const server = read("src/server.ts");
	const pool = server.slice(
		server.indexOf("new Pool({"),
		server.indexOf("});", server.indexOf("new Pool({")),
	);
	assert(!/\bmax\s*:/.test(pool), "pool keeps the pg default of 10");
	const probe = new Pool() as Pool & { options: { max: number } };
	assert.equal(probe.options.max, 10);
	assert.match(
		read("src/admission.ts"),
		/export function passwordBudget\(limit = 100\)/,
	);
	assert.match(read("src/app.ts"), /const allowed = passwordBudget\(\);/);
	assert.match(
		read("src/workers/jobs.ts"),
		/setTimeout\(run, busy \? 0 : 500\)/,
	);
	for (const file of [
		"src/queue.ts",
		"src/workers/notify.ts",
		"src/workers/purge.ts",
	])
		assert.match(read(file), /FOR UPDATE (OF \w+ )?SKIP LOCKED/, file);
	assert.match(read("src/workers/retention.ts"), /pg_advisory_xact_lock/);
	const table = section("### What one replica does");
	for (const fact of [
		"Up to 10",
		"100 per minute per peer",
		"500 ms",
		"`/v1/tutor/ws`",
	])
		assert(table.includes(fact), fact);
});

test("the SQL it gives runs read-only against the migrated schema", async (t) => {
	const queries = Array.from(
		doc.matchAll(/psql -U postgres -Atc (?:"([^"]+)"|'([^']+)')/g),
		(m) => m[1] ?? m[2],
	);
	assert(queries.length >= 3, `found ${queries.length} queries`);
	const pool = new Pool({ connectionString: process.env.DATABASE_URL });
	t.after(() => pool.end());
	await migrate(pool);
	for (const sql of queries) {
		assert.match(sql, /^(SELECT|SHOW) /, "operations queries only read");
		const db = await pool.connect();
		try {
			await db.query("BEGIN READ ONLY");
			await db.query(sql);
		} finally {
			await db.query("ROLLBACK");
			db.release();
		}
	}
});

test("an older image is ready on a schema with newer migrations", async (t) => {
	const pool = new Pool({ connectionString: process.env.DATABASE_URL });
	const app = buildApp({ pool, secret: randomBytes(32).toString("hex") });
	const future = `999_operations_doc_${randomBytes(4).toString("hex")}.sql`;
	t.after(async () => {
		await pool.query("DELETE FROM migrations WHERE name=$1", [future]);
		await app.close();
		await pool.end();
	});
	await migrate(pool);
	await pool.query("INSERT INTO migrations(name) VALUES ($1)", [future]);
	const res = await app.inject("/v1/ready");
	assert.equal(res.statusCode, 200);
	assert.deepEqual(res.json(), { status: "ok" });
	// Running the old image's migrate job again changes nothing.
	await migrate(pool);
	const { rows } = await pool.query("SELECT 1 FROM migrations WHERE name=$1", [
		future,
	]);
	assert.equal(rows.length, 1);
});
