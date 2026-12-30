import type { Pool, PoolClient } from "pg";
import { transaction } from "./admission.js";

// Account erasure shared by the 30-day purge and the post-restore replay
// (BAK-1). The ledger stores sha256(account_id || ERASURE_PEPPER) so a
// restored database cannot bring back an account that was already purged.

export function erasurePepper(value = process.env.ERASURE_PEPPER) {
	if (value === undefined || value === "") return "";
	if (value.length < 32)
		throw Error("ERASURE_PEPPER must be at least 32 characters");
	return value;
}

const hash = (pepper: string) =>
	`sha256(convert_to(id::text || ${pepper}, 'UTF8'))`;

// Deletes every row that belongs to the account, then the account. Returns
// the number of rows removed.
export async function eraseAccount(db: PoolClient, id: string) {
	let count = 0;
	for (const sql of [
		"DELETE FROM job_queue WHERE job_id IN (SELECT id FROM jobs WHERE account_id=$1)",
		"DELETE FROM tutor_events WHERE conversation_id IN (SELECT id FROM tutor_conversations WHERE account_id=$1)",
		...[
			"sessions",
			"analytics_events",
			"notification_outbox",
			"email_tokens",
			"account_exports",
			"jobs",
			"tutor_usage",
			"tutor_turns",
			"tutor_conversations",
		].map((table) => `DELETE FROM ${table} WHERE account_id=$1`),
		"DELETE FROM accounts WHERE id=$1",
	]) {
		const result = await db.query(sql, [id]);
		count += result.rowCount ?? 0;
	}
	return count;
}

export async function recordErasure(
	db: PoolClient,
	id: string,
	pepper: string,
) {
	await db.query(
		`INSERT INTO erasure_ledger(account_hash,erased_at)
 SELECT ${hash("$2")},now() FROM (SELECT $1::uuid AS id) a
 ON CONFLICT (account_hash) DO NOTHING`,
		[id, pepper],
	);
}

const LINE = /^[0-9a-f]{64}\t\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$/;

// Parses a ledger export (deploy/backup.sh ledger): one "hex hash<TAB>UTC
// timestamp" per line. Any malformed line rejects the whole file.
export function parseLedger(text: string) {
	const lines = text.split("\n");
	if (lines.at(-1) === "") lines.pop();
	return lines.map((line, i) => {
		if (!LINE.test(line))
			throw Error(`erasure ledger line ${i + 1} is malformed`);
		const [account_hash, erased_at] = line.split("\t");
		return { account_hash, erased_at };
	});
}

export async function importLedger(
	pool: Pool,
	entries: { account_hash: string; erased_at: string }[],
) {
	if (!entries.length) return 0;
	const result = await pool.query(
		`INSERT INTO erasure_ledger(account_hash,erased_at)
 SELECT decode(h,'hex'),t FROM unnest($1::text[],$2::timestamptz[]) AS l(h,t)
 ON CONFLICT (account_hash) DO NOTHING`,
		[entries.map((e) => e.account_hash), entries.map((e) => e.erased_at)],
	);
	return result.rowCount ?? 0;
}

// Erases every account listed in the ledger. Hashes written before a pepper
// was configured are unpeppered, so both forms are matched. Safe to repeat.
export async function replayErasures(pool: Pool, pepper = erasurePepper()) {
	return transaction(pool, async (db) => {
		const { rows } = await db.query(
			`SELECT id FROM accounts WHERE EXISTS (SELECT 1 FROM erasure_ledger
 WHERE account_hash=${hash("$1")} OR account_hash=${hash("''")})
 ORDER BY id FOR UPDATE`,
			[pepper],
		);
		let removed = 0;
		for (const { id } of rows) removed += await eraseAccount(db, id);
		return { accounts: rows.length, rows_removed: removed };
	});
}
