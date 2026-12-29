import { createHash, randomBytes } from "node:crypto";
import type { Pool, PoolClient } from "pg";

// Single-use email tokens (NOT-1). The raw token exists only in the email
// and in memory while it is sent; email_tokens stores its SHA-256. 32 random
// bytes make a slow hash unnecessary.
export const purposes = {
	verification: { event: "email.verification", ttlSeconds: 24 * 3600 },
	password_reset: { event: "email.password_reset", ttlSeconds: 3600 },
	email_change: { event: "email.change", ttlSeconds: 24 * 3600 },
} as const;
export type Purpose = keyof typeof purposes;
// base64url of 32 bytes.
export const tokenSchema = {
	type: "string",
	pattern: "^[A-Za-z0-9_-]{43}$",
	writeOnly: true,
} as const;

const digest = (token: string) => createHash("sha256").update(token).digest();

export async function issueToken(
	db: Pool | PoolClient,
	account: string,
	purpose: Purpose,
	email: string,
) {
	const token = randomBytes(32).toString("base64url");
	await db.query(
		`INSERT INTO email_tokens(token_hash,account_id,purpose,email,expires_at)
 VALUES ($1,$2,$3,$4,now()+make_interval(secs=>$5))`,
		[digest(token), account, purpose, email, purposes[purpose].ttlSeconds],
	);
	return token;
}

export async function revokeToken(db: Pool | PoolClient, token: string) {
	await db.query("DELETE FROM email_tokens WHERE token_hash=$1", [
		digest(token),
	]);
}

// Deletes the token and returns its account and address if it was valid. An
// expired token is deleted too and returns nothing.
export async function consumeToken(
	db: Pool | PoolClient,
	token: string,
	purpose: Purpose,
) {
	const {
		rows: [row],
	} = await db.query<{ account_id: string; email: string; live: boolean }>(
		`DELETE FROM email_tokens WHERE token_hash=$1 AND purpose=$2
 RETURNING account_id,email,expires_at>now() AS live`,
		[digest(token), purpose],
	);
	return row?.live ? row : undefined;
}
