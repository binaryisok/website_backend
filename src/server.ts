import { buildApp } from "./app.js";
import { Pool } from "pg";
import { migrate } from "./db.js";
const { DATABASE_URL, JWT_SECRET } = process.env;
if (!DATABASE_URL || !JWT_SECRET)
	throw new Error("DATABASE_URL and JWT_SECRET required");
const pool = new Pool({ connectionString: DATABASE_URL });
const app = buildApp({ pool, secret: JWT_SECRET });
app.addHook("onClose", async () => pool.end());
await migrate(pool);
for (const signal of ["SIGINT", "SIGTERM"])
	process.once(signal, () => app.close());
await app.listen({ host: "0.0.0.0", port: Number(process.env.PORT ?? 3000) });
