import { jobs } from "./jobs.js";
import type { Pool } from "pg";
import { auth } from "./auth.js";
import Fastify from "fastify";
import swagger from "@fastify/swagger";
import { errors } from "./errors.js";
export function buildApp({ pool, secret }: { pool: Pool; secret: string }) {
	const app = Fastify({
		requestIdHeader: false,
		ajv: { customOptions: { removeAdditional: false, coerceTypes: false } },
	});
	errors(app);
	app.register(swagger, {
		openapi: {
			openapi: "3.1.0",
			components: {
				securitySchemes: {
					bearerAuth: { type: "http", scheme: "bearer", bearerFormat: "JWT" },
				},
			},
			info: { title: "Study API", version: "1.0.0" },
		},
		refResolver: {
			buildLocalReference(json, _base, _fragment, i) {
				return String(json.$id ?? i);
			},
		},
	});
	app.register(async (api) => {
		await auth(api, pool, secret);
		await jobs(api, pool);
		api.get(
			"/v1/health",
			{
				schema: {
					response: {
						200: {
							type: "object",
							required: ["status"],
							properties: { status: { type: "string", enum: ["ok"] } },
						},
					},
				},
			},
			async () => ({ status: "ok" }),
		);
	});
	return app;
}
