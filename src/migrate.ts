import { Pool } from "pg";
import { migrate } from "./db.js";

const connectionString = process.env.DATABASE_URL;
if (!connectionString) throw Error("DATABASE_URL required");
const pool = new Pool({ connectionString });
try {
	await migrate(pool);
} finally {
	await pool.end();
}
