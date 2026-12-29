import { setTimeout as delay } from "node:timers/promises";
import { sign, read, type Service } from "./services.js";
export type Authenticated = Service & { bearer: string };
export async function runJob(
	service: Authenticated | (Service & { owner: string }),
	id: string,
	input: { html: string } | { script: string },
	requestId = id,
) {
	const pdf = "bearer" in service;
	if (pdf !== "html" in input) throw Error("Wrong job service");
	const route = pdf ? "/v1/renders" : "/internal/v1/grading";
	const signal = AbortSignal.timeout(pdf ? 30000 : 180000);
	async function request(
		path: string,
		body?: string,
		accept = "application/json",
	) {
		const method = body ? "POST" : "GET";
		return read(
			await fetch(new URL(path, service.url), {
				method,
				body,
				signal,
				redirect: "error",
				headers: {
					...(pdf ? { authorization: `Bearer ${service.bearer}` } : {}),
					"x-request-id": requestId,
					accept,
					...(body
						? { "content-type": "application/json", "idempotency-key": id }
						: {}),
					...sign(
						service.secret,
						method,
						path,
						body ?? "",
						pdf ? undefined : service.owner,
					),
				},
			}),
		);
	}
	let job = JSON.parse(
		(await request(route, JSON.stringify(input))).toString(),
	);
	const jobId = job.id;
	if (
		typeof jobId !== "string" ||
		!/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(jobId)
	)
		throw Error("Invalid job ID");
	const path = `${route}/${jobId}`;
	while (job.kind === (pdf ? "render" : "grading") && job.id === jobId) {
		if (job.status === "succeeded") {
			if (pdf)
				return { bytes: await request(path, undefined, "application/pdf") };
			return { feedback: job.result as unknown };
		}
		if (job.status !== "queued" && job.status !== "running") break;
		await delay(pdf ? 250 : 1000, undefined, { signal });
		job = JSON.parse((await request(path)).toString());
	}
	throw Error("Job failed");
}
