import { artifactsPurged } from "../metrics.js";
import type { Pool } from "pg";
import { transaction } from "../admission.js";
import { purposes } from "../email-tokens.js";

export function retentionDays(value = "90") {
	if (!/^[1-9]\d{0,5}$/.test(value))
		throw Error("RETENTION_DAYS must be a positive whole number up to 999999");
	return Number(value);
}

// A single transaction commits the deletes and content-free audit together.
// Daily scheduling survives process restarts and multiple API replicas.
export async function purgeArtifacts(
	pool: Pool,
	days = retentionDays(process.env.RETENTION_DAYS),
	daily = false,
) {
	const removed = await transaction(pool, async (db) => {
		await db.query(
			"SELECT pg_advisory_xact_lock(hashtext('website_backend.retention'))",
		);
		if (
			daily &&
			(
				await db.query(
					"SELECT 1 FROM retention_audit WHERE completed_at>now()-interval '24 hours' LIMIT 1",
				)
			).rowCount
		)
			return;
		const {
			rows: [{ counts }],
		} = await db.query(
			`
 WITH expired_jobs AS (
   DELETE FROM jobs WHERE created_at<now()-make_interval(days=>$1)
   RETURNING request->>'kind' AS kind
 ), expired_media AS (
   DELETE FROM tutor_events WHERE created_at<now()-make_interval(days=>$1)
     AND response->>'type' IN ('audio','audio_chunk','transcript')
   RETURNING response->>'type' AS kind
 ), expired_analytics AS (
   DELETE FROM analytics_events WHERE created_at<now()-make_interval(days=>$1)
   RETURNING 'analytics_event' AS kind
 ), expired_notifications AS (
   DELETE FROM notification_outbox WHERE created_at<now()-make_interval(days=>$1)
   RETURNING 'notification' AS kind
 ), expired_tokens AS (
   DELETE FROM email_tokens WHERE expires_at<now()
   RETURNING 'email_token' AS kind
 ), expired_exports AS (
   DELETE FROM account_exports WHERE expires_at<now()
   RETURNING 'account_export' AS kind
 ), expired_email_changes AS (
   UPDATE accounts SET pending_email=NULL,pending_email_requested_at=NULL
   WHERE pending_email_requested_at<now()-make_interval(secs=>$2)
   RETURNING 'pending_email' AS kind
 ), totals AS (
   SELECT kind,count(*) AS removed FROM (
     SELECT kind FROM expired_jobs UNION ALL SELECT kind FROM expired_media
     UNION ALL SELECT kind FROM expired_analytics
     UNION ALL SELECT kind FROM expired_notifications
     UNION ALL SELECT kind FROM expired_tokens
     UNION ALL SELECT kind FROM expired_exports
     UNION ALL SELECT kind FROM expired_email_changes
   ) deleted GROUP BY kind
 )
 INSERT INTO retention_audit(retention_days,counts)
 SELECT $1,COALESCE(jsonb_object_agg(kind,removed),'{}'::jsonb) FROM totals RETURNING counts
 `,
			[retentionDays(String(days)), purposes.email_change.ttlSeconds],
		);
		return counts as Record<string, number>;
	});
	if (removed)
		for (const count of Object.values(removed)) artifactsPurged.inc(count);
	return removed;
}
