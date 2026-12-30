import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { Type as T } from "@sinclair/typebox";
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { audited, snapshotChunks } from "./account.js";
import { authenticate } from "./auth.js";
import { fault } from "./errors.js";
import { snapshot } from "./export-schema.js";

// Retryable account export (migrations/021_account_exports.sql).
// POST /v1/account/exports builds the GET /v1/account/export snapshot once per
// Idempotency-Key and stores its bytes, so a retried POST returns the same
// export instead of a new one. GET /v1/account/exports/{id} serves the stored
// bytes with a strong ETag and single byte ranges, so a download that broke
// part way resumes with Range (and If-Range) instead of starting over.
export const exportLimit = 3;
const file = 'attachment; filename="account.json"';
const chunkSize = 64 * 1024;

const meta = T.Object({
	id: T.String({ format: "uuid" }),
	size: T.Integer({ minimum: 1, description: "Snapshot length in bytes" }),
	sha256: T.String({
		pattern: "^[0-9a-f]{64}$",
		description: "Hex SHA-256 of the snapshot bytes, also the ETag value",
	}),
	created_at: T.String({ format: "date-time" }),
	expires_at: T.String({ format: "date-time" }),
});
type Meta = {
	id: string;
	size: number;
	sha256: string;
	created_at: Date;
	expires_at: Date;
};
const columns =
	"id,octet_length(body) AS size,encode(sha256,'hex') AS sha256,created_at,expires_at";

// One "bytes=" range against a body of size bytes, or null to send it all.
// Multiple, malformed and unsatisfiable ranges are ignored (RFC 9110 14.2),
// so a client always gets either the exact range or the whole snapshot.
export function parseRange(header: string | undefined, size: number) {
	const match = /^bytes=(\d*)-(\d*)$/.exec(header?.trim() ?? "");
	if (!match || (!match[1] && !match[2])) return null;
	if (!match[1]) {
		const suffix = Number(match[2]);
		if (!suffix) return null;
		return { start: Math.max(0, size - suffix), end: size - 1 };
	}
	const start = Number(match[1]);
	const end = match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
	if (start >= size || end < start) return null;
	return { start, end };
}

async function find(pool: Pool, account: string, key: string) {
	const { rows } = await pool.query<Meta>(
		`SELECT ${columns} FROM account_exports WHERE account_id=$1 AND idempotency_key=$2 AND expires_at>now()`,
		[account, key],
	);
	return rows[0];
}

// Returns the export stored for (account, key), building it first if there is
// none. The snapshot is read and stored in one REPEATABLE READ transaction, so
// a failure stores nothing and the retry builds it again. Concurrent requests
// with one key store one row: the loser rolls back and returns the winner's.
export async function createExport(pool: Pool, account: string, key: string) {
	await pool.query(
		"DELETE FROM account_exports WHERE account_id=$1 AND expires_at<=now()",
		[account],
	);
	const existing = await find(pool, account, key);
	if (existing) return { created: false, row: existing };
	const {
		rows: [{ live }],
	} = await pool.query<{ live: number }>(
		"SELECT count(*)::int AS live FROM account_exports WHERE account_id=$1",
		[account],
	);
	if (live >= exportLimit)
		throw fault(429, "CONFLICT", "Too many stored exports");
	const db = await pool.connect();
	let row: Meta | undefined;
	try {
		await db.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
		const parts: string[] = [];
		for await (const part of snapshotChunks(db, account)) parts.push(part);
		const body = Buffer.from(parts.join(""));
		const digest = createHash("sha256").update(body).digest();
		({
			rows: [row],
		} = await db.query<Meta>(
			`INSERT INTO account_exports(account_id,idempotency_key,body,sha256) VALUES($1,$2,$3,$4)
 ON CONFLICT (account_id,idempotency_key) DO NOTHING RETURNING ${columns}`,
			[account, key, body, digest],
		));
		await db.query("COMMIT");
	} catch (error) {
		await db.query("ROLLBACK");
		if ((error as { code?: string }).code !== "40001") throw error;
	} finally {
		db.release();
	}
	if (row) return { created: true, row };
	const winner = await find(pool, account, key);
	if (!winner) throw Error("Concurrent export not found");
	return { created: false, row: winner };
}

