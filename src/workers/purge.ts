import { randomUUID } from "node:crypto";
import { accountsPurged } from "../metrics.js";
import { purgeArtifacts, retentionDays } from "./retention.js";
import type { Pool } from "pg";
import { transaction } from "../admission.js";
import { audit } from "../audit.js";

// One locked account per transaction. All current artifacts (including PDF
// bytes) live in PostgreSQL, so there are no external object keys to remove.
// The account.purged audit line is written only after the erasure commits.
export async function purgeAccount(
	pool: Pool,
	requestId: string = randomUUID(),
) {
	const removed = await transaction(pool, async (db) => {
		const {
			rows: [account],
		} = await db.query(`SELECT id FROM accounts WHERE pending_deletion
 AND deletion_requested_at <= now()-interval '30 days'
 ORDER BY deletion_requested_at LIMIT 1 FOR UPDATE SKIP LOCKED`);
		if (!account) return null;
		let count = 0;
		for (const sql of [
			"DELETE FROM job_queue WHERE job_id IN (SELECT id FROM jobs WHERE account_id=$1)",
			"DELETE FROM tutor_events WHERE conversation_id IN (SELECT id FROM tutor_conversations WHERE account_id=$1)",
			...[
				"sessions",
				"analytics_events",
				"notification_outbox",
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
		// Emitted after erasure; it carries only the deleted account's UUID.
		await db.query(
			"INSERT INTO notification_outbox(event,account_id) VALUES('account.deleted',$1)",
			[account.id],
		);
		await db.query(
			"INSERT INTO deletion_audit(rows_removed,objects_removed) VALUES($1,0)",
			[count],
		);
		return { id: account.id as string, count };
	});
	if (!removed) return false;
	accountsPurged.inc();
	audit({
		event: "account.purged",
		outcome: "succeeded",
		request_id: requestId,
		actor_type: "system",
		actor_id: null,
		target_account_id: removed.id,
		method: null,
		route: "purge",
		details: { rows_removed: removed.count },
	});
	return true;
}

export function startPurge(pool: Pool) {
	const days = retentionDays(process.env.RETENTION_DAYS);
	let stopped = false;
	let timer: NodeJS.Timeout;
	let running: Promise<void>;
	function run() {
		running = (async () => {
			const requestId = randomUUID();
			const started = performance.now();
			let status = "succeeded";
			try {
				while (!stopped && (await purgeAccount(pool, requestId))) {}
			} catch {
				status = "failed";
			}
			if (!stopped) {
				try {
					await purgeArtifacts(pool, days, true);
				} catch {
					status = "failed";
				}
			}
			console.info(
				JSON.stringify({
					request_id: requestId,
					account_id: null,
					route: "purge",
					status,
					duration_ms: performance.now() - started,
				}),
			);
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
