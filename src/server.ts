import { buildApp } from "./app.js";
const app = buildApp();
for (const signal of ["SIGINT", "SIGTERM"])
	process.once(signal, () => app.close());
await app.listen({ host: "0.0.0.0", port: Number(process.env.PORT ?? 3000) });
