import { rejected } from "./metrics.js";
import { hasBudget } from "./usage.js";
import type { Service } from "./clients/services.js";
import { worksheetSchema } from "./workers/worksheet.js";
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { authenticate } from "./auth.js";
import { fault } from "./errors.js";
import { enqueue, lookup, type Work } from "./queue.js";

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
const worksheetType = "application/vnd.study.worksheet+json";
const security = [{ bearerAuth: [] }];

export async function jobs(app: FastifyInstance, pool: Pool, llm?: Service) {
	const content = { type: "string", pattern: "\\S", maxLength: 32768 };
	for (const [path, category, body] of [
		[
			"/v1/jobs",
			"worksheet",
			{
				type: "object",
				required: ["kind", "topic", "question_count"],
				additionalProperties: false,
				properties: {
					kind,
					topic: { type: "string", maxLength: 160, pattern: "\\S" },
					question_count: { type: "integer", minimum: 1, maximum: 50 },
				},
			},
		],
		[
			"/v1/evaluations",
			"evaluation",
			{
				type: "object",
				additionalProperties: false,
				required: ["script"],
				properties: { script: { ...content, maxLength: 8000 } },
			},
		],
		[
			"/v1/pdfs",
			"pdf",
			{
				type: "object",
				additionalProperties: false,
				required: ["html"],
				properties: { html: content },
			},
		],
	] as const) {
		const schema = {
			...job,
			properties: {
				...job.properties,
				kind: { type: "string", enum: [category] },
			},
		};
		app.post<{
			Headers: { "idempotency-key": string };
			Body: Record<string, string>;
		}>(
			path,
			{
				schema: {
					security,
					description:
						"Create a job or replay its current status with the same account, key and payload.",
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
					body,
					response: { 202: schema, 429: { $ref: "ApiError#" } },
				},
			},
			async (req, reply) => {
				const account = await authenticate(req);
				const payload = (
					path === "/v1/jobs" ? req.body : { ...req.body, kind: category }
				) as Work;
				for (const value of Object.values(payload)) {
					if (
						typeof value === "string" &&
						(/[\uD800-\uDFFF]/u.test(value) || value.includes("\0"))
					)
						throw fault(400, "BAD_REQUEST", "Invalid text");
				}
				if (
					payload.kind === "evaluation" &&
					Buffer.byteLength(payload.script) > 8000
				)
					throw fault(400, "BAD_REQUEST", "Script too large");
				if (payload.kind === "pdf" && Buffer.byteLength(payload.html) > 32768)
					throw fault(400, "BAD_REQUEST", "Markup too large");
				if (llm && payload.kind === "evaluation") {
					const check = await pool.query(
						`SELECT 1 FROM accounts WHERE id=$1 AND plan='free' AND NOT EXISTS (SELECT 1 FROM jobs WHERE account_id=$1 AND idempotency_key=$2)`,
						[account, req.headers["idempotency-key"]],
					);
					if (check.rowCount && !(await hasBudget(llm, account, req.id))) {
						rejected.inc();
						throw fault(429, "CONFLICT", "Model limit reached");
					}
				}
				const result = await enqueue(
					pool,
					account,
					req.headers["idempotency-key"],
					payload,
					req.id,
				);
				if (!result)
					throw fault(
						409,
						"CONFLICT",
						"Key already used for a different request",
					);
				if (category === "pdf")
					console.info(
						JSON.stringify({
							request_id: req.id,
							event: "pdf.accepted",
							job_id: result.id,
						}),
					);
				return reply.code(202).send(result);
			},
		);
		const resultField = category === "pdf" ? "pdf_base64" : "feedback";
		const response =
			category === "worksheet"
				? {
						...schema,
						properties: { ...schema.properties, result: worksheetSchema },
					}
				: {
						...schema,
						properties: {
							...schema.properties,
							result: {
								type: "object",
								additionalProperties: false,
								required: [resultField],
								properties: { [resultField]: { type: "string" } },
							},
						},
					};
		app.get<{ Params: { id: string } }>(
			`${path}/:id`,
			{
				schema: {
					security,
					params: { type: "object", required: ["id"], properties: { id } },
					...(category === "worksheet"
						? {
								description:
									"Request application/vnd.study.worksheet+json in Accept for the stored result. Default application/json returns status only.",
							}
						: {}),
					response: {
						200:
							category === "worksheet"
								? {
										description: "Worksheet job status",
										headers: { Vary: { type: "string", enum: ["Accept"] } },
										content: {
											"application/json": { schema },
											[worksheetType]: { schema: response },
										},
									}
								: response,
					},
				},
			},
			async (req, reply) => {
				const row = await lookup(pool, await authenticate(req), req.params.id);
				if (!row || row.kind !== category)
					throw fault(404, "NOT_FOUND", "Job not found");
				const { result, ...status } = row;
				if (category === "worksheet") {
					reply.header("Vary", "Accept");
					if (
						!req.headers.accept
							?.split(",")
							.some((value) => value.trim().toLowerCase() === worksheetType)
					)
						return status;
					reply.type(worksheetType);
				}
				return result ? row : status;
			},
		);
	}
}
