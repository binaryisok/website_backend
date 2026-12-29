import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import { migrate } from "./db.js";
import {
	erasurePepper,
	importLedger,
	parseLedger,
	replayErasures,
} from "./erasure.js";

// node dist/src/migrate.js [LEDGER_FILE...]
// Applies migrations, merges any erasure ledger exports (deploy/backup.sh
// ledger) and erases every account the ledger lists, before the API starts.
const connectionString = process.env.DATABASE_URL;
if (!connectionString) throw Error("DATABASE_URL required");
const pepper = erasurePepper();
const files = process.argv.slice(2);
const entries = [];
for (const file of files)
	entries.push(...parseLedger(await readFile(file, "utf8")));
const pool = new Pool({ connectionString });
try {
	await migrate(pool);
	const imported = await importLedger(pool, entries);
	const replayed = await replayErasures(pool, pepper);
	console.info(
		JSON.stringify({
			event: "erasure.replayed",
			ledger_files: files.length,
			ledger_imported: imported,
			peppered: pepper !== "",
			...replayed,
		}),
	);
} finally {
	await pool.end();
}
