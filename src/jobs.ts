import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { authenticate } from "./auth.js";
import { fault } from "./errors.js";
import { enqueue, lookup, type Worksheet } from "./queue.js";

const id = { type: "string", format: "uuid", minLength: 36, maxLength: 36 };
const kind = { type: "string", enum: ["worksheet"] };
const job = {
	type: "object",
	required: ["id", "kind", "status"],
	additionalProperties: false,
	properties: {
		id,
		kind,
		status: {
			type: "string",
			enum: ["queued", "running", "succeeded", "failed"],
		},
	},
};
const security = [{ bearerAuth: [] }];

export async function jobs(app: FastifyInstance, pool: Pool) {
	app.post<{ Headers: { "idempotency-key": string }; Body: Worksheet }>(
		"/v1/jobs",
		{
			schema: {
				security,
				description:
					"Create a worksheet job or replay its current status with the same account, key and payload.",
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
				body: {
					type: "object",
					required: ["kind", "topic", "question_count"],
					additionalProperties: false,
					properties: {
						kind,
						topic: { type: "string", maxLength: 160, pattern: "\\S" },
						question_count: { type: "integer", minimum: 1, maximum: 50 },
					},
				},
				response: { 202: job },
			},
		},
		async (req, reply) => {
			const account = await authenticate(req);
			if (
				/[\uD800-\uDFFF]/u.test(req.body.topic) ||
				req.body.topic.includes("\0")
			) {
				throw fault(400, "BAD_REQUEST", "Invalid topic");
			}
			const result = await enqueue(
				pool,
				account,
				req.headers["idempotency-key"],
				req.body,
			);
			if (!result)
				throw fault(
					409,
					"CONFLICT",
					"Key already used for a different request",
				);
			return reply.code(202).send(result);
		},
	);

	app.get<{ Params: { id: string } }>(
		"/v1/jobs/:id",
		{
			schema: {
				security,
				params: { type: "object", required: ["id"], properties: { id } },
				response: { 200: job },
			},
		},
		async (req) => {
			const result = await lookup(pool, await authenticate(req), req.params.id);
			if (!result) throw fault(404, "NOT_FOUND", "Job not found");
			return result;
		},
	);
}
