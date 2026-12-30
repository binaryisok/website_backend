import { worksheet } from "./worksheet.js";
import { JobFailure, runJob, type Authenticated } from "../clients/jobs.js";
import type { Pool } from "pg";
import type { Service } from "../clients/services.js";
import { storedTrace } from "../trace-context.js";
import {
	checkpointGrading,
	claim,
	defaultMaxAttempts,
	fail,
	type FailureReason,
	finish,
} from "../queue.js";
export type Services = {
	llm?: Service;
	pdf?: Authenticated;
};
export async function processOne(
	pool: Pool,
	{ llm, pdf }: Services,
	maxAttempts = defaultMaxAttempts,
) {
	const lease = await claim(
		pool,
		210,
		["worksheet", ...(llm ? ["evaluation"] : []), ...(pdf ? ["pdf"] : [])],
		maxAttempts,
	);
	if (!lease) return false;
	const { request, id } = lease;
	// The creating request's context, so downstream spans join its trace.
	const trace = storedTrace(lease.traceparent);
	const start = performance.now();
	let status = "error";
	let reason: FailureReason | undefined;
	try {
		let output: object;
		try {
			if (request.kind === "worksheet") output = worksheet(request);
			else if (request.kind === "evaluation" && llm) {
				const { feedback, pending } = await runJob(
					{ ...llm, owner: lease.account_id },
					id,
					{ script: request.script },
					lease.request_id ?? id,
					{
						remote: lease.grading_id,
						save: (remote, release) =>
							checkpointGrading(pool, lease, remote, release),
					},
					trace,
				);
				if (pending) {
					status = "checkpointed";
					return true;
				}
				if (
					typeof feedback !== "string" ||
					!feedback.trim() ||
					feedback.length > 65536 ||
					/[\uD800-\uDFFF]/u.test(feedback) ||
					feedback.includes("\0")
				)
					throw new JobFailure("invalid_output");
				output = { feedback };
			} else if (request.kind === "pdf" && pdf) {
				const { bytes } = await runJob(
					pdf,
					id,
					{ html: request.html },
					lease.request_id ?? id,
					undefined,
					trace,
				);
				if (!bytes?.subarray(0, 5).equals(Buffer.from("%PDF-")))
					throw new JobFailure("invalid_output");
				output = { pdf_base64: bytes.toString("base64") };
			} else throw Error();
		} catch (error) {
			reason =
				error instanceof JobFailure
					? error.reason
					: request.kind === "worksheet"
						? "internal_error"
						: "upstream_unavailable";
			status = (await fail(pool, lease, reason, maxAttempts)) || "lease_lost";
			return true;
		}
		status = (await finish(pool, lease, "succeeded", output))
			? "succeeded"
			: "lease_lost";
		return true;
	} finally {
		console.info(
			JSON.stringify({
				request_id: lease.request_id ?? id,
				...(trace ? { trace_id: trace.trace_id } : {}),
				account_id: lease.account_id,
				job_id: id,
				route: request.kind,
				status,
				...(reason ? { failure_reason: reason } : {}),
				duration_ms: performance.now() - start,
			}),
		);
	}
}
export function worker(
	pool: Pool,
	services: Services,
	maxAttempts = defaultMaxAttempts,
) {
	let stopped = false;
	let timer: NodeJS.Timeout;
	let running: Promise<void>;
	function run() {
		running = processOne(pool, services, maxAttempts)
			.catch(() => {
				if (!stopped)
					console.error(JSON.stringify({ event: "worker.poll_error" }));
				return false;
			})
			.then((busy) => {
				if (!stopped) timer = setTimeout(run, busy ? 0 : 500);
			});
	}
	run();
	return async () => {
		stopped = true;
		clearTimeout(timer);
		await running;
	};
}
