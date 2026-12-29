import { snapshot } from "./export-schema.js";
import { Readable } from "node:stream";
import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import type { Pool } from "pg";
import { transaction } from "./admission.js";
import { fault } from "./errors.js";
import { authenticate } from "./auth.js";

const collections = {
	sessions: "SELECT id,expires_at FROM sessions WHERE account_id=$1",
	jobs: "SELECT id,idempotency_key,request,status,result,created_at FROM jobs WHERE account_id=$1",
	render_references:
		"SELECT id AS job_id,status,created_at FROM jobs WHERE account_id=$1 AND request->>'kind'='pdf'",
	conversations:
		"SELECT id,last_event_id,protocol,voice_mode,created_at,updated_at,title,mode FROM tutor_conversations WHERE account_id=$1",
	turns:
		"SELECT conversation_id,client_message_id,started_at,event_id,response,user_message FROM tutor_turns WHERE account_id=$1",
	events:
		"SELECT conversation_id,event_id,response,e.created_at FROM tutor_events e JOIN tutor_conversations ON conversation_id=id WHERE account_id=$1 ORDER BY conversation_id,event_id",
	usage: "SELECT day,turns FROM tutor_usage WHERE account_id=$1",
	analytics:
		"SELECT id,name,subject_id,outcome,created_at FROM analytics_events WHERE account_id=$1 ORDER BY created_at,id",
};

async function* exportData(pool: Pool, id: string) {
	const db = await pool.connect();
	try {
		await db.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
		const {
			rows: [account],
		} = await db.query(
			"SELECT id,email,role,plan,age_attested_at,client_surface,pending_deletion,deletion_requested_at FROM accounts WHERE id=$1",
			[id],
		);
		if (!account) throw Error("Account unavailable");
		yield '{"account":' + JSON.stringify(account);
		for (const [name, query] of Object.entries(collections)) {
			yield ',"' + name + '":[';
			await db.query(`DECLARE records NO SCROLL CURSOR FOR ${query}`, [id]);
			let comma = "";
			while (true) {
				const { rows } = await db.query("FETCH 1 FROM records");
				if (!rows.length) break;
				yield comma + JSON.stringify(rows[0]);
				comma = ",";
			}
			await db.query("CLOSE records");
			yield "]";
		}
		yield "}";
	} finally {
		try {
			await db.query("ROLLBACK");
		} finally {
			db.release();
		}
	}
}

type PasswordRequest = FastifyRequest<{
	Body: { email: string; password: string };
}>;
export function accounts(
	app: FastifyInstance,
	pool: Pool,
	{
		credentials,
		limit,
		checkPassword,
	}: {
		credentials: object;
		limit: (request: PasswordRequest) => Promise<void>;
		checkPassword: (
			request: PasswordRequest,
		) => Promise<{ id: string; restore_until: Date | null }>;
	},
) {
	const security = [{ bearerAuth: [] }];
	function download(reply: FastifyReply, id: string) {
		return reply
			.header("Cache-Control", "no-store")
			.header("Content-Disposition", 'attachment; filename="account.json"')
			.type("application/json")
			.send(Readable.from(exportData(pool, id), { objectMode: false }));
	}
	app.get(
		"/v1/account/export",
		{ schema: { security, response: { 200: snapshot } } },
		async (request, reply) => download(reply, await authenticate(request)),
	);
	app.post(
		"/v1/account/export",
		{
			preHandler: limit,
			schema: { body: credentials, response: { 200: snapshot } },
		},
		async (request: PasswordRequest, reply) => {
			const user = await checkPassword(request);
			if (!user.restore_until)
				throw fault(409, "CONFLICT", "Use the signed-in export");
			return download(reply, user.id);
		},
	);
	app.post(
		"/v1/account/restore",
		{
			preHandler: limit,
			schema: {
				description:
					"Restore with credentials before the 30-day deadline. Sign in again after restoration.",
				body: credentials,
				response: { 204: { type: "null" }, 409: { $ref: "ApiError#" } },
			},
		},
		async (request: PasswordRequest, reply) => {
			const user = await checkPassword(request);
			const restored = await pool.query(
				`WITH restored AS (
 UPDATE accounts SET deletion_requested_at=NULL WHERE id=$1 AND deletion_requested_at>now()-interval '30 days' RETURNING id
) INSERT INTO notification_outbox(event,account_id) SELECT 'account.restored',id FROM restored`,
				[user.id],
			);
			if (!restored.rowCount)
				throw fault(409, "CONFLICT", "Account cannot be restored");
			return reply.code(204).send();
		},
	);
	app.delete(
		"/v1/account",
		{
			schema: {
				description:
					"Revoke all sessions and schedule permanent account deletion after 30 days.",
				security,
				response: { 204: { type: "null" } },
			},
		},
		async (request, reply) => {
			const id = await authenticate(request);
			await transaction(pool, async (db) => {
				await db.query(
					`WITH requested AS (
 UPDATE accounts SET deletion_requested_at=now() WHERE id=$1 AND NOT pending_deletion RETURNING id
) INSERT INTO notification_outbox(event,account_id) SELECT 'account.deletion_requested',id FROM requested`,
					[id],
				);
				await db.query("DELETE FROM sessions WHERE account_id=$1", [id]);
			});
			return reply.code(204).send();
		},
	);
}
