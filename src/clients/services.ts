import { createHmac, randomUUID } from "node:crypto";
export type Service = { url: string; secret: string };
export function sign(
	secret: string,
	method: string,
	path: string,
	body: string,
	owner?: string,
) {
	const timestamp = String(Math.floor(Date.now() / 1000));
	const nonce = randomUUID();
	return {
		...(owner === undefined ? {} : { "x-user-id": owner }),
		"x-timestamp": timestamp,
		"x-nonce": nonce,
		"x-signature": createHmac("sha256", secret)
			.update(
				[
					method,
					path,
					timestamp,
					nonce,
					...(owner === undefined ? [] : [owner]),
					body,
				].join("\n"),
			)
			.digest("hex"),
	};
}
export async function read(response: Response) {
	if (!response.ok || !response.body) {
		await response.body?.cancel();
		throw Error("Service failed");
	}
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const chunk of response.body) {
		size += chunk.length;
		if (size > 16 * 1024 * 1024) throw Error("Too large");
		chunks.push(Buffer.from(chunk));
	}
	return Buffer.concat(chunks);
}
