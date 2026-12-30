import { input } from "./v2-input.js";
import { output, tutorMessage as message } from "./v2-output.js";
import { Type as T, type Static } from "@sinclair/typebox";
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { authenticate } from "../auth.js";
import { fault } from "../errors.js";
import { path, protocol, maxFrame } from "./v2.js";
import { createSession, findSession } from "./v2-store.js";
import { resumeWindow } from "./v2-replay.js";
import {
	cursor,
	decodeKeyset,
	encodeKeyset,
	limit,
	page,
	pageSize,
	paginate,
} from "../pagination.js";

const security = [{ bearerAuth: [] }];
const uuid = T.String({ format: "uuid" });
const title = T.String({ maxLength: 120 });
const mode = T.Union([T.Literal("chat"), T.Literal("voice")]);
const time = T.String({ format: "date-time" });
const counter = T.Integer({ minimum: 0 });
const session = T.Object({
	id: uuid,
	title,
	mode,
	archived: T.Boolean(),
	last_event_id: counter,
	created_at: time,
	updated_at: time,
});
const create = T.Object(
	{ title: T.Optional(title), mode: T.Optional(mode) },
	{ additionalProperties: false },
);
const params = T.Object({ session_id: uuid });
const digits = T.String({
	pattern: "^(0|[1-9][0-9]{0,8})$",
	description: "Opaque cursor from page.next_cursor.",
});
const query = T.Object(
	{
		cursor: T.Optional(digits),
		after_event_id: T.Optional(T.String({ pattern: "^[0-9]{1,10}$" })),
		limit,
	},
	{ additionalProperties: false },
);
const list = T.Object(
	{ cursor, limit, mode: T.Optional(mode) },
	{ additionalProperties: false },
);
const sessions = "/v1/tutor/sessions";
const detail = sessions + "/:session_id";
const missing = () => fault(404, "NOT_FOUND", "Session not found");
export function tutorRoutes(app: FastifyInstance, pool: Pool) {
	app.addSchema({ $id: "TutorClientFrame", ...input });
	app.addSchema({ $id: "TutorServerFrame", ...output });
	app.get(
		path,
		{
			schema: {
				description:
					"Require Sec-WebSocket-Protocol jee-tutor.v2. Send TutorClientFrame auth first with the login access token. Receive TutorServerFrame events. Pro audio uses base64 PCM16 mono at 16 kHz in and 24 kHz out. Resume with session_id and last_event_id. Completed audio is omitted from replay.",
				response: {
					101: { type: "null", description: "Switching Protocols" },
					426: { $ref: "ApiError#" },
				},
			},
		},
		async () => {
			throw fault(426, "BAD_REQUEST", "WebSocket required");
		},
	);
	app.get(
		"/v1/tutor/connection",
		{
			schema: {
				security,
				response: {
					200: T.Object({
						ws_url: T.String({ format: "uri" }),
						subprotocol: T.Literal(protocol),
						protocol_version: T.Literal(2),
						heartbeat_interval_ms: T.Literal(20000),
						auth_timeout_ms: counter,
						max_frame_bytes: counter,
						resume_window_ms: counter,
					}),
				},
			},
		},
		async (req) => {
			await authenticate(req);
			const url = new URL(
				path,
				process.env.TUTOR_PUBLIC_URL || req.protocol + "://" + req.host,
			);
			url.protocol =
				url.protocol === "http:" || url.protocol === "ws:" ? "ws:" : "wss:";
			return {
				ws_url: url.href,
				subprotocol: protocol,
				protocol_version: 2,
				heartbeat_interval_ms: 20000,
				auth_timeout_ms: 5000,
				max_frame_bytes: maxFrame,
				resume_window_ms: resumeWindow,
			};
		},
	);
	app.post<{ Body: Static<typeof create> }>(
		sessions,
		{ schema: { security, body: create, response: { 201: session } } },
		async (req, reply) => {
			const account = await authenticate(req);
			return reply
				.code(201)
				.send(
					await createSession(pool, account, req.body.title, req.body.mode),
				);
		},
	);
	app.get<{ Querystring: Static<typeof list> }>(
		sessions,
		{
			schema: {
				security,
				querystring: list,
				response: { 200: T.Object({ items: T.Array(session), page }) },
			},
		},
		async (req) => {
			const account = await authenticate(req);
			const count = pageSize(req.query.limit);
			const after =
				req.query.cursor === undefined ? null : decodeKeyset(req.query.cursor);
			// Keyset on (updated_at,id) walks tutor_sessions_recent and never repeats or skips on inserts.
			const { rows } = await pool.query(
				`SELECT id,title,mode,false AS archived,last_event_id,created_at,updated_at,
 (extract(epoch FROM updated_at)*1000000)::bigint::text AS position FROM tutor_conversations
 WHERE protocol=2 AND account_id=$1 AND ($2::text IS NULL OR mode=$2)
 AND ($4::bigint IS NULL OR (updated_at,id)<(timestamptz 'epoch'+$4::bigint*interval '1 microsecond',$5::uuid))
 ORDER BY updated_at DESC,id DESC LIMIT $3`,
				[account, req.query.mode, count + 1, after?.micros, after?.id],
			);
			return paginate(
				rows,
				count,
				({ position, ...row }) => row,
				(last) => encodeKeyset(last.position, last.id),
			);
		},
	);
	app.get<{ Params: Static<typeof params> }>(
		detail,
		{ schema: { security, params, response: { 200: session } } },
		async (req) => {
			const row = await findSession(
				pool,
				req.params.session_id,
				await authenticate(req),
			);
			if (!row) throw missing();
			return row;
		},
	);
	app.delete<{ Params: Static<typeof params> }>(
		detail,
		{ schema: { security, params, response: { 204: T.Null() } } },
		async (req, reply) => {
			const account = await authenticate(req);
			const result = await pool.query(
				"DELETE FROM tutor_conversations WHERE id=$1 AND account_id=$2 AND protocol=2",
				[req.params.session_id, account],
			);
			if (!result.rowCount) throw missing();
			return reply.code(204).send();
		},
	);
	app.get<{ Params: Static<typeof params>; Querystring: Static<typeof query> }>(
		detail + "/messages",
		{
			schema: {
				security,
				params,
				querystring: query,
				response: { 200: T.Object({ items: T.Array(message), page }) },
			},
		},
		async (req) => {
			const id = req.params.session_id,
				account = await authenticate(req);
			if (!(await findSession(pool, id, account))) throw missing();
			const count = pageSize(req.query.limit);
			const cursor = Number(req.query.cursor ?? req.query.after_event_id ?? 0);
			const { rows } = await pool.query(
				`SELECT item FROM (
 SELECT user_message AS item,(user_message->>'event_id')::integer AS n FROM tutor_turns WHERE conversation_id=$1 AND account_id=$2 AND user_message IS NOT NULL
 UNION ALL
 SELECT CASE WHEN response->>'type'='transcript' THEN jsonb_build_object('id',response->>'utterance_id','session_id',conversation_id,'role','user','event_id',event_id,'created_at',tutor_events.created_at,'parts',jsonb_build_array(jsonb_build_object('type','audio','transcript',response->>'text')))
 ELSE response->'message' END,event_id FROM tutor_events JOIN tutor_conversations ON conversation_id=id WHERE conversation_id=$1 AND account_id=$2 AND response->>'type' IN ('transcript','message_end')
 ) messages WHERE n>$3::bigint ORDER BY n LIMIT $4`,
				[id, account, cursor, count + 1],
			);
			return paginate(
				rows,
				count,
				(row) => row.item,
				(last) => String(last.item.event_id),
			);
		},
	);
}
