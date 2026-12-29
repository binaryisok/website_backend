import type { Pool } from "pg";
import { sign, type Service } from "../clients/services.js";
import { notificationFailures, notificationsDelivered } from "../metrics.js";

// Receiver events. Keep in step with the CHECK constraint in
// migrations/016_account_self_service.sql (which also lists the email events
// of src/workers/mail.ts) and the enum in contracts/notifications/event.json.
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

export type Row = {
	id: string;
	event: string;
	account_id: string;
	job_id: string | null;
	job_kind: string | null;
	created_at: Date;
	attempts: number;
	lease_id: string;
};
// "delivered" and the drop reasons delete the row; "failed" retries it.
export type Outcome =
	"delivered" | "failed" | "expired" | "suppressed" | "unchanged";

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

// Lease one due row whose event is in events and hand it to send. Delivered
// and dropped rows are deleted; a failure schedules a retry, and the last
// allowed attempt moves the row to dead letters. Each row is leased by one
// consumer at a time, so concurrent workers never handle it twice.
export async function drainOne(
	pool: Pool,
	route: string,
	events: readonly string[],
	send: (row: Row) => Promise<Outcome>,
) {
	const {
		rows: [row],
	} = await pool.query<Row>(
		`WITH candidate AS (
 SELECT id FROM notification_outbox WHERE dead_at IS NULL AND available_at<=clock_timestamp()
 AND event=ANY($2::text[])
 ORDER BY available_at,id LIMIT 1 FOR UPDATE SKIP LOCKED
)
UPDATE notification_outbox o SET lease_id=gen_random_uuid(),attempts=o.attempts+1,
 available_at=clock_timestamp()+make_interval(secs=>$1)
FROM candidate WHERE o.id=candidate.id
RETURNING o.id,o.event,o.account_id,o.job_id,o.job_kind,o.created_at,o.attempts,o.lease_id`,
		[leaseSeconds, events],
	);
	if (!row) return false;
	const start = performance.now();
	let status: string;
	let outcome: Outcome = "failed";
	try {
		outcome = await send(row);
	} catch {
		/* Never log receiver or provider diagnostics. */
	}
	if (outcome !== "failed") {
		const removed = await pool.query(
			"DELETE FROM notification_outbox WHERE id=$1 AND lease_id=$2",
			[row.id, row.lease_id],
		);
		status = removed.rowCount ? outcome : "lease_lost";
	} else {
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
			route,
			status,
			duration_ms: performance.now() - start,
		}),
	);
	return true;
}

// POSTs one receiver event. Email events are never sent to the receiver.
export function deliverOne(pool: Pool, service: Service) {
	return drainOne(pool, "notify", notificationEvents, async (row) => {
		const delivered = await post(
			service,
			JSON.stringify(payload(row)),
			row.id,
		).catch(() => false);
		(delivered ? notificationsDelivered : notificationFailures).inc();
		return delivered ? "delivered" : "failed";
	});
}

// Runs step until stopped, immediately again while it finds work.
export function poll(step: () => Promise<boolean>, errorEvent: string) {
	let stopped = false;
	let timer: NodeJS.Timeout;
	let running: Promise<void>;
	function run() {
		running = step()
			.catch(() => {
				if (!stopped) console.error(JSON.stringify({ event: errorEvent }));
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

export function notifier(pool: Pool, service: Service) {
	return poll(() => deliverOne(pool, service), "notify.poll_error");
}
