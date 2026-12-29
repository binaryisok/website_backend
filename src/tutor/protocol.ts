import { Type as T, type Static, type TProperties } from "@sinclair/typebox";
import { Ajv } from "ajv";
const object = <P extends TProperties>(fields: P) =>
	T.Object(fields, { additionalProperties: false });
const id = T.String({ pattern: "^[a-zA-Z0-9_-]{1,80}$" });
const conversation_id = T.String({
	pattern: "^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$",
});
const event_id = T.Integer({ minimum: 1, maximum: 2147483647 });
const auth = object({
	type: T.Literal("auth"),
	access_token: T.String({ maxLength: 4096, minLength: 1 }),
	conversation_id,
	last_event_id: T.Optional(T.Integer({ minimum: 0, maximum: 2147483647 })),
});
const text = {
	type: T.Literal("text"),
	text: T.String({ pattern: "\\S", maxLength: 6000 }),
};
const voice = {
	type: T.Literal("voice"),
	audio: T.String({
		pattern: "^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$",
		minLength: 4,
		maxLength: 2560000,
	}),
};
const client_message_id = id;
const turn = { client_message_id };
const event = { ...turn, event_id };
export const client = T.Union([
	auth,
	object({ ...text, ...turn }),
	object({ ...voice, ...turn }),
]);
const chunk = {
	type: T.Union([
		T.Literal("delta"),
		T.Literal("transcript"),
		T.Literal("audio"),
	]),
	data: T.String({ maxLength: 1000000 }),
};
const answer = object(chunk);
export const server = T.Union([
	object({ type: T.Literal("ready"), conversation_id }),
	object({ ...event, ...chunk }),
	object({ ...event, type: T.Literal("done") }),
	object({ type: T.Literal("drain") }),
	object({ ...event, type: T.Literal("failed") }),
	object({
		type: T.Literal("error"),
		code: T.Union([
			T.Literal("BAD_REQUEST"),
			T.Literal("UNAUTHORIZED"),
			T.Literal("QUOTA"),
			T.Literal("BUSY"),
			T.Literal("CONFLICT"),
			T.Literal("INTERNAL_ERROR"),
		]),
		message: T.String(),
		details: object({}),
		request_id: T.String(),
	}),
]);
export type Client = Static<typeof client>;
export type Turn = Exclude<Client, { type: "auth" }>;
export type Answer = Static<typeof answer> | { type: "done" };
export type Server = Static<typeof server>;
const ajv = new Ajv();
export const validClient = ajv.compile<Client>(client);
export const validAnswer = ajv.compile<Static<typeof answer>>(answer);
export function parse(raw: string) {
	return JSON.parse(raw, (_key, value) => {
		if (
			typeof value === "string" &&
			(value.includes("\0") || /[\uD800-\uDFFF]/u.test(value))
		)
			throw Error();
		return value;
	}) as unknown;
}
