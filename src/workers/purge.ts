import { accountsPurged } from "../metrics.js";
import { purgeArtifacts, retentionDays } from "./retention.js";
import type { Pool } from "pg";
import { transaction } from "../admission.js";

// One locked account per transaction. All current artifacts (including PDF
// bytes) live in PostgreSQL, so there are no external object keys to remove.
export async function purgeAccount(pool: Pool) {
	const removed = await transaction(pool, async (db) => {
		const {
			rows: [account],
		} = await db.query(`SELECT id FROM accounts WHERE pending_deletion
 AND deletion_requested_at <= now()-interval '30 days'
 ORDER BY deletion_requested_at LIMIT 1 FOR UPDATE SKIP LOCKED`);
		if (!account) return false;
		let count = 0;
		for (const sql of [
			"DELETE FROM job_queue WHERE job_id IN (SELECT id FROM jobs WHERE account_id=$1)",
			"DELETE FROM tutor_events WHERE conversation_id IN (SELECT id FROM tutor_conversations WHERE account_id=$1)",
			...[
				"sessions",
				"jobs",
				"tutor_usage",
				"tutor_turns",
				"tutor_conversations",
			].map((table) => `DELETE FROM ${table} WHERE account_id=$1`),
			"DELETE FROM accounts WHERE id=$1",
		]) {
			const result = await db.query(sql, [account.id]);
			count += result.rowCount ?? 0;
		}
		await db.query(
			"INSERT INTO deletion_audit(rows_removed,objects_removed) VALUES($1,0)",
			[count],
		);
		return true;
	});
	if (removed) accountsPurged.inc();
	return removed;
}

export function startPurge(pool: Pool) {
	const days = retentionDays(process.env.RETENTION_DAYS);
	let stopped = false;
	let timer: NodeJS.Timeout;
	let running: Promise<void>;
	function run() {
		running = (async () => {
			try {
				while (!stopped && (await purgeAccount(pool))) {}
			} catch {
				console.error("Account purge failed. Retrying next cycle.");
			}
			if (!stopped) {
				try {
					await purgeArtifacts(pool, days, true);
				} catch {
					console.error("Retention purge failed. Retrying next cycle.");
				}
			}
			if (!stopped) timer = setTimeout(run, 60000);
		})();
	}
	run();
	return async () => {
		stopped = true;
		clearTimeout(timer);
		await running;
	};
}
