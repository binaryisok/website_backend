import { failures, rejected } from "./metrics.js";
import { capacity, transaction } from "./admission.js";
import { fault } from "./errors.js";
import type { Pool } from "pg";
import { jobEvent } from "./analytics.js";

export type Worksheet = {
	kind: "worksheet";
	topic: string;
	question_count: number;
};

export type Work =
	| Worksheet
	| { kind: "evaluation"; script: string }
	| { kind: "pdf"; html: string };
type Job = {
	result?: object | null;
	id: string;
	kind: Work["kind"];
	status: "queued" | "running" | "succeeded" | "failed";
};

// Closed list, matching the CHECK in migrations/017_job_dead_letter.sql.
// Retryable reasons count towards the attempt limit; the others end the job
// on the first failure because a retry would get the same answer.
export const failureReasons = [
	"upstream_unavailable",
	"upstream_failed",
	"invalid_output",
	"internal_error",
	"lease_expired",
] as const;
export type FailureReason = (typeof failureReasons)[number];
// Every value jobs.failure_reason can hold: the worker reasons plus an admin
// cancel (migrations/019_admin_job_operations.sql).
export const jobFailureReasons = [...failureReasons, "cancelled"] as const;
export type JobFailureReason = (typeof jobFailureReasons)[number];
const retryable: ReadonlySet<FailureReason> = new Set([
	"upstream_unavailable",
	"internal_error",
	"lease_expired",
]);

export const defaultMaxAttempts = 3;
// Delay before attempt n+1 after n failures: 15 s, 60 s, 240 s, then 300 s.
export const retryDelay = { base: 15, factor: 4, max: 300 };

export function jobMaxAttempts(value?: string) {
	if (value === undefined || value === "") return defaultMaxAttempts;
	const attempts = Number(value);
	if (!/^\d+$/.test(value) || attempts < 1 || attempts > 20)
		throw new RangeError(
			"JOB_MAX_ATTEMPTS must be a whole number from 1 to 20",
		);
	return attempts;
}

// Analytics and notification rows for jobs in the "updated" CTE that have
// reached a terminal status.
const settled = (outcome: string) => `tracked AS (
            INSERT INTO analytics_events(account_id,name,subject_id,outcome)
            SELECT account_id,${jobEvent("kind")}||'.finished',id,${outcome} FROM updated
            WHERE ${jobEvent("kind")} IS NOT NULL
        ), notified AS (
            INSERT INTO notification_outbox(event,account_id,job_id,job_kind)
            SELECT 'job.'||${outcome},account_id,id,kind FROM updated
        )`;

export async function enqueue(
	pool: Pool,
	account: string,
	key: string,
	request: Work,
	requestId?: string,
	traceparent?: string,
) {
	const values = [account, key, request];
	return transaction(pool, async (db) => {
		const max = await capacity(db, account);
		const prior = await db.query<Job & { matches: boolean }>(
			"SELECT id,request->>'kind' AS kind,status,request=$3 AS matches FROM jobs WHERE account_id=$1 AND idempotency_key=$2",
			values,
		);
		if (prior.rowCount) {
			const { matches, ...job } = prior.rows[0];
			return matches ? job : undefined;
		}
		const recent = await db.query(
			"SELECT 1 FROM jobs WHERE account_id=$1 AND created_at>now()-interval '1 minute' LIMIT $2",
			[account, max * 10],
		);
		const active = await db.query(
			"SELECT 1 FROM jobs WHERE account_id=$1 AND request->>'kind'=$2 AND status IN ('queued','running') LIMIT $3",
			[account, request.kind, max],
		);
		if (recent.rowCount === max * 10 || active.rowCount === max) {
			rejected.inc();
			throw fault(429, "CONFLICT", "Job limit reached");
		}
		const inserted = await db.query<Job>(
			`WITH created AS (
            INSERT INTO jobs (account_id,idempotency_key,request)
            VALUES ($1,$2,$3)
            ON CONFLICT (account_id,idempotency_key) DO NOTHING
            RETURNING id,request->>'kind' AS kind,status
        ), scheduled AS (
            INSERT INTO job_queue(job_id,kind,request_id,traceparent) SELECT id,kind,$4,$5 FROM created
        ), tracked AS (
            INSERT INTO analytics_events(account_id,name,subject_id)
            SELECT $1,${jobEvent("kind")}||'.requested',id FROM created
            WHERE ${jobEvent("kind")} IS NOT NULL
        )
        SELECT * FROM created`,
			[...values, requestId, traceparent ?? null],
		);
		return inserted.rows[0];
	});
}

export async function lookup(pool: Pool, account: string, id: string) {
	const result = await pool.query<Job>(
		`SELECT id, request->>'kind' AS kind,status,result FROM jobs WHERE account_id=$1 AND id=$2`,
		[account, id],
	);
	return result.rows[0];
}

type Claim = {
	grading_id: string | null;
	account_id: string;
	request_id: string | null;
	traceparent: string | null;
	id: string;
	lease_id: string;
	request: Work;
};

