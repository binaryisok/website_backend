import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { jwtVerify, SignJWT } from "jose";
import type { Pool } from "pg";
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

function resolveSession(request: FastifyRequest) {
	return request.server.getDecorator<ResolveSession>("resolveSession")(request);
}

export function gradingIdentity(secret: string) {
	return (id: string) =>
		new SignJWT({})
			.setProtectedHeader({ alg: "HS256" })
			.setIssuer("website_backend")
			.setAudience("grading-identity")
			.setSubject(id)
			.setIssuedAt()
			.setExpirationTime("200s")
			.sign(Buffer.from(secret));
}
export async function auth(app: FastifyInstance, pool: Pool, secret: string) {
	const key = Buffer.from(secret);
	if (key.length < 32) throw new Error("JWT secret must be at least 32 bytes");
	const issuer = "website_backend";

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
		return access(header.slice(7));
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

	app.post<{ Body: Credentials }>(
		"/v1/auth/register",
		{ schema: { body: credentials, response: { 201: tokens } } },
		async (request, reply) => {
			const salt = randomBytes(16);
			const digest = await hash(request.body.password, salt);
			const {
				rows: [session],
			} = await pool.query<Session>(
				`WITH created AS (
     INSERT INTO accounts(email,password_salt,password_hash) VALUES ($1,$2,$3)
     ON CONFLICT(email) DO NOTHING RETURNING id
   ) INSERT INTO sessions(account_id) SELECT id FROM created RETURNING *`,
				[request.body.email.toLowerCase(), salt, digest],
			);
			if (!session) throw fault(409, "CONFLICT", "Account already exists");
			reply.code(201);
			return issue(session);
		},
	);

	app.post<{ Body: Credentials }>(
		"/v1/auth/login",
		{ schema: { body: credentials, response: { 200: tokens } } },
		async (request) => {
			const {
				rows: [user],
			} = await pool.query<{
				id: string;
				password_salt: Buffer;
				password_hash: Buffer;
			}>("SELECT id,password_salt,password_hash FROM accounts WHERE email=$1", [
				request.body.email.toLowerCase(),
			]);
			const digest = await hash(
				request.body.password,
				user?.password_salt ?? randomBytes(16),
			);
			if (!user || !timingSafeEqual(digest, user.password_hash))
				throw unauthorized();
			const {
				rows: [session],
			} = await pool.query<Session>(
				"INSERT INTO sessions(account_id) VALUES ($1) RETURNING *",
				[user.id],
			);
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
			if (!session) throw unauthorized();
			return issue(session);
		},
	);

	app.get(
		"/v1/auth/me",
		{ schema: { security, response: { 200: account } } },
		async (request) => {
			const header = request.headers.authorization;
			if (header?.startsWith("Bearer ")) {
				const verified = await jwtVerify(header.slice(7), key, {
					issuer,
					audience: "grading-identity",
					algorithms: ["HS256"],
					requiredClaims: ["exp", "sub"],
				}).catch(() => null);
				if (verified) {
					const {
						rows: [owner],
					} = await pool.query(
						"SELECT a.id,a.email,a.role,a.plan FROM accounts a JOIN jobs j ON j.account_id=a.id WHERE j.id=$1 AND j.status='running' AND j.request->>'kind'='evaluation'",
						[verified.payload.sub],
					);
					if (!owner) throw unauthorized();
					return owner;
				}
			}
			return resolveSession(request);
		},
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
