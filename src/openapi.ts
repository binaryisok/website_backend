import { Pool } from "pg";
import { randomBytes } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { buildApp } from "./app.js";
import { client, server } from "./tutor/protocol.js";

async function publish(path: string, value: unknown) {
	const generated = JSON.stringify(value, null, 2) + "\n";
	if (process.argv.includes("--check")) {
		if ((await readFile(path, "utf8")) !== generated)
			throw Error(
				`${path} is stale. Run npm run openapi and commit the generated files.`,
			);
		return;
	}
	await writeFile(path, generated);
}

const pool = new Pool();
const app = buildApp({
	pool,
	secret: randomBytes(32).toString("hex"),
});
try {
	await app.ready();
	await publish("openapi.json", app.swagger());
	for (const [name, value] of Object.entries({ client, server }))
		await publish(`contracts/tutor/${name}.json`, value);
} finally {
	await app.close();
	await pool.end();
}
