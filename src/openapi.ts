import { Pool } from "pg";
import { randomBytes } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { buildApp } from "./app.js";
const app = buildApp({
	pool: new Pool(),
	secret: randomBytes(32).toString("hex"),
});
await app.ready();
await writeFile("openapi.json", `${JSON.stringify(app.swagger(), null, 2)}\n`);
await app.close();