async function* pieces(body: Buffer) {
	for (let at = 0; at < body.length; at += chunkSize)
		yield body.subarray(at, at + chunkSize);
}

export function accountExportRoutes(app: FastifyInstance, pool: Pool) {
	const security = [{ bearerAuth: [] }];
	const error = { $ref: "ApiError#" };
	app.post<{ Headers: { "idempotency-key": string } }>(
		"/v1/account/exports",
		{
			schema: {
				operationId: "createAccountExport",
				security,
				description: `Store a snapshot of the signed-in account (the GET /v1/account/export document) for 24 hours and return its size and SHA-256. 201 when this request built it, 200 when the account already has an unexpired export for this Idempotency-Key, so a retry after a failure or lost response never builds a second one. A failed build stores nothing and the next retry builds it. At most ${exportLimit} unexpired exports per account (429). Download with GET /v1/account/exports/{id}.`,
				headers: {
					type: "object",
					required: ["idempotency-key"],
					properties: {
						"idempotency-key": {
							type: "string",
							pattern: "^[A-Za-z0-9._:-]{1,128}$",
						},
					},
				},
				response: {
					200: meta,
					201: meta,
					400: error,
					401: error,
					429: error,
				},
			},
		},
		async (request, reply) => {
			const account = await authenticate(request);
			const { created, row } = await createExport(
				pool,
				account,
				request.headers["idempotency-key"],
			);
			return reply
				.code(created ? 201 : 200)
				.header("Cache-Control", "private, no-store")
				.header("Location", `/v1/account/exports/${row.id}`)
				.send(row);
		},
	);
	app.get<{ Params: { id: string } }>(
		"/v1/account/exports/:id",
		{
			exposeHeadRoute: false,
			schema: {
				operationId: "downloadAccountExport",
				security,
				description:
					"Download a stored export as an account.json attachment. The ETag is the quoted SHA-256 and Accept-Ranges is bytes. Send Range: bytes=N- (with If-Range set to the ETag) to resume a broken download from byte N and get 206 with Content-Range. A malformed, multiple or unsatisfiable range, or an If-Range that does not match, returns the whole snapshot (200). 404 for an unknown, expired or another account's export. Each download writes an account.export audit line when it ends.",
				params: T.Object({ id: T.String({ format: "uuid" }) }),
				response: {
					200: snapshot,
					206: {
						description: "The requested byte range of the snapshot",
						content: {
							"application/json": {
								schema: { type: "string", description: "Snapshot bytes" },
							},
						},
					},
					400: error,
					401: error,
					404: error,
				},
			},
		},
		async (request, reply) => {
			const account = await authenticate(request);
			const {
				rows: [stored],
			} = await pool.query<{ body: Buffer; sha256: string }>(
				"SELECT body,encode(sha256,'hex') AS sha256 FROM account_exports WHERE id=$1 AND account_id=$2 AND expires_at>now()",
				[request.params.id, account],
			);
			if (!stored) throw fault(404, "NOT_FOUND", "Export not found");
			const etag = `"${stored.sha256}"`;
			const size = stored.body.length;
			const condition = request.headers["if-range"];
			const range =
				condition === undefined || condition === etag
					? parseRange(request.headers.range, size)
					: null;
			const body = range
				? stored.body.subarray(range.start, range.end + 1)
				: stored.body;
			reply
				.header("Cache-Control", "no-store")
				.header("Content-Disposition", file)
				.header("Accept-Ranges", "bytes")
				.header("ETag", etag)
				.header("Content-Length", body.length)
				.type("application/json");
			if (range)
				reply
					.code(206)
					.header("Content-Range", `bytes ${range.start}-${range.end}/${size}`);
			return reply.send(
				Readable.from(audited(pool, request, pieces(body)), {
					objectMode: false,
				}),
			);
		},
	);
}
