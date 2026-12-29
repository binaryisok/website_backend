import { readdir, readFile } from "node:fs/promises";
import type { Pool } from "pg";

export async function migrationFiles() {
	return (await readdir("migrations"))
		.filter((name) => name.endsWith(".sql"))
		.sort();
}

export async function migrate(pool: Pool) {
	const db = await pool.connect();
	try {
		await db.query("BEGIN");
		// Only one migration job may update the schema at a time.
		await db.query(
			"SELECT pg_advisory_xact_lock(hashtext('website_backend.migrations'))",
		);
		await db.query(
			"CREATE TABLE IF NOT EXISTS migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())",
		);
		const files = await migrationFiles();
		for (const file of files) {
			const applied = await db.query("SELECT 1 FROM migrations WHERE name=$1", [
				file,
			]);
			if (applied.rowCount) continue;
			await db.query(await readFile(`migrations/${file}`, "utf8"));
			await db.query("INSERT INTO migrations(name) VALUES ($1)", [file]);
		}
		await db.query("COMMIT");
	} catch (error) {
		await db.query("ROLLBACK");
		throw error;
	} finally {
		db.release();
	}
}
