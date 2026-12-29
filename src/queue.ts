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

export async function enqueue(
	pool: Pool,
	account: string,
	key: string,
	request: Work,
	requestId?: string,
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
            INSERT INTO job_queue(job_id,kind,request_id) SELECT id,kind,$4 FROM created
        ), tracked AS (
            INSERT INTO analytics_events(account_id,name,subject_id)
            SELECT $1,${jobEvent("kind")}||'.requested',id FROM created
            WHERE ${jobEvent("kind")} IS NOT NULL
        )
        SELECT * FROM created`,
			[...values, requestId],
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
): Promise<Claim | undefined> {
	const result = await pool.query<Claim>(
		`WITH candidate AS (
            SELECT job_id FROM job_queue WHERE available_at<=now() AND kind=ANY($2::text[])
            ORDER BY available_at,job_id LIMIT 1 FOR UPDATE OF job_queue SKIP LOCKED
        ), leased AS (
            UPDATE job_queue SET lease_id=gen_random_uuid(),
                available_at=clock_timestamp()+make_interval(secs=>$1)
            FROM candidate WHERE job_queue.job_id=candidate.job_id
            RETURNING job_queue.job_id,lease_id,request_id,grading_id
        )
        UPDATE jobs SET status='running' FROM leased WHERE jobs.id=leased.job_id
        RETURNING jobs.id,jobs.account_id,leased.lease_id,leased.request_id,leased.grading_id,jobs.request`,
		[validateLease(seconds), kinds],
	);
	return result.rows[0];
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
            RETURNING job_id
        ), updated AS (
            UPDATE jobs SET status=$3,result=$4 FROM completed WHERE jobs.id=completed.job_id
            RETURNING jobs.id,jobs.account_id,jobs.request->>'kind' AS kind
        ), tracked AS (
            INSERT INTO analytics_events(account_id,name,subject_id,outcome)
            SELECT account_id,${jobEvent("kind")}||'.finished',id,$3::text FROM updated
            WHERE ${jobEvent("kind")} IS NOT NULL
        ), notified AS (
            INSERT INTO notification_outbox(event,account_id,job_id,job_kind)
            SELECT 'job.'||$3::text,account_id,id,kind FROM updated
        )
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