export function validateLease(seconds: number) {
	if (!Number.isSafeInteger(seconds) || seconds < 1 || seconds > 3600) {
		throw new RangeError("Lease must be between 1 and 3600 whole seconds");
	}
	return seconds;
}

export async function claim(
	pool: Pool,
	seconds = 60,
	kinds: string[] = ["worksheet", "evaluation", "pdf"],
	maxAttempts = defaultMaxAttempts,
): Promise<Claim | undefined> {
	await deadLetterExpired(pool, maxAttempts);
	// A lease that expired without finish counts as a failed attempt.
	const result = await pool.query<Claim>(
		`WITH candidate AS (
            SELECT job_id FROM job_queue WHERE available_at<=now() AND kind=ANY($2::text[])
            AND (lease_id IS NULL OR failures+1<$3)
            ORDER BY available_at,job_id LIMIT 1 FOR UPDATE OF job_queue SKIP LOCKED
        ), leased AS (
            UPDATE job_queue SET lease_id=gen_random_uuid(),
                failures=failures+(job_queue.lease_id IS NOT NULL)::int,
                available_at=clock_timestamp()+make_interval(secs=>$1)
            FROM candidate WHERE job_queue.job_id=candidate.job_id
            RETURNING job_queue.job_id,lease_id,request_id,traceparent,grading_id
        )
        UPDATE jobs SET status='running' FROM leased WHERE jobs.id=leased.job_id
        RETURNING jobs.id,jobs.account_id,leased.lease_id,leased.request_id,leased.traceparent,leased.grading_id,jobs.request`,
		[validateLease(seconds), kinds, maxAttempts],
	);
	return result.rows[0];
}

// Dead-letter jobs whose expired lease is their last allowed attempt.
export async function deadLetterExpired(
	pool: Pool,
	maxAttempts = defaultMaxAttempts,
) {
	const result = await pool.query(
		`WITH expired AS (
            SELECT job_id,failures+1 AS failures FROM job_queue
            WHERE lease_id IS NOT NULL AND available_at<=clock_timestamp() AND failures+1>=$1
            ORDER BY available_at,job_id LIMIT 100 FOR UPDATE SKIP LOCKED
        ), removed AS (
            DELETE FROM job_queue USING expired WHERE job_queue.job_id=expired.job_id
            RETURNING job_queue.job_id,expired.failures
        ), updated AS (
            UPDATE jobs SET status='failed',result=NULL,failures=removed.failures,
                failure_reason='lease_expired'
            FROM removed WHERE jobs.id=removed.job_id
            RETURNING jobs.id,jobs.account_id,jobs.request->>'kind' AS kind
        ), ${settled("'failed'::text")}
        SELECT id FROM updated`,
		[maxAttempts],
	);
	failures.inc(result.rowCount ?? 0);
	return result.rowCount ?? 0;
}

// Record a failed attempt under a live lease. A retryable reason releases the
// job for another attempt after a backoff until maxAttempts attempts have
// failed; then, or at once for other reasons, the job leaves the queue as
// failed with the reason. Returns false when the lease was lost.
export async function fail(
	pool: Pool,
	claim: Claim,
	reason: FailureReason,
	maxAttempts = defaultMaxAttempts,
): Promise<"retried" | "failed" | false> {
	const result = await pool.query<{ dead: boolean }>(
		`WITH current AS (
            SELECT job_id,failures+1 AS failures,(NOT $4::boolean OR failures+1>=$3) AS dead
            FROM job_queue WHERE job_id=$1 AND lease_id=$2 AND available_at>clock_timestamp()
            FOR UPDATE
        ), retried AS (
            UPDATE job_queue SET failures=current.failures,lease_id=NULL,
                available_at=clock_timestamp()+make_interval(secs=>least($8::float8,$6::float8*power($7::float8,current.failures-1)))
            FROM current WHERE job_queue.job_id=current.job_id AND NOT current.dead
            RETURNING job_queue.job_id
        ), requeued AS (
            UPDATE jobs SET status='queued' FROM retried WHERE jobs.id=retried.job_id
        ), removed AS (
            DELETE FROM job_queue USING current
            WHERE job_queue.job_id=current.job_id AND current.dead
            RETURNING job_queue.job_id,current.failures
        ), updated AS (
            UPDATE jobs SET status='failed',result=NULL,failures=removed.failures,failure_reason=$5
            FROM removed WHERE jobs.id=removed.job_id
            RETURNING jobs.id,jobs.account_id,jobs.request->>'kind' AS kind
        ), ${settled("'failed'::text")}
        SELECT dead FROM current`,
		[
			claim.id,
			claim.lease_id,
			maxAttempts,
			retryable.has(reason),
			reason,
			retryDelay.base,
			retryDelay.factor,
			retryDelay.max,
		],
	);
	if (!result.rowCount) return false;
	if (!result.rows[0].dead) return "retried";
	failures.inc();
	return "failed";
}

