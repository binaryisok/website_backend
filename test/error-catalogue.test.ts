import { Pool } from "pg";
import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { Ajv2020 } from "ajv/dist/2020.js";
import { buildApp } from "../src/app.js";
import { errorCatalogue, fault } from "../src/errors.js";

type Code = keyof typeof errorCatalogue;
const spec = JSON.parse(readFileSync("openapi.json", "utf8"));
const catalogue = errorCatalogue as Record<
	string,
	{ statuses: readonly number[]; description: string }
>;
const codes = Object.keys(catalogue);
const allowed = new Set(Object.values(catalogue).flatMap((e) => e.statuses));

function sources(dir: string): string[] {
	return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) return sources(path);
		return entry.name.endsWith(".ts") ? [path] : [];
	});
}

// Every place in src/ that produces an error envelope: fault(status, "CODE")
// and the one hand-built envelope reply.code(status).send({ code: "CODE" }).
function producedPairs() {
	const pairs: { file: string; status: number; code: string }[] = [];
	for (const file of sources("src")) {
		const text = readFileSync(file, "utf8");
		const calls = [...text.matchAll(/\bfault\(/g)].length;
		const definitions = [...text.matchAll(/function fault\b/g)].length;
		const literal = [
			...text.matchAll(/\bfault\(\s*([\w\s?:="]+?),\s*"([A-Z_]+)"/g),
		];
		assert.equal(
			literal.length,
			calls - definitions,
			`${file}: every fault() call needs literal statuses and a literal code`,
		);
		for (const [, status, code] of literal)
			for (const n of status.match(/\b\d{3}\b/g) ?? [])
				pairs.push({ file, status: Number(n), code });
		for (const [, status, code] of text.matchAll(
			/reply\.code\((\d{3})\)\.send\(\{\s*code:\s*"([A-Z_]+)"/g,
		))
			pairs.push({ file, status: Number(status), code });
	}
	return pairs;
}

test("openapi.json publishes the error code catalogue", () => {
	assert.deepEqual(spec["x-error-codes"], errorCatalogue);
	const code = spec.components.schemas.ApiError.properties.code;
	assert.deepEqual(code.enum, codes);
	for (const [name, entry] of Object.entries(catalogue)) {
		assert.ok(entry.statuses.length > 0, `${name} lists no status`);
		assert.ok(entry.description.length > 0, `${name} has no description`);
		for (const status of entry.statuses)
			assert.ok(status >= 400 && status < 600, `${name}: ${status}`);
		assert.ok(
			code.description.includes(
				`\`${name}\` (${entry.statuses.join(", ")}): ${entry.description}`,
			),
			`ApiError.code description misses ${name}`,
		);
	}
	// A status belongs to one code, so clients can rely on the pair.
	const owners = Object.values(catalogue).flatMap((e) => e.statuses);
	assert.equal(new Set(owners).size, owners.length);
});

test("every error the source produces is in the catalogue, and every catalogue entry is produced", () => {
	const pairs = producedPairs();
	assert.ok(pairs.length > 30, `found only ${pairs.length} error sites`);
	for (const { file, status, code } of pairs) {
		assert.ok(code in catalogue, `${file}: ${code} is not in the catalogue`);
		assert.ok(
			catalogue[code].statuses.includes(status),
			`${file}: ${code} is not catalogued for ${status}`,
		);
	}
	for (const [code, entry] of Object.entries(catalogue))
		for (const status of entry.statuses)
			assert.ok(
				pairs.some((p) => p.code === code && p.status === status),
				`${code} ${status} is catalogued but never produced`,
			);
});

test("every documented error response uses the envelope and a catalogued status", () => {
	let operations = 0;
	for (const [path, methods] of Object.entries(spec.paths))
		for (const [method, operation] of Object.entries(
			methods as Record<string, { responses: Record<string, unknown> }>,
		)) {
			operations++;
			const where = `${method.toUpperCase()} ${path}`;
			for (const range of ["4XX", "5XX"])
				assert.ok(
					range in operation.responses,
					`${where} does not document ${range}`,
				);
			for (const [status, response] of Object.entries(operation.responses)) {
				if (!/^[45]/.test(status)) continue;
				const body = response as {
					content: Record<string, { schema: { $ref: string } }>;
				};
				assert.equal(
					body.content["application/json"].schema.$ref,
					"#/components/schemas/ApiError",
					`${where} ${status}`,
				);
				if (/^\d{3}$/.test(status))
					assert.ok(
						allowed.has(Number(status)),
						`${where} documents ${status}, which no error code uses`,
					);
			}
		}
	assert.ok(operations > 0);
});

test("the error handler sends catalogued pairs that match the published envelope", async (t) => {
	const pool = new Pool();
	const app = buildApp({ pool, secret: randomBytes(32).toString("hex") });
	t.after(async () => {
		await app.close();
		await pool.end();
	});
	const pairs = Object.entries(catalogue).flatMap(([code, entry]) =>
		entry.statuses.map((status) => ({ code, status })),
	);
	for (const { code, status } of pairs)
		app.get(`/catalogue/${code}/${status}`, () => {
			throw fault(status as 400, code as "BAD_REQUEST", "Catalogued");
		});
	const raised = { 413: 413, 415: 415, 418: 400, 499: 400, 500: 500 };
	for (const status of Object.keys(raised))
		app.get(`/raised/${status}`, () => {
			throw Object.assign(new Error("private detail"), {
				statusCode: Number(status),
			});
		});
	app.get("/raised/plain", () => {
		throw new Error("private detail");
	});
	const validate = new Ajv2020().compile(spec.components.schemas.ApiError);
	const check = async (url: string) => {
		const res = await app.inject(url);
		const body: { code: Code; request_id: string } = res.json();
		assert.ok(validate(body), `${url}: ${JSON.stringify(validate.errors)}`);
		assert.ok(
			catalogue[body.code].statuses.includes(res.statusCode),
			`${url}: ${body.code} sent with ${res.statusCode}`,
		);
		assert.equal(body.request_id, res.headers["x-request-id"]);
		assert.ok(!res.body.includes("private detail"));
		return res;
	};
	for (const { code, status } of pairs) {
		const res = await check(`/catalogue/${code}/${status}`);
		assert.equal(res.statusCode, status);
		assert.equal(res.json().code, code);
	}
	for (const [status, expected] of Object.entries(raised))
		assert.equal((await check(`/raised/${status}`)).statusCode, expected);
	assert.equal((await check("/raised/plain")).statusCode, 500);
	assert.equal((await check("/missing")).statusCode, 404);
	assert.equal((await check("/v1/tutor")).statusCode, 426);
});
