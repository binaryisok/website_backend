import { randomBytes } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Pool } from "pg";
import { passwordBudget, transaction } from "./admission.js";
import { authenticate } from "./auth.js";
import { consumeToken, purposes, tokenSchema } from "./email-tokens.js";
import { fault } from "./errors.js";

// NOT-1 routes: request and confirm email verification and password resets.
// Requests only write an outbox row; src/workers/mail.ts sends the email, so
// a provider outage never fails the request. App-level per-IP limits cover
// the unauthenticated routes (src/app.ts).
export const recoveryRoutes = [
	"/v1/auth/password-reset",
	"/v1/auth/password-reset/confirm",
	"/v1/auth/email-verification/confirm",
];

const accepted = {
	type: "object",
	additionalProperties: false,
	required: ["accepted"],
	properties: { accepted: { type: "boolean", enum: [true] } },
};
const invalid = () => fault(400, "BAD_REQUEST", "Invalid or expired token");

// One pending email per account and kind: repeated requests before the
// worker sends add nothing.
const enqueue = (condition: string) =>
	`INSERT INTO notification_outbox(event,account_id)
 SELECT $2,a.id FROM accounts a WHERE ${condition} AND NOT a.pending_deletion
 AND NOT EXISTS (SELECT 1 FROM notification_outbox o
  WHERE o.account_id=a.id AND o.event=$2 AND o.dead_at IS NULL)`;

export function recovery(
	app: FastifyInstance,
	pool: Pool,
	{
		credentials,
		hash,
	}: {
		credentials: { properties: { email: object; password: object } };
		hash: (password: string, salt: Buffer) => Promise<Buffer>;
	},
) {
	// Per-email and per-account limits, matching login (10 a minute).
	const allowed = passwordBudget(10);
	function limit(key: string) {
		if (!allowed(key)) throw fault(429, "CONFLICT", "Too many requests");
	}

	app.post<{ Body: { email: string } }>(
		"/v1/auth/password-reset",
		{
			schema: {
				operationId: "requestPasswordReset",
				description:
					"Queue a password reset email. The response is 202 whether or not the address has an account. Accounts pending deletion get no email. The link expires in 1 hour.",
				body: {
					type: "object",
					additionalProperties: false,
					required: ["email"],
					properties: { email: credentials.properties.email },
				},
				response: { 202: accepted, 429: { $ref: "ApiError#" } },
			},
		},
		async (request, reply) => {
			const email = request.body.email.toLowerCase();
			limit(email);
			await pool.query(enqueue("a.email=$1"), [
				email,
				purposes.password_reset.event,
			]);
			return reply.code(202).send({ accepted: true });
		},
	);

	app.post<{ Body: { token: string; password: string } }>(
		"/v1/auth/password-reset/confirm",
		{
			schema: {
				operationId: "confirmPasswordReset",
				description:
					"Set a new password with a reset token. The token works once. Every session of the account is revoked, so sign in again. An unknown, used or expired token returns 400.",
				body: {
					type: "object",
					additionalProperties: false,
					required: ["token", "password"],
					properties: {
						token: tokenSchema,
						password: credentials.properties.password,
					},
				},
				response: { 204: { type: "null" }, 400: { $ref: "ApiError#" } },
			},
		},
		async (request, reply) => {
			const salt = randomBytes(16);
			const digest = await hash(request.body.password, salt);
			await transaction(pool, async (db) => {
				const token = await consumeToken(
					db,
					request.body.token,
					"password_reset",
				);
				if (!token) throw invalid();
				// Following the link proves the address, so it counts as verified.
				const updated = await db.query(
					`UPDATE accounts SET password_salt=$2,password_hash=$3,
 email_verified_at=CASE WHEN email=$4 THEN COALESCE(email_verified_at,now()) ELSE email_verified_at END
 WHERE id=$1 AND NOT pending_deletion`,
					[token.account_id, salt, digest, token.email],
				);
				if (!updated.rowCount) throw invalid();
				request.accountId = token.account_id;
				await db.query("DELETE FROM sessions WHERE account_id=$1", [
					token.account_id,
				]);
				await db.query(
					"DELETE FROM email_tokens WHERE account_id=$1 AND purpose='password_reset'",
					[token.account_id],
				);
			});
			return reply.code(204).send();
		},
	);

	app.post(
		"/v1/auth/email-verification",
		{
			schema: {
				operationId: "requestEmailVerification",
				description:
					"Queue another verification email for the signed-in account. Registration queues the first one. Already verified accounts get no email. The link expires in 24 hours.",
				security: [{ bearerAuth: [] }],
				response: { 202: accepted, 429: { $ref: "ApiError#" } },
			},
		},
		async (request: FastifyRequest, reply) => {
			const id = await authenticate(request);
			limit(id);
			await pool.query(enqueue("a.id=$1 AND a.email_verified_at IS NULL"), [
				id,
				purposes.verification.event,
			]);
			return reply.code(202).send({ accepted: true });
		},
	);

	app.post<{ Body: { token: string } }>(
		"/v1/auth/email-verification/confirm",
		{
			schema: {
				operationId: "confirmEmailVerification",
				description:
					"Mark the account's email address as verified with a verification token. The token works once. An unknown, used or expired token returns 400.",
				body: {
					type: "object",
					additionalProperties: false,
					required: ["token"],
					properties: { token: tokenSchema },
				},
				response: { 204: { type: "null" }, 400: { $ref: "ApiError#" } },
			},
		},
		async (request, reply) => {
			await transaction(pool, async (db) => {
				const token = await consumeToken(
					db,
					request.body.token,
					"verification",
				);
				if (!token) throw invalid();
				const updated = await db.query(
					"UPDATE accounts SET email_verified_at=COALESCE(email_verified_at,now()) WHERE id=$1 AND email=$2",
					[token.account_id, token.email],
				);
				if (!updated.rowCount) throw invalid();
				request.accountId = token.account_id;
				await db.query(
					"DELETE FROM email_tokens WHERE account_id=$1 AND purpose='verification'",
					[token.account_id],
				);
			});
			return reply.code(204).send();
		},
	);
}
