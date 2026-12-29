import { worksheet } from "./worksheet.js";
import { runJob, type Authenticated } from "../clients/jobs.js";
import type { Pool } from "pg";
import type { Service } from "../clients/services.js";
import { checkpointGrading, claim, finish } from "../queue.js";
export type Services = {
	llm?: Service;
	pdf?: Authenticated;
};
export async function processOne(pool: Pool, { llm, pdf }: Services) {
	const lease = await claim(pool, 210, [
		"worksheet",
		...(llm ? ["evaluation"] : []),
		...(pdf ? ["pdf"] : []),
	]);
	if (!lease) return false;
	const { request, id } = lease;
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
			);
			if (pending) return true;
			if (
				typeof feedback !== "string" ||
				!feedback.trim() ||
				feedback.length > 65536 ||
				/[\uD800-\uDFFF]/u.test(feedback) ||
				feedback.includes("\0")
			)
				throw Error();
			output = { feedback };
		} else if (request.kind === "pdf" && pdf) {
			const { bytes } = await runJob(
				pdf,
				id,
				{ html: request.html },
				lease.request_id ?? id,
			);
			if (!bytes?.subarray(0, 5).equals(Buffer.from("%PDF-"))) throw Error();
			output = { pdf_base64: bytes.toString("base64") };
		} else throw Error();
	} catch {
		await finish(pool, lease, "failed");
		return true;
	}
	await finish(pool, lease, "succeeded", output);
	return true;
}
export function worker(pool: Pool, services: Services) {
	let stopped = false;
	let timer: NodeJS.Timeout;
	let running: Promise<void>;
	function run() {
		running = processOne(pool, services)
			.catch(() => {
				console.error("Job processing failed");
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