export async function finish(
	pool: Pool,
	claim: Claim,
	status: "succeeded" | "failed",
	output?: object,
) {
	const result = await pool.query(
		`WITH completed AS (
            DELETE FROM job_queue
            WHERE job_id=$1 AND lease_id=$2 AND available_at>clock_timestamp()
            RETURNING job_id,failures
        ), updated AS (
            UPDATE jobs SET status=$3,result=$4,failures=completed.failures
            FROM completed WHERE jobs.id=completed.job_id
            RETURNING jobs.id,jobs.account_id,jobs.request->>'kind' AS kind
        ), ${settled("$3::text")}
        SELECT id FROM updated`,
		[claim.id, claim.lease_id, status, output],
	);
	if (status === "failed" && result.rowCount === 1) failures.inc();
	return result.rowCount === 1;
}

export async function checkpointGrading(
	pool: Pool,
	lease: Claim,
	remote: string,
	release = false,
) {
	const result = await pool.query(
		`UPDATE job_queue SET grading_id=$3,
 available_at=CASE WHEN $4 THEN clock_timestamp()+interval '1 second' ELSE available_at END,
 lease_id=CASE WHEN $4 THEN NULL ELSE lease_id END
 WHERE job_id=$1 AND lease_id=$2 AND available_at>clock_timestamp() AND kind='evaluation'
 AND (grading_id IS NULL OR grading_id=$3)`,
		[lease.id, lease.lease_id, remote, release],
	);
	if (!result.rowCount) throw Error("Lost grading lease");
}

// Admin job operations (ADM-2). Both are single statements that take the
// queue row before the job row, in the same order as claim and finish, so a
// concurrent worker either completes first or finds its lease gone.
type Operated = {
	id: string;
	account_id: string;
	kind: Work["kind"];
	previous_status: Job["status"];
	previous_failure_reason: JobFailureReason | null;
	failures: number;
};

// Requeue a failed job under the same job ID with a fresh attempt budget.
// Returns undefined unless the job was failed, so a repeated call changes
// nothing. The job does not count against the owner's admission limit check.
export async function requeue(
	pool: Pool,
	id: string,
	requestId: string,
	traceparent?: string,
): Promise<Operated | undefined> {
	const result = await pool.query<Operated>(
		`WITH previous AS (
            SELECT id,status,failures,failure_reason FROM jobs WHERE id=$1 FOR UPDATE
        ), reset AS (
            UPDATE jobs SET status='queued',result=NULL,failures=0,failure_reason=NULL
            FROM previous WHERE jobs.id=previous.id AND jobs.status='failed'
            RETURNING jobs.id,jobs.account_id,jobs.request->>'kind' AS kind,
                previous.status AS previous_status,previous.failure_reason AS previous_failure_reason,
                previous.failures
        ), scheduled AS (
            INSERT INTO job_queue(job_id,kind,request_id,traceparent)
            SELECT id,kind,$2,$3 FROM reset
        )
        SELECT * FROM reset`,
		[id, requestId, traceparent ?? null],
	);
	return result.rows[0];
}

// Cancel a queued or running job: its queue row and any lease go, and it ends
// as failed with failure_reason cancelled, which frees the admission slot. A
// worker still holding the lease can no longer fail, finish or checkpoint it.
// One statement for both cancels. The queue rows are taken before the job
// rows, the same order as claim and finish.
const cancelled = (match: string) => `WITH removed AS (
            DELETE FROM job_queue USING jobs
            WHERE ${match} AND jobs.id=job_queue.job_id AND jobs.status IN ('queued','running')
            RETURNING job_queue.job_id,job_queue.failures,jobs.status AS previous_status
        ), updated AS (
            UPDATE jobs SET status='failed',result=NULL,failures=removed.failures,failure_reason='cancelled'
            FROM removed WHERE jobs.id=removed.job_id
            RETURNING jobs.id,jobs.account_id,jobs.request->>'kind' AS kind,
                removed.previous_status,NULL::text AS previous_failure_reason,removed.failures
        ), ${settled("'failed'::text")}
        SELECT * FROM updated`;

export async function cancel(
	pool: Pool,
	id: string,
): Promise<Operated | undefined> {
	const result = await pool.query<Operated>(cancelled("job_queue.job_id=$1"), [
		id,
	]);
	return result.rows[0];
}

// Cancel every queued or running job of one account in one statement, as
// cancel does for one job. The account row is locked first, as enqueue does,
// so no job is admitted while the cancel runs. Returns undefined when the
// account does not exist, otherwise the cancelled jobs (possibly none).
export async function cancelAccount(
	pool: Pool,
	account: string,
): Promise<Operated[] | undefined> {
	return transaction(pool, async (db) => {
		const owner = await db.query(
			"SELECT 1 FROM accounts WHERE id=$1 FOR NO KEY UPDATE",
			[account],
		);
		if (!owner.rowCount) return undefined;
		const result = await db.query<Operated>(cancelled("jobs.account_id=$1"), [
			account,
		]);
		return result.rows;
	});
}
