import { accounts } from "./account.js";
import { recovery } from "./recovery.js";
import { selfService } from "./self-service.js";
import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { jwtVerify, SignJWT } from "jose";
import type { Pool } from "pg";
import { passwordBudget } from "./admission.js";
import { fault } from "./errors.js";

type Credentials = { email: string; password: string };
type Account = { id: string; email: string; role: string; plan: string };
type Session = {
	id: string;
	account_id: string;
	refresh_id: string;
	expires_at: Date;
};
type ResolveSession = (
	request: FastifyRequest,
) => Promise<Account & { session_id: string }>;

const credentials = {
	type: "object",
	additionalProperties: false,
	required: ["email", "password"],
	properties: {
		email: {
			type: "string",
			format: "email",
			maxLength: 254,
			pattern: "^[^\\u0000]+$",
		},
		password: {
			type: "string",
			minLength: 12,
			maxLength: 128,
			writeOnly: true,
		},
	},
};
const token = { type: "string", minLength: 1, maxLength: 4096 };
const tokens = {
	type: "object",
	additionalProperties: false,
	required: ["access_token", "refresh_token"],
	properties: { access_token: token, refresh_token: token },
};
const account = {
	type: "object",
	additionalProperties: false,
	required: ["id", "email", "role", "plan"],
	properties: {
		id: { type: "string", format: "uuid" },
		email: { type: "string" },
		role: { type: "string", enum: ["student", "admin"] },
		plan: { type: "string", enum: ["free", "pro"] },
	},
};
const security = [{ bearerAuth: [] }];
const unauthorized = () =>
	fault(401, "UNAUTHORIZED", "Invalid credentials or session");

function hash(password: string, salt: Buffer) {
	return new Promise<Buffer>((resolve, reject) => {
		scrypt(
			password,
			salt,
			64,
			{ N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 },
			(error, result) => (error ? reject(error) : resolve(result)),
		);
	});
}

export async function authenticate(request: FastifyRequest): Promise<string> {
	return (await resolveSession(request)).id;
}

// The role comes from the accounts row on every request, never from a token claim.
export async function requireAdmin(request: FastifyRequest): Promise<string> {
	const current = await resolveSession(request);
	if (current.role !== "admin")
		throw fault(403, "UNAUTHORIZED", "Admin role required");
	return current.id;
}

function resolveSession(request: FastifyRequest) {
	return request.server.getDecorator<ResolveSession>("resolveSession")(request);
}

