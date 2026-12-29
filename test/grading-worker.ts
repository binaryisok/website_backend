import { Pool } from "pg";
import { processOne } from "../src/workers/jobs.js";
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
try {
	await processOne(pool, {
		llm: {
			url: process.env.TEST_GRADING_URL!,
			secret: process.env.TEST_GRADING_SECRET!,
		},
	});
} finally {
	await pool.end();
}
