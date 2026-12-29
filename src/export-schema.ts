import { Type as T } from "@sinclair/typebox";
const id = T.String({ format: "uuid" });
const time = T.String({ format: "date-time" });
const nullableTime = T.Union([time, T.Null()]);
const json = T.Union([T.Object({}), T.Null()]);
const text = T.String();
const integer = T.Integer();
export const snapshot = T.Object(
	{
		account: T.Object({
			id,
			email: text,
			email_verified_at: nullableTime,
			pending_email: T.Union([text, T.Null()]),
			role: text,
			plan: text,
			pending_deletion: T.Boolean(),
			deletion_requested_at: nullableTime,
			age_attested_at: nullableTime,
			client_surface: T.Union([text, T.Null()]),
		}),
		sessions: T.Array(T.Object({ id, expires_at: time })),
		jobs: T.Array(
			T.Object({
				id,
				idempotency_key: text,
				request: T.Object({}),
				status: text,
				result: json,
				created_at: time,
			}),
		),
		render_references: T.Array(
			T.Object({ job_id: id, status: text, created_at: time }),
			{
				description:
					"PDF jobs keyed by jobs[].id. Completed files are in the corresponding job result.pdf_base64.",
			},
		),
		conversations: T.Array(
			T.Object({
				id,
				last_event_id: integer,
				protocol: integer,
				voice_mode: T.Boolean(),
				created_at: time,
				updated_at: time,
				title: text,
				mode: text,
			}),
		),
		turns: T.Array(
			T.Object({
				conversation_id: id,
				client_message_id: text,
				started_at: time,
				event_id: T.Union([integer, T.Null()]),
				response: json,
				user_message: json,
			}),
		),
		events: T.Array(
			T.Object({
				conversation_id: id,
				event_id: integer,
				response: T.Object({}),
				created_at: time,
			}),
			{
				description:
					"Tutor frames including transcripts and output audio, in event order per conversation.",
			},
		),
		usage: T.Array(T.Object({ day: time, turns: integer })),
		analytics: T.Array(
			T.Object({
				id,
				name: text,
				subject_id: id,
				outcome: T.Union([text, T.Null()]),
				created_at: time,
			}),
			{ description: "Product events, oldest first." },
		),
	},
	{
		headers: {
			"Content-Disposition": {
				type: "string",
				enum: ['attachment; filename="account.json"'],
			},
			"Cache-Control": { type: "string", enum: ["no-store"] },
		},
		description:
			"Private account.json download. Excludes authentication secrets and internal worker state.",
	},
);
