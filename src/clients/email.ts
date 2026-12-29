import { createHash, createHmac } from "node:crypto";

// A transactional email. id is the outbox row ID, stable across retries, for
// providers that deduplicate. Bodies are plain text.
export type EmailMessage = {
	id: string;
	to: string;
	subject: string;
	text: string;
};
// Resolves when the provider accepted the message; any throw is retried.
export type EmailProvider = { send(message: EmailMessage): Promise<void> };
export type EmailConfig = { provider: EmailProvider; links: URL };

const timeoutMs = 10000;
type Env = Record<string, string | undefined>;

const sha256 = (data: string) =>
	createHash("sha256").update(data).digest("hex");
const hmac = (key: string | Buffer, data: string) =>
	createHmac("sha256", key).update(data).digest();

export type AwsCredentials = {
	accessKeyId: string;
	secretAccessKey: string;
	sessionToken?: string;
};

// AWS Signature Version 4 for a request without a query string. Signs host,
// x-amz-date and the given headers (lowercase names). Returns the
// Authorization header value.
export function signV4(
	request: {
		method: string;
		url: URL;
		headers: Record<string, string>;
		body: string;
	},
	{
		credentials,
		region,
		service,
		date,
	}: {
		credentials: AwsCredentials;
		region: string;
		service: string;
		date: string;
	},
) {
	const day = date.slice(0, 8);
	const headers: Record<string, string> = {
		...request.headers,
		host: request.url.host,
		"x-amz-date": date,
	};
	const names = Object.keys(headers)
		.map((name) => name.toLowerCase())
		.sort();
	const lower = Object.fromEntries(
		Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v.trim()]),
	);
	const signed = names.join(";");
	const canonical = [
		request.method,
		request.url.pathname,
		"",
		...names.map((name) => `${name}:${lower[name]}`),
		"",
		signed,
		sha256(request.body),
	].join("\n");
	const scope = `${day}/${region}/${service}/aws4_request`;
	const toSign = ["AWS4-HMAC-SHA256", date, scope, sha256(canonical)].join(
		"\n",
	);
	let key = hmac(`AWS4${credentials.secretAccessKey}`, day);
	for (const part of [region, service, "aws4_request"]) key = hmac(key, part);
	const signature = createHmac("sha256", key).update(toSign).digest("hex");
	return `AWS4-HMAC-SHA256 Credential=${credentials.accessKeyId}/${scope}, SignedHeaders=${signed}, Signature=${signature}`;
}

// Amazon SES v2 SendEmail. endpoint is for tests; production derives it from
// the region.
export function sesProvider({
	region,
	from,
	credentials,
	endpoint = `https://email.${region}.amazonaws.com`,
}: {
	region: string;
	from: string;
	credentials: AwsCredentials;
	endpoint?: string;
}): EmailProvider {
	const url = new URL("/v2/email/outbound-emails", endpoint);
	return {
		async send(message) {
			const body = JSON.stringify({
				FromEmailAddress: from,
				Destination: { ToAddresses: [message.to] },
				Content: {
					Simple: {
						Subject: { Data: message.subject, Charset: "UTF-8" },
						Body: { Text: { Data: message.text, Charset: "UTF-8" } },
					},
				},
			});
			const date = new Date().toISOString().replace(/[-:]|\.\d{3}/g, "");
			const headers: Record<string, string> = {
				"content-type": "application/json",
				...(credentials.sessionToken
					? { "x-amz-security-token": credentials.sessionToken }
					: {}),
			};
			const authorization = signV4(
				{ method: "POST", url, headers, body },
				{ credentials, region, service: "ses", date },
			);
			const response = await fetch(url, {
				method: "POST",
				body,
				redirect: "error",
				signal: AbortSignal.timeout(timeoutMs),
				headers: { ...headers, "x-amz-date": date, authorization },
			});
			await response.body?.cancel();
			// Never surface provider diagnostics; they can echo the address.
			if (!response.ok) throw Error("Email provider rejected the message");
		},
	};
}

// Reads EMAIL_PROVIDER and its settings. Returns undefined when email is not
// configured, so the mail worker does not start.
export function emailConfig(env: Env = process.env): EmailConfig | undefined {
	const { EMAIL_PROVIDER, EMAIL_FROM, EMAIL_LINK_BASE_URL } = env;
	if (!EMAIL_PROVIDER) {
		if (EMAIL_FROM || EMAIL_LINK_BASE_URL)
			throw Error("EMAIL_PROVIDER required with EMAIL_FROM");
		return;
	}
	if (!EMAIL_FROM || !/^[^\s@<>]+@[^\s@<>]+$/.test(EMAIL_FROM))
		throw Error("EMAIL_FROM must be a plain email address");
	const links = new URL(EMAIL_LINK_BASE_URL ?? "");
	const local = ["localhost", "127.0.0.1"].includes(links.hostname);
	if (links.protocol !== "https:" && !(local && links.protocol === "http:"))
		throw Error("EMAIL_LINK_BASE_URL must be an https URL");
	if (EMAIL_PROVIDER === "ses") {
		const { AWS_REGION, AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY } = env;
		if (!AWS_REGION || !/^[a-z]{2}(-[a-z]+)+-\d$/.test(AWS_REGION))
			throw Error("AWS_REGION required for EMAIL_PROVIDER=ses");
		if (!AWS_ACCESS_KEY_ID || !AWS_SECRET_ACCESS_KEY)
			throw Error(
				"AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY required for EMAIL_PROVIDER=ses",
			);
		return {
			links,
			provider: sesProvider({
				region: AWS_REGION,
				from: EMAIL_FROM,
				credentials: {
					accessKeyId: AWS_ACCESS_KEY_ID,
					secretAccessKey: AWS_SECRET_ACCESS_KEY,
					sessionToken: env.AWS_SESSION_TOKEN || undefined,
				},
			}),
		};
	}
	throw Error("EMAIL_PROVIDER must be ses");
}
