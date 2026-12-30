import type { FastifyInstance } from "fastify";

// The closed error code catalogue. Each code lists every HTTP status the
// server may send it with. It is published in openapi.json as the root
// `x-error-codes` extension and in the ApiError `code` description, and
// test/error-catalogue.test.ts checks every fault() call against it.
export const errorCatalogue = {
	BAD_REQUEST: {
		statuses: [400, 422, 426],
		description:
			"The request failed validation: a malformed body, parameter, header or cursor (400), missing registration attestation or client surface (422), or a plain HTTP request to a WebSocket route (426).",
	},
	UNAUTHORIZED: {
		statuses: [401, 403],
		description:
			"Credentials are missing, invalid, expired or revoked (401), or the account may not perform the action: wrong current password, admin role or plan required, or the account is scheduled for deletion (403).",
	},
	CONFLICT: {
		statuses: [409, 429],
		description:
			"The request conflicts with current state, such as a duplicate email, a reused Idempotency-Key or an unavailable turn (409), or a quota or rate limit was reached (429, with Retry-After where the limit has a window).",
	},
	NOT_FOUND: {
		statuses: [404],
		description:
			"The route does not exist or the resource is not visible to the caller.",
	},
	INTERNAL_ERROR: {
		statuses: [500, 502, 503],
		description:
			"The server failed (500), a downstream service returned an error (502), or the database or a dependency is not available (503). Details are never exposed.",
	},
	PAYLOAD_TOO_LARGE: {
		statuses: [413],
		description: "The request body exceeds the route's size limit.",
	},
	UNSUPPORTED_MEDIA_TYPE: {
		statuses: [415],
		description: "The request Content-Type is not accepted by the route.",
	},
} as const satisfies Record<
	string,
	{ statuses: readonly number[]; description: string }
>;
type Catalogue = typeof errorCatalogue;
type Code = keyof Catalogue;
const codes = Object.keys(errorCatalogue) as Code[];
const codeDescription = [
	"Closed set; clients must treat it as exhaustive. Each code is sent only with the listed HTTP statuses (also published as `x-error-codes`).",
	"",
	...codes.map(
		(code) =>
			`- \`${code}\` (${errorCatalogue[code].statuses.join(", ")}): ${errorCatalogue[code].description}`,
	),
].join("\n");
class ApiError extends Error {
	constructor(
		readonly statusCode: number,
		readonly code: Code,
		message: string,
	) {
		super(message);
	}
}
export function fault<C extends Code>(
	status: Catalogue[C]["statuses"][number],
	code: C,
	message: string,
) {
	return new ApiError(status, code, message);
}
export function errors(app: FastifyInstance) {
	app.addSchema({
		$id: "ApiError",
		type: "object",
		additionalProperties: false,
		required: ["code", "message", "details", "request_id"],
		properties: {
			code: { type: "string", enum: codes, description: codeDescription },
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
		request.errorCode = error.code;
		reply.code(error.statusCode).send({
			code: error.code,
			message: error.message,
			details: {},
			request_id: request.id,
		});
	});
}
