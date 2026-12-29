import { writeFile } from "node:fs/promises";
import { buildApp } from "./app.js";
const app = buildApp();
await app.ready();
await writeFile("openapi.json", `${JSON.stringify(app.swagger(), null, 2)}\n`);
await app.close();
