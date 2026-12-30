import { setTimeout as delay } from "node:timers/promises";
import { sign, read, type Service } from "./services.js";
import { type Trace, traceHeaders } from "../trace-context.js";
export type Authenticated = Service & { bearer: string };
// A failure that a retry with the same idempotency key cannot fix.
export class JobFailure extends Error {
	constructor(readonly reason: "upstream_failed" | "invalid_output") {
		super(reason);
	}
}
export async function runJob(
	service: Authenticated | (Service & { owner: string }),
	id: string,
	input: { html: string } | { script: string },
	requestId = id,
	grading?: {
		remote: string | null;
		save: (id: string, release: boolean) => Promise<void>;
	},
	trace?: Trace,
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
					...traceHeaders(trace),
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
	const remote = grading?.remote;
	let job = JSON.parse(
		(
			await (remote
				? request(route + "/" + remote)
				: request(route, JSON.stringify(input)))
		).toString(),
	);
	const jobId = remote ?? job.id;
	if (
		typeof jobId !== "string" ||
		!/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(jobId)
	)
		throw new JobFailure("invalid_output");
	const path = `${route}/${jobId}`;
	let polls = 0;
	while (job.kind === (pdf ? "render" : "grading") && job.id === jobId) {
		if (job.status === "succeeded") {
			if (pdf)
				return { bytes: await request(path, undefined, "application/pdf") };
			return { feedback: job.result as unknown };
		}
		if (job.status !== "queued" && job.status !== "running") break;
		if (grading) {
			// Yield the worker periodically during long grading runs. The next
			// lease continues with GET, even if the previous worker was killed.
			if (!remote && !polls) await grading.save(jobId, false);
			if (++polls >= 10) {
				await grading.save(jobId, true);
				return { pending: true };
			}
		}
		await delay(pdf ? 250 : 1000, undefined, { signal });
		job = JSON.parse((await request(path)).toString());
	}
	// The service ended the job without success; it replays this answer.
	if (job.kind === (pdf ? "render" : "grading") && job.id === jobId)
		throw new JobFailure("upstream_failed");
	throw new JobFailure("invalid_output");
}