export async function auth(app: FastifyInstance, pool: Pool, secret: string) {
	const key = Buffer.from(secret);
	if (key.length < 32) throw new Error("JWT secret must be at least 32 bytes");
	const issuer = "website_backend";
	const allowed = passwordBudget(10);
	async function limit(request: FastifyRequest<{ Body: Credentials }>) {
		if (!allowed(request.body.email.toLowerCase()))
			throw fault(429, "CONFLICT", "Too many password attempts");
	}

	async function issue(session: Session) {
		function sign(audience: string) {
			return new SignJWT({ sid: session.id })
				.setProtectedHeader({ alg: "HS256" })
				.setIssuedAt()
				.setIssuer(issuer)
				.setAudience(audience)
				.setSubject(session.account_id);
		}
		return {
			access_token: await sign("access").setExpirationTime("15m").sign(key),
			refresh_token: await sign("refresh")
				.setJti(session.refresh_id)
				.setExpirationTime(Math.floor(session.expires_at.getTime() / 1000))
				.sign(key),
		};
	}

	async function verify(raw: string, audience: "access" | "refresh") {
		try {
			const { payload } = await jwtVerify(raw, key, {
				issuer,
				audience,
				algorithms: ["HS256"],
				requiredClaims: ["exp", "sub", "sid"],
			});
			if (
				typeof payload.sid !== "string" ||
				(audience === "refresh" && !payload.jti)
			)
				throw unauthorized();
			return payload;
		} catch {
			throw unauthorized();
		}
	}

	const resolve: ResolveSession = async (request) => {
		const header = request.headers.authorization;
		if (!header?.startsWith("Bearer ")) throw unauthorized();
		const current = await access(header.slice(7));
		request.accountId = current.id;
		return current;
	};
	async function access(token: string) {
		const claims = await verify(token, "access");
		const {
			rows: [current],
		} = await pool.query<Account & { session_id: string }>(
			"SELECT a.id,a.email,a.role,a.plan,s.id AS session_id FROM sessions s JOIN accounts a ON a.id=s.account_id WHERE s.id=$1 AND a.id=$2 AND s.expires_at>now()",
			[claims.sid, claims.sub],
		);
		if (!current) throw unauthorized();
		return current;
	}
	app.decorate("resolveSession", resolve);

	app.post<{ Body: Credentials & { client_surface: "web" | "android" } }>(
		"/v1/auth/register",
		{
			schemaErrorFormatter(issues) {
				for (const issue of issues) {
					const field =
						issue.params.missingProperty ?? issue.instancePath.slice(1);
					if (field === "age_attested" || field === "client_surface")
						return fault(
							422,
							"BAD_REQUEST",
							"18+ attestation and client surface required",
						);
				}
				return fault(400, "BAD_REQUEST", "Invalid request");
			},
			preHandler: limit,
			schema: {
				body: {
					...credentials,
					required: [...credentials.required, "age_attested", "client_surface"],
					properties: {
						...credentials.properties,
						age_attested: {
							description:
								"Required explicit confirmation that the registrant is 18 or older. Missing or invalid attestation or client_surface returns 422.",
							type: "boolean",
							enum: [true],
						},
						client_surface: { type: "string", enum: ["web", "android"] },
					},
				},
				response: {
					422: { $ref: "ApiError#" },
					201: {
						type: "object",
						additionalProperties: false,
						required: ["accepted"],
						properties: { accepted: { type: "boolean" } },
					},
				},
			},
		},
		async (request, reply) => {
			const salt = randomBytes(16);
			const digest = await hash(request.body.password, salt);
			await pool.query(
				`WITH created AS (
 INSERT INTO accounts(email,password_salt,password_hash,age_attested_at,client_surface) VALUES ($1,$2,$3,now(),$4)
 ON CONFLICT(email) DO NOTHING RETURNING id
) INSERT INTO notification_outbox(event,account_id)
 SELECT event,id FROM created,unnest(ARRAY['account.registered','email.verification']) AS event`,
				[
					request.body.email.toLowerCase(),
					salt,
					digest,
					request.body.client_surface,
				],
			);
			reply.code(201);
			return { accepted: true };
		},
	);

	async function checkPassword(request: FastifyRequest<{ Body: Credentials }>) {
		const {
			rows: [user],
		} = await pool.query<{
			id: string;
			password_salt: Buffer;
			password_hash: Buffer;
			restore_until: Date | null;
			restorable: boolean;
		}>(
			"SELECT id,password_salt,password_hash,deletion_requested_at+interval '30 days' AS restore_until,deletion_requested_at>now()-interval '30 days' AS restorable FROM accounts WHERE email=$1",
			[request.body.email.toLowerCase()],
		);
		const digest = await hash(
			request.body.password,
			user?.password_salt ?? randomBytes(16),
		);
		if (
			!user ||
			digest.length !== user.password_hash.length ||
			!timingSafeEqual(digest, user.password_hash)
		)
			throw unauthorized();
		request.accountId = user.id;
		return user;
	}
	accounts(app, pool, { credentials, limit, checkPassword });
	recovery(app, pool, { credentials, hash });
	selfService(app, pool, { credentials, hash, session: resolve });
	app.post<{ Body: Credentials }>(
		"/v1/auth/login",
		{
			preHandler: limit,
			schema: {
				body: credentials,
				description:
					"Returns an access and refresh token pair. Unknown email and incorrect password both return 401 UNAUTHORIZED. Pending deletion returns 403 after password verification. Attempt limits return 429.",
				response: {
					200: tokens,
					401: { $ref: "ApiError#" },
					403: { $ref: "ApiError#" },
					429: { $ref: "ApiError#" },
				},
			},
		},
		async (request) => {
			const user = await checkPassword(request);
			if (user.restore_until)
				throw fault(
					403,
					"UNAUTHORIZED",
					user.restorable
						? `Account scheduled for deletion. Restore before ${user.restore_until.toISOString()}`
						: "Account scheduled for deletion. Restore window closed.",
				);
			const {
				rows: [session],
			} = await pool.query<Session>(
				"INSERT INTO sessions(account_id) SELECT id FROM accounts WHERE id=$1 AND NOT pending_deletion FOR UPDATE RETURNING *",
				[user.id],
			);
			if (!session) throw unauthorized();
			request.accountId = session.account_id;
			return issue(session);
		},
	);

	app.post<{ Body: { refresh_token: string } }>(
		"/v1/auth/refresh",
		{
			schema: {
				body: {
					type: "object",
					required: ["refresh_token"],
					additionalProperties: false,
					properties: { refresh_token: token },
				},
				response: { 200: tokens },
			},
		},
		async (request) => {
			const claims = await verify(request.body.refresh_token, "refresh");
			// A concurrent refresh with the same token loses the compare-and-swap.
			const {
				rows: [session],
			} = await pool.query<Session>(
				"UPDATE sessions SET refresh_id=gen_random_uuid() WHERE id=$1 AND account_id=$2 AND refresh_id=$3 AND expires_at>now() RETURNING *",
				[claims.sid, claims.sub, claims.jti],
			);
			if (!session) {
				// Only a verified refresh JWT can revoke its own family.
				await pool.query("DELETE FROM sessions WHERE id=$1 AND account_id=$2", [
					claims.sid,
					claims.sub,
				]);
				throw unauthorized();
			}
			request.accountId = session.account_id;
			return issue(session);
		},
	);

	app.get(
		"/v1/auth/me",
		{ schema: { security, response: { 200: account } } },
		resolve,
	);
	app.post(
		"/v1/auth/logout",
		{ schema: { security, response: { 204: { type: "null" } } } },
		async (request, reply) => {
			const current = await resolveSession(request);
			await pool.query("DELETE FROM sessions WHERE id=$1", [
				current.session_id,
			]);
			return reply.code(204).send();
		},
	);
	return access;
}
