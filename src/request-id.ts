import { randomUUID } from "node:crypto";

export function requestId(header: string | string[] | undefined) {
	return typeof header === "string" &&
		/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(header)
		? header
		: randomUUID();
}
