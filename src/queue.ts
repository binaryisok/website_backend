import type { Pool } from "pg";

export type Worksheet = {
	kind: "worksheet";
	topic: string;
	question_count: number;
};

type Job = {
	id: string;
	kind: Worksheet["kind"];
	status: "queued" | "running" | "succeeded" | "failed";
};

export async function enqueue(
	pool: Pool,
	account: string,
	key: string,
	request: Worksheet,
) {
	const values = [account, key, request];
	const inserted = await pool.query<Job>(
		`WITH created AS (
            INSERT INTO jobs (account_id,idempotency_key,request)
            VALUES ($1,$2,$3)
            ON CONFLICT (account_id,idempotency_key) DO NOTHING
            RETURNING id,request->>'kind' AS kind,status
        ), scheduled AS (
            INSERT INTO job_queue(job_id) SELECT id FROM created
        )
        SELECT * FROM created`,
		values,
	);
	if (inserted.rowCount) return inserted.rows[0];

	// A racing insert may have committed after the INSERT snapshot was taken.
	// Read again with a fresh snapshot, checking the complete JSON payload.
	const replay = await pool.query<Job>(
		`SELECT id, request->>'kind' AS kind,status FROM jobs
         WHERE account_id=$1 AND idempotency_key=$2 AND request=$3`,
		values,
	);
	return replay.rows[0];
}

export async function lookup(pool: Pool, account: string, id: string) {
	const result = await pool.query<Job>(
		`SELECT id, request->>'kind' AS kind,status FROM jobs WHERE account_id=$1 AND id=$2`,
		[account, id],
	);
	return result.rows[0];
}

type Claim = { id: string; lease_id: string; request: Worksheet };

export function validateLease(seconds: number) {
	if (!Number.isSafeInteger(seconds) || seconds < 1 || seconds > 3600) {
		throw new RangeError("Lease must be between 1 and 3600 whole seconds");
	}
	return seconds;
}

export async function claim(
	pool: Pool,
	seconds = 60,
): Promise<Claim | undefined> {
	const result = await pool.query<Claim>(
		`WITH candidate AS (
            SELECT job_id FROM job_queue WHERE available_at<=now()
            ORDER BY available_at,job_id LIMIT 1 FOR UPDATE SKIP LOCKED
        ), leased AS (
            UPDATE job_queue SET lease_id=gen_random_uuid(),
                available_at=clock_timestamp()+make_interval(secs=>$1)
            FROM candidate WHERE job_queue.job_id=candidate.job_id
            RETURNING job_queue.job_id,lease_id
        )
        UPDATE jobs SET status='running' FROM leased WHERE jobs.id=leased.job_id
        RETURNING jobs.id,leased.lease_id,jobs.request`,
		[validateLease(seconds)],
	);
	return result.rows[0];
}

export async function finish(
	pool: Pool,
	claim: Claim,
	status: "succeeded" | "failed",
) {
	const result = await pool.query(
		`WITH completed AS (
            DELETE FROM job_queue
            WHERE job_id=$1 AND lease_id=$2 AND available_at>clock_timestamp()
            RETURNING job_id
        )
        UPDATE jobs SET status=$3 FROM completed WHERE jobs.id=completed.job_id`,
		[claim.id, claim.lease_id, status],
	);
	return result.rowCount === 1;
}
