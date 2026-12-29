import type { Pool, PoolClient } from "pg";
export async function transaction<T>(
	pool: Pool,
	fn: (db: PoolClient) => Promise<T>,
) {
	const db = await pool.connect();
	try {
		await db.query("BEGIN");
		const value = await fn(db);
		await db.query("COMMIT");
		return value;
	} catch (error) {
		await db.query("ROLLBACK");
		throw error;
	} finally {
		db.release();
	}
}

// Serialize admission across replicas. Read usage in a fresh statement after locking.
export async function capacity(db: PoolClient, account: string) {
	const {
		rows: [owner],
	} = await db.query(
		"SELECT plan FROM accounts WHERE id=$1 FOR NO KEY UPDATE",
		[account],
	);
	return owner.plan === "pro" ? 4 : 1;
}

// Limit password hashing before allocating scrypt memory. Bound the IP map too.
export function passwordBudget(limit = 100) {
	const buckets = new Map<string, number>();
	let reset = 0;
	return (ip: string, now = Date.now()) => {
		if (now >= reset) {
			buckets.clear();
			reset = now + 60000;
		}
		const used = buckets.get(ip) ?? 0;
		if (used >= limit || (!used && buckets.size >= 10000)) return false;
		buckets.set(ip, used + 1);
		return true;
	};
}
