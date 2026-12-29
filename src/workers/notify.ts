import type { Pool } from "pg";
import { sign, type Service } from "../clients/services.js";
import { notificationFailures, notificationsDelivered } from "../metrics.js";

// Keep in step with the CHECK constraint in migrations/012_notifications.sql
// and the enum in contracts/notifications/event.json.
export const notificationEvents = [
	"account.registered",
	"account.deletion_requested",
	"account.restored",
	"account.deleted",
	"job.succeeded",
	"job.failed",
] as const;
export const notificationPath = "/internal/v1/notifications";
// Twelve attempts with capped exponential backoff span about three hours.
export const maxAttempts = 12;
const leaseSeconds = 30;
const timeoutMs = 10000;

export function notifyService(url?: string, secret?: string) {
	if (!url && !secret) return;
	if (!url || !secret)
		throw Error("NOTIFY_URL and NOTIFY_HMAC_SECRET required together");
	if (!/^https?:$/.test(new URL(url).protocol))
		throw Error("NOTIFY_URL must be an http or https URL");
	if (Buffer.byteLength(secret) < 32)
		throw Error("NOTIFY_HMAC_SECRET must be at least 32 bytes");
	return { url, secret } satisfies Service;
}

// Seconds to wait after a failed attempt.
export function backoff(attempts: number) {
	return Math.min(2 ** attempts, 3600);
}

type Row = {
	id: string;
	event: (typeof notificationEvents)[number];
	account_id: string;
	job_id: string | null;
	job_kind: string | null;
	created_at: Date;
	attempts: number;
	lease_id: string;
};

export function payload(row: Row) {
	return {
		id: row.id,
		type: row.event,
		occurred_at: row.created_at.toISOString(),
		account_id: row.account_id,
		...(row.job_id ? { job: { id: row.job_id, kind: row.job_kind } } : {}),
	};
}

async function post(service: Service, body: string, id: string) {
	const response = await fetch(new URL(notificationPath, service.url), {
		method: "POST",
		body,
		redirect: "error",
		signal: AbortSignal.timeout(timeoutMs),
		headers: {
			"content-type": "application/json",
			"idempotency-key": id,
			"x-request-id": id,
			...sign(service.secret, "POST", notificationPath, body),
		},
	});
	await response.body?.cancel();
	return response.ok;
}

// Lease one due row, POST it and delete it on 2xx. Any other outcome
// schedules a retry; the last allowed attempt moves the row to dead letters.
export async function deliverOne(pool: Pool, service: Service) {
	const {
		rows: [row],
	} = await pool.query<Row>(
		`WITH candidate AS (
 SELECT id FROM notification_outbox WHERE dead_at IS NULL AND available_at<=clock_timestamp()
 ORDER BY available_at,id LIMIT 1 FOR UPDATE SKIP LOCKED
)
UPDATE notification_outbox o SET lease_id=gen_random_uuid(),attempts=o.attempts+1,
 available_at=clock_timestamp()+make_interval(secs=>$1)
FROM candidate WHERE o.id=candidate.id
RETURNING o.id,o.event,o.account_id,o.job_id,o.job_kind,o.created_at,o.attempts,o.lease_id`,
		[leaseSeconds],
	);
	if (!row) return false;
	const start = performance.now();
	let status: string;
	let delivered = false;
	try {
		delivered = await post(service, JSON.stringify(payload(row)), row.id);
	} catch {
		/* Never log receiver diagnostics. */
	}
	if (delivered) {
		const removed = await pool.query(
			"DELETE FROM notification_outbox WHERE id=$1 AND lease_id=$2",
			[row.id, row.lease_id],
		);
		notificationsDelivered.inc();
		status = removed.rowCount ? "delivered" : "lease_lost";
	} else {
		notificationFailures.inc();
		const dead = row.attempts >= maxAttempts;
		const updated = await pool.query(
			`UPDATE notification_outbox SET lease_id=NULL,
 available_at=clock_timestamp()+make_interval(secs=>$3),
 dead_at=CASE WHEN $4 THEN clock_timestamp() END
 WHERE id=$1 AND lease_id=$2`,
			[row.id, row.lease_id, backoff(row.attempts), dead],
		);
		status = !updated.rowCount ? "lease_lost" : dead ? "dead" : "retry";
	}
	console.info(
		JSON.stringify({
			request_id: row.id,
			account_id: row.account_id,
			route: "notify",
			status,
			duration_ms: performance.now() - start,
		}),
	);
	return true;
}

export function notifier(pool: Pool, service: Service) {
	let stopped = false;
	let timer: NodeJS.Timeout;
	let running: Promise<void>;
	function run() {
		running = deliverOne(pool, service)
			.catch(() => {
				if (!stopped)
					console.error(JSON.stringify({ event: "notify.poll_error" }));
				return false;
			})
			.then((busy) => {
				if (!stopped) timer = setTimeout(run, busy ? 0 : 1000);
			});
	}
	run();
	return async () => {
		stopped = true;
		clearTimeout(timer);
		await running;
	};
}
