import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { authenticate } from "./auth.js";

export const ledgerColumns = [
	"day",
	"tutor_turns",
	"worksheet_jobs",
	"evaluation_jobs",
	"pdf_jobs",
	"failed_jobs",
] as const;
export const ledgerFile = "usage-ledger.csv";

// One row per UTC day with usage. Every value is an ISO date or an integer,
// so no field needs quoting and no cell can start a spreadsheet formula.
const ledgerQuery = `SELECT coalesce(u.day,j.day)::text AS day,
 coalesce(u.turns,0)::int AS tutor_turns,coalesce(j.worksheet,0)::int AS worksheet_jobs,
 coalesce(j.evaluation,0)::int AS evaluation_jobs,coalesce(j.pdf,0)::int AS pdf_jobs,
 coalesce(j.failed,0)::int AS failed_jobs
 FROM (SELECT day,turns FROM tutor_usage WHERE account_id=$1 AND turns>0) u
 FULL JOIN (SELECT (created_at AT TIME ZONE 'UTC')::date AS day,
  count(*) FILTER (WHERE request->>'kind'='worksheet') AS worksheet,
  count(*) FILTER (WHERE request->>'kind'='evaluation') AS evaluation,
  count(*) FILTER (WHERE request->>'kind'='pdf') AS pdf,
  count(*) FILTER (WHERE status='failed') AS failed
  FROM jobs WHERE account_id=$1 GROUP BY 1) j ON j.day=u.day
 ORDER BY 1`;

export function toCsv(rows: Record<(typeof ledgerColumns)[number], unknown>[]) {
	return [ledgerColumns, ...rows.map((row) => ledgerColumns.map((c) => row[c]))]
		.map((fields) => `${fields.join(",")}\r\n`)
		.join("");
}

export function usageLedgerRoute(app: FastifyInstance, pool: Pool) {
	const error = { $ref: "ApiError#" };
	app.get(
		"/v1/usage/ledger",
		{
			schema: {
				operationId: "exportUsageLedger",
				security: [{ bearerAuth: [] }],
				description: `Signed-in account's usage ledger as a ${ledgerFile} attachment (RFC 4180, CRLF line endings, header row always present). Columns: ${ledgerColumns.join(", ")}. One row per UTC day with at least one admitted tutor turn or created job, oldest first. tutor_turns are admitted tutor turns. Job counts are jobs created that day by kind, and failed_jobs counts those of them that have failed. Jobs leave the ledger when retention deletes them. Minute model call and token totals are not included; read them from GET /v1/usage.`,
				response: {
					401: error,
					200: {
						description: `${ledgerFile} attachment`,
						headers: {
							"Content-Disposition": {
								type: "string",
								enum: [`attachment; filename="${ledgerFile}"`],
							},
							"Cache-Control": {
								type: "string",
								enum: ["private, no-store"],
							},
						},
						content: {
							"text/csv": {
								schema: {
									type: "string",
									description: `First line: ${ledgerColumns.join(",")}`,
								},
							},
						},
					},
				},
			},
		},
		async (req, res) => {
			const account = await authenticate(req);
			const { rows } = await pool.query(ledgerQuery, [account]);
			return res
				.header("Cache-Control", "private, no-store")
				.header("Content-Disposition", `attachment; filename="${ledgerFile}"`)
				.type("text/csv; charset=utf-8")
				.send(toCsv(rows));
		},
	);
}
