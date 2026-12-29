import type { FastifyInstance } from "fastify";
const codes = [
	"BAD_REQUEST",
	"UNAUTHORIZED",
	"CONFLICT",
	"NOT_FOUND",
	"INTERNAL_ERROR",
	"PAYLOAD_TOO_LARGE",
	"UNSUPPORTED_MEDIA_TYPE",
] as const;
type Code = (typeof codes)[number];
class ApiError extends Error {
	constructor(
		readonly statusCode: number,
		readonly code: Code,
		message: string,
	) {
		super(message);
	}
}
export function fault(status: number, code: Code, message: string) {
	return new ApiError(status, code, message);
}
export function errors(app: FastifyInstance) {
	app.addSchema({
		$id: "ApiError",
		type: "object",
		additionalProperties: false,
		required: ["code", "message", "details", "request_id"],
		properties: {
			code: { type: "string", enum: codes },
			message: { type: "string" },
			details: { type: "object" },
			request_id: { type: "string" },
		},
	});
	app.addHook("onRoute", (route) => {
		route.schema ??= {};
		const schema = route.schema;
		schema.response = {
			...(schema.response as object),
			"4xx": { $ref: "ApiError#" },
			"5xx": { $ref: "ApiError#" },
		};
	});
	app.setNotFoundHandler(() => {
		throw fault(404, "NOT_FOUND", "Route not found");
	});
	app.setErrorHandler((err, request, reply) => {
		const status =
			err instanceof Error && "statusCode" in err ? err.statusCode : 500;
		const error =
			err instanceof ApiError
				? err
				: status === 413
					? fault(413, "PAYLOAD_TOO_LARGE", "Payload too large")
					: status === 415
						? fault(415, "UNSUPPORTED_MEDIA_TYPE", "Unsupported media type")
						: typeof status === "number" && status >= 400 && status < 500
							? fault(400, "BAD_REQUEST", "Invalid request")
							: fault(500, "INTERNAL_ERROR", "Internal server error");
		if (request.routeOptions.url === "/v1/auth/login")
			console.warn(
				JSON.stringify({
					request_id: request.id,
					route: request.routeOptions.url,
					status: error.statusCode,
					code: error.code,
				}),
			);
		reply.code(error.statusCode).send({
			code: error.code,
			message: error.message,
			details: {},
			request_id: request.id,
		});
	});
}
