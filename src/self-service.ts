import { randomBytes, timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Pool } from "pg";
import { passwordBudget, transaction } from "./admission.js";
import { consumeToken, purposes, tokenSchema } from "./email-tokens.js";
import { fault } from "./errors.js";

// Account self-service: change the password with the current one, and change
// the email address with the current password plus a link sent to the new
// address. src/workers/mail.ts sends the link. The confirm route is
// unauthenticated like the NOT-1 confirms, so app-level per-IP limits
// cover it (src/app.ts).
export const selfServiceRoutes = ["/v1/auth/email-change/confirm"];

type Current = { id: string; email: string; session_id: string };
const security = [{ bearerAuth: [] }];
// 403, not 401: the session is valid, so clients must not sign out.
const wrongPassword = () =>
	fault(403, "UNAUTHORIZED", "Current password is incorrect");
const currentPassword = {
	type: "string",
	minLength: 1,
	maxLength: 128,
	writeOnly: true,
};

export function selfService(
	app: FastifyInstance,
	pool: Pool,
	{
		credentials,
		hash,
		session,
	}: {
		credentials: { properties: { email: object; password: object } };
		hash: (password: string, salt: Buffer) => Promise<Buffer>;
		session: (request: FastifyRequest) => Promise<Current>;
	},
) {
	// Per-account limit on password checks, matching login (10 a minute).
	const allowed = passwordBudget(10);

	// Signs in the caller, spends one attempt and checks the password. Returns
	// the stored hash so the update can compare and swap.
	async function verify(request: FastifyRequest, password: string) {
		const current = await session(request);
		if (!allowed(current.id))
			throw fault(429, "CONFLICT", "Too many password attempts");
		const {
			rows: [user],
		} = await pool.query<{ password_salt: Buffer; password_hash: Buffer }>(
			"SELECT password_salt,password_hash FROM accounts WHERE id=$1 AND NOT pending_deletion",
			[current.id],
		);
		const digest = await hash(password, user?.password_salt ?? randomBytes(16));
		if (
			!user ||
			digest.length !== user.password_hash.length ||
			!timingSafeEqual(digest, user.password_hash)
		)
			throw wrongPassword();
		return { ...current, password_hash: user.password_hash };
	}

	app.post<{ Body: { current_password: string; new_password: string } }>(
		"/v1/auth/password",
		{
			schema: {
				operationId: "changePassword",
				description:
					"Change the password of the signed-in account. A wrong current password returns 403 and counts toward the limit of 10 attempts a minute per account. Every other session and every pending password reset link is revoked; this session stays signed in.",
				security,
				body: {
					type: "object",
					additionalProperties: false,
					required: ["current_password", "new_password"],
					properties: {
						current_password: currentPassword,
						new_password: credentials.properties.password,
					},
				},
				response: {
					204: { type: "null" },
					401: { $ref: "ApiError#" },
					403: { $ref: "ApiError#" },
					429: { $ref: "ApiError#" },
				},
			},
		},
		async (request, reply) => {
			const user = await verify(request, request.body.current_password);
			const salt = randomBytes(16);
			const digest = await hash(request.body.new_password, salt);
			await transaction(pool, async (db) => {
				// A concurrent change wins; the loser's current password is stale.
				const updated = await db.query(
					"UPDATE accounts SET password_salt=$2,password_hash=$3 WHERE id=$1 AND password_hash=$4 AND NOT pending_deletion",
					[user.id, salt, digest, user.password_hash],
				);
				if (!updated.rowCount) throw wrongPassword();
				await db.query("DELETE FROM sessions WHERE account_id=$1 AND id<>$2", [
					user.id,
					user.session_id,
				]);
				await db.query(
					"DELETE FROM email_tokens WHERE account_id=$1 AND purpose='password_reset'",
					[user.id],
				);
			});
			return reply.code(204).send();
		},
	);

	app.post<{ Body: { email: string; password: string } }>(
		"/v1/auth/email-change",
		{
			schema: {
				operationId: "requestEmailChange",
				description:
					"Ask to change the email address of the signed-in account. The current password is required; a wrong one returns 403 and counts toward the limit of 10 attempts a minute per account. A confirmation link goes to the new address and expires in 24 hours. The address changes only when the link is confirmed. A new request replaces the previous one. The response is 202 whether or not the new address belongs to another account; such a request sends no email. The current address returns 400.",
				security,
				body: {
					type: "object",
					additionalProperties: false,
					required: ["email", "password"],
					properties: {
						email: credentials.properties.email,
						password: currentPassword,
					},
				},
				response: {
					202: {
						type: "object",
						additionalProperties: false,
						required: ["accepted"],
						properties: { accepted: { type: "boolean", enum: [true] } },
					},
					400: { $ref: "ApiError#" },
					401: { $ref: "ApiError#" },
					403: { $ref: "ApiError#" },
					429: { $ref: "ApiError#" },
				},
			},
		},
		async (request, reply) => {
			const user = await verify(request, request.body.password);
			const email = request.body.email.toLowerCase();
			if (email === user.email)
				throw fault(400, "BAD_REQUEST", "This is already the account's email");
			await transaction(pool, async (db) => {
				await db.query(
					"UPDATE accounts SET pending_email=$2,pending_email_requested_at=now() WHERE id=$1",
					[user.id, email],
				);
				// Links sent for an earlier request stop working.
				await db.query(
					"DELETE FROM email_tokens WHERE account_id=$1 AND purpose='email_change'",
					[user.id],
				);
				// One unsent row per account. A row the worker holds may already
				// have read the previous address, so it does not count.
				await db.query(
					`INSERT INTO notification_outbox(event,account_id)
 SELECT $2,$1 WHERE NOT EXISTS (SELECT 1 FROM notification_outbox
  WHERE account_id=$1 AND event=$2 AND dead_at IS NULL AND lease_id IS NULL)`,
					[user.id, purposes.email_change.event],
				);
			});
			return reply.code(202).send({ accepted: true });
		},
	);

	app.post<{ Body: { token: string } }>(
		"/v1/auth/email-change/confirm",
		{
			schema: {
				operationId: "confirmEmailChange",
				description:
					"Switch the account to the new email address with the token sent to it. The new address counts as verified, and every other link sent to the account stops working. Sessions stay signed in. The token works once and only for the latest request. An unknown, used, replaced or expired token returns 400. An address taken in the meantime returns 409.",
				body: {
					type: "object",
					additionalProperties: false,
					required: ["token"],
					properties: { token: tokenSchema },
				},
				response: {
					204: { type: "null" },
					400: { $ref: "ApiError#" },
					409: { $ref: "ApiError#" },
				},
			},
		},
		async (request, reply) => {
			await transaction(pool, async (db) => {
				const token = await consumeToken(
					db,
					request.body.token,
					"email_change",
				);
				if (!token) throw fault(400, "BAD_REQUEST", "Invalid or expired token");
				request.accountId = token.account_id;
				const updated = await db
					.query(
						`UPDATE accounts SET email=$2,email_verified_at=now(),
 pending_email=NULL,pending_email_requested_at=NULL
 WHERE id=$1 AND pending_email=$2 AND NOT pending_deletion`,
						[token.account_id, token.email],
					)
					.catch((error: { code?: string }) => {
						if (error.code === "23505")
							throw fault(409, "CONFLICT", "Email address already in use");
						throw error;
					});
				if (!updated.rowCount)
					throw fault(400, "BAD_REQUEST", "Invalid or expired token");
				// Reset and verification links went to the old address.
				await db.query("DELETE FROM email_tokens WHERE account_id=$1", [
					token.account_id,
				]);
			});
			return reply.code(204).send();
		},
	);
}
