import { Type as T, type Static } from "@sinclair/typebox";
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { authenticate } from "./auth.js";
import {
	cursor,
	decodeKeyset,
	encodeKeyset,
	limit,
	page,
	pageSize,
	paginate,
} from "./pagination.js";

// Keep in step with the CHECK constraint in migrations/011_analytics.sql.
export const eventNames = [
	"tutor.turn",
	"voice.turn",
	"worksheet.requested",
	"worksheet.finished",
	"grading.requested",
	"grading.finished",
] as const;

// SQL for the event prefix of a job kind column. PDF jobs yield NULL and are not tracked.
export const jobEvent = (kind: string) =>
	`CASE ${kind} WHEN 'worksheet' THEN 'worksheet' WHEN 'evaluation' THEN 'grading' END`;

const name = T.Unsafe<(typeof eventNames)[number]>({
	type: "string",
	enum: [...eventNames],
});
const event = T.Object({
	id: T.String({ format: "uuid" }),
	name,
	subject_id: T.String({
		format: "uuid",
		description:
			"Job ID for worksheet and grading events, tutor session ID for turns. The resource may since have expired or been deleted.",
	}),
	outcome: T.Union([T.Literal("succeeded"), T.Literal("failed"), T.Null()], {
		description: "Set on *.finished events only.",
	}),
	created_at: T.String({ format: "date-time" }),
});
const query = T.Object(
	{ cursor, limit, name: T.Optional(name) },
	{ additionalProperties: false },
);

export function analyticsRoutes(app: FastifyInstance, pool: Pool) {
	app.get<{ Querystring: Static<typeof query> }>(
		"/v1/analytics/events",
		{
			schema: {
				operationId: "listAnalyticsEvents",
				security: [{ bearerAuth: [] }],
				querystring: query,
				description:
					"Signed-in account's product events, newest first. The server records them; clients cannot write them. tutor.turn and voice.turn are recorded once when a new text or voice turn is admitted against the daily quota, including REST recorded turns. worksheet.requested and grading.requested are recorded once when a job is created, not on Idempotency-Key replays. *.finished events carry the terminal outcome. Events hold no content, are deleted with the account and expire after the retention period.",
				response: {
					200: T.Object({ items: T.Array(event), page }),
					400: { $ref: "ApiError#" },
					401: { $ref: "ApiError#" },
				},
			},
		},
		async (req, reply) => {
			const account = await authenticate(req);
			const count = pageSize(req.query.limit);
			const after =
				req.query.cursor === undefined ? null : decodeKeyset(req.query.cursor);
			const { rows } = await pool.query(
				`SELECT id,name,subject_id,outcome,created_at,
 (extract(epoch FROM created_at)*1000000)::bigint::text AS position FROM analytics_events
 WHERE account_id=$1 AND ($2::text IS NULL OR name=$2)
 AND ($4::bigint IS NULL OR (created_at,id)<(timestamptz 'epoch'+$4::bigint*interval '1 microsecond',$5::uuid))
 ORDER BY created_at DESC,id DESC LIMIT $3`,
				[account, req.query.name, count + 1, after?.micros, after?.id],
			);
			reply.header("Cache-Control", "private, no-store");
			return paginate(
				rows,
				count,
				({ position, ...row }) => row,
				(last) => encodeKeyset(last.position, last.id),
			);
		},
	);
}
