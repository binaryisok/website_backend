import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { Pool } from "pg";
import { migrate } from "../src/db.js";

const run = promisify(execFile);
// The image the platform stack runs (deploy/platform/stack/docker-compose.yml).
const PGVECTOR_IMAGE = "pgvector/pgvector:pg16";

const path = new URL("../docs/design/question-bank.md", import.meta.url);
const doc = readFileSync(path, "utf8");
const sql = readFileSync(
	new URL("../migrations/020_question_bank.sql", import.meta.url),
	"utf8",
);
const parent = readFileSync(
	new URL("../docs/design/content-pipeline.md", import.meta.url),
	"utf8",
);

const slug = (heading: string) =>
	heading
		.trim()
		.toLowerCase()
		.replace(/[^\p{L}\p{N} -]/gu, "")
		.replace(/ /g, "-");

const anchors = (text: string) =>
	new Set([...text.matchAll(/^#{1,6} (.+)$/gm)].map((m) => slug(m[1])));

function block(level: string, name: string, text = doc) {
	const start = text.search(new RegExp(`^${level} ${name}$`, "m"));
	assert.ok(start >= 0, `${name} section is missing`);
	const rest = text.slice(start + level.length + 1);
	const end = rest.search(new RegExp(`^#{1,${level.length}} `, "m"));
	return end < 0 ? rest : rest.slice(0, end);
}

function rows(text: string) {
	return text
		.split("\n")
		.filter((line) => /^\| `/.test(line))
		.map((line) =>
			line
				.split("|")
				.slice(1, -1)
				.map((cell) => cell.trim()),
		);
}

const codes = (cell: string) =>
	[...cell.matchAll(/`([a-z_]+)`/g)].map((m) => m[1]);

function fenced(language: string) {
	return [
		...doc.matchAll(
			new RegExp(`^\`\`\`${language}\\n([\\s\\S]*?)^\`\`\`$`, "gm"),
		),
	].map((m) => m[1]);
}

const parentStates = rows(
	block("##", "Review states", parent).split("### ")[0],
).map(([name]) => codes(name)[0]);
const openStates = ["draft", "in_review", "changes_requested", "approved"];

test("the question bank design covers every required topic", () => {
	for (const name of [
		"Summary",
		"Scope",
		"What exists today",
		"Changes to the parent design",
		"Schema",
		"Review states",
		"Import format",
		"Validation rules",
		"Import job",
		"How worksheets draw from the bank",
		"How PYQ papers draw from the bank",
		"API",
		"Tests",
		"Open decisions",
		"Sources",
	]) {
		block("##", name);
	}
	assert.ok(doc.split("\n").length < 600, "split the design before it grows");
	assert.ok(sql.split("\n").length < 600, "split the schema before it grows");
	const tables = sql.match(/^CREATE TABLE /gm)?.length;
	assert.match(doc, new RegExp(`adds ${tables} tables`));
});

test("review states match the parent design and the schema", () => {
	assert.equal(parentStates.length, 8);
	const table = rows(block("##", "Review states"));
	assert.deepEqual(
		table.map(([name]) => codes(name)[0]),
		parentStates,
	);
	for (const [name, visible, created] of table) {
		const state = codes(name)[0];
		assert.equal(visible === "Yes", state === "published", state);
		assert.equal(created === "Yes", state === "draft", state);
	}
	const lists = [...sql.matchAll(/state IN \(([^)]*)\)/g)].map((m) =>
		[...m[1].matchAll(/'([a-z_]+)'/g)].map((v) => v[1]),
	);
	const full = lists.filter((list) => list.length === 8);
	assert.equal(full.length, 4, "question, paper and both review_events CHECKs");
	for (const list of full) assert.deepEqual(list, parentStates);
	const open = lists.filter((list) => list.length === 4);
	assert.equal(open.length, 2, "one open-revision index per entity");
	for (const list of open) assert.deepEqual(list, openStates);
});

const checks = rows(block("##", "Validation rules").split("### ")[0]);
const checkCodes = new Set(checks.map(([code]) => codes(code)[0]));

test("validation check codes are closed, unique and used consistently", () => {
	assert.equal(checkCodes.size, checks.length, "duplicate check code");
	for (const [code, severity] of checks) {
		assert.match(code, /^`[a-z]+(_[a-z]+)*`$/);
		assert.ok(["error", "warning"].includes(severity), code);
	}
	const [result] = fenced("json");
	const parsed = JSON.parse(result);
	for (const entry of [...parsed.errors, ...parsed.warnings]) {
		assert.ok(checkCodes.has(entry.check), entry.check);
		assert.deepEqual(Object.keys(entry).sort(), [
			"check",
			"line",
			"pointer",
			"position",
			"type",
		]);
	}
	// Codes the prose relies on must be in the table.
	for (const code of [
		"open_revision_exists",
		"ref_duplicate",
		"math_unsupported",
		"taxonomy_unknown",
		"near_duplicate",
		"embedding_model_mismatch",
	]) {
		assert.ok(checkCodes.has(code), code);
	}
});

type Field = { required: boolean };
function fields(name: string) {
	const out = new Map<string, Field>();
	for (const [field, , required] of rows(block("###", name))) {
		out.set(field.replaceAll("`", ""), { required: required === "Yes" });
	}
	return out;
}
const formats: Record<string, Map<string, Field>> = {
	manifest: fields("Manifest"),
	question: fields("Question record"),
	paper: fields("Paper record"),
	asset: fields("Asset record"),
	key_revision: fields("Key revision record"),
};
const allowedTags = new Set(
	codes(checks.find(([code]) => code === "`html_disallowed`")?.[2] ?? ""),
);

function checkHtml(html: string, assets: Set<string>) {
	assert.ok(!html.includes("$"), "stored math uses \\( \\) and \\[ \\]");
	for (const [, close, tag, attrs] of html.matchAll(
		/<(\/?)([a-z]+)([^>]*)>/g,
	)) {
		assert.ok(allowedTags.has(tag), tag);
		if (close || !attrs.trim()) continue;
		assert.equal(tag, "img", `attributes on ${tag}`);
		const [, ref] = attrs.match(/^ src="asset:([0-9a-f]{64})"$/) ?? [];
		assert.ok(ref && assets.has(ref), attrs);
	}
}

test("the example bundles follow the documented format", () => {
	const bundles = fenced("jsonl").map((text) =>
		text
			.trimEnd()
			.split("\n")
			.map((line) => JSON.parse(line)),
	);
	assert.equal(bundles.length, 2);
	const papers = new Map<string, Map<string, string>>();
	for (const [manifest, ...records] of bundles) {
		assert.equal(manifest.type, "manifest");
		assert.equal(manifest.format, "jee-content.v1");
		assert.equal(manifest.record_count, records.length);
		const assets = new Set<string>();
		const questions = new Map<string, Record<string, unknown>>();
		const refs = new Set<string>();
		for (const record of [manifest, ...records]) {
			const format = formats[record.type];
			assert.ok(format, record.type);
			for (const key of Object.keys(record)) {
				assert.ok(format.has(key), `${record.type}.${key} is undocumented`);
			}
			for (const [key, { required }] of format) {
				if (required) assert.ok(key in record, `${record.type}.${key}`);
			}
			if (record.ref) {
				assert.ok(!refs.has(record.ref), "ref_duplicate");
				refs.add(record.ref);
			}
			if (record.type === "asset") {
				const digest = createHash("sha256")
					.update(Buffer.from(record.data, "base64"))
					.digest("hex");
				assert.equal(digest, record.sha256, "asset_hash_mismatch");
				assets.add(record.sha256);
			}
			if (record.type === "question") questions.set(record.ref, record);
		}
		for (const question of questions.values()) {
			const options = (question.options ?? []) as {
				label: string;
				html: string;
			}[];
			const answer = question.answer as { options?: string[]; value?: number };
			const listed = new Set(
				((question.assets ?? []) as { sha256: string; alt_text: string }[])
					.filter((asset) => asset.alt_text && assets.has(asset.sha256))
					.map((asset) => asset.sha256),
			);
			checkHtml(question.stem_html as string, listed);
			for (const [i, option] of options.entries()) {
				assert.equal(option.label, String.fromCharCode(65 + i), "option_label");
				checkHtml(option.html, listed);
			}
			if (["integer", "numerical"].includes(question.answer_type as string)) {
				assert.equal(options.length, 0, "options_count");
				assert.ok(Number.isFinite(answer.value), "answer_not_finite");
			} else {
				assert.ok(options.length >= 2 && options.length <= 6, "options_count");
				for (const label of answer.options ?? []) {
					assert.ok(
						options.some((o) => o.label === label),
						label,
					);
				}
			}
		}
		for (const paper of records.filter((r) => r.type === "paper")) {
			assert.equal(Number(paper.sat_on.slice(0, 4)), paper.year);
			const sections = new Map(
				paper.sections.map((s: { code: string }) => [s.code, s]),
			);
			const external = new Map<string, string>();
			for (const [i, item] of paper.items.entries()) {
				assert.equal(item.position, i + 1, "paper_positions");
				const section = sections.get(item.section) as {
					answer_types: string[];
				};
				assert.ok(section, "paper_section");
				const question = questions.get(item.question_ref);
				assert.ok(question, "ref_unknown");
				assert.ok(
					section.answer_types.includes(question.answer_type as string),
					"paper_section",
				);
				assert.ok(!external.has(item.external_ref));
				external.set(item.external_ref, question.answer_type as string);
			}
			const { exam, sat_on, shift, paper_no, language } = paper;
			papers.set(
				JSON.stringify({ exam, sat_on, shift, paper_no, language }),
				external,
			);
		}
		for (const key of records.filter((r) => r.type === "key_revision")) {
			const external = papers.get(JSON.stringify(key.paper));
			assert.ok(external, "key_target_unknown");
			assert.ok(external.has(key.external_ref), "key_target_unknown");
			assert.ok("answer" in key || "dropped" in key);
		}
	}
	assert.equal(bundles[0][0].source_id, bundles[1][0].source_id);
});

test("migration 020 applies on the platform pgvector image and enforces the design", {
	timeout: 120_000,
}, async (t) => {
	const password = randomBytes(16).toString("hex");
	const container = (
		await run("docker", [
			"run",
			"-d",
			"--rm",
			"--tmpfs",
			"/var/lib/postgresql/data",
			"-e",
			`POSTGRES_PASSWORD=${password}`,
			"-p",
			"127.0.0.1::5432",
			PGVECTOR_IMAGE,
		])
	).stdout.trim();
	const closers: (() => Promise<unknown>)[] = [
		() => run("docker", ["rm", "-f", container]),
	];
	t.after(async () => {
		for (const close of closers.reverse()) await close();
	});
	const port = (await run("docker", ["port", container, "5432/tcp"])).stdout
		.trim()
		.split(":")
		.pop();
	for (let i = 0; ; i++) {
		try {
			await run("docker", ["exec", container, "pg_isready", "-h", "127.0.0.1"]);
			break;
		} catch (error) {
			if (i > 60) throw error;
			await delay(500);
		}
	}
	const pool = new Pool({
		connectionString: `postgresql://postgres:${password}@127.0.0.1:${port}/postgres`,
	});
	closers.push(() => pool.end());
	for (let i = 0; ; i++) {
		try {
			await pool.query("SELECT 1");
			break;
		} catch (error) {
			if (i > 60) throw error;
			await delay(500);
		}
	}
	// A data directory made under musl (postgres:18-alpine) and opened by the
	// glibc pgvector image has no recorded collation version.
	await pool.query(
		"UPDATE pg_database SET datcollversion = NULL WHERE datname = current_database()",
	);
	await assert.rejects(migrate(pool), (error: { code: string }) => {
		assert.equal(error.code, "55000");
		return true;
	});
	const applied = await pool.query(
		"SELECT to_regclass('migrations') AS ledger, to_regclass('questions') AS questions",
	);
	assert.deepEqual(applied.rows[0], { ledger: null, questions: null });
	// The runbook fix restores a dump into a fresh database, which records it.
	await pool.query("CREATE DATABASE restored TEMPLATE template0");
	const restored = new Pool({
		connectionString: `postgresql://postgres:${password}@127.0.0.1:${port}/restored`,
	});
	closers.push(() => restored.end());
	await migrate(restored);
	const db = await restored.connect();
	closers.push(async () => db.release(true));
	await db.query("BEGIN");
	let point = 0;
	const rejects = async (
		statement: string,
		code: string,
		params: unknown[] = [],
	) => {
		const name = `s${point++}`;
		await db.query(`SAVEPOINT ${name}`);
		await assert.rejects(
			db.query(statement, params),
			(error: { code: string }) => {
				assert.equal(error.code, code, statement);
				return true;
			},
		);
		await db.query(`ROLLBACK TO SAVEPOINT ${name}`);
	};
	const vector = `[${Array.from({ length: 384 }, (_, i) => (i === 0 ? 1 : 0)).join(",")}]`;
	const one = async (statement: string, params: unknown[] = []) =>
		(await db.query(statement, params)).rows[0];
	const { id: source } = await one(
		"INSERT INTO content_sources(name,kind) VALUES ('test','original') RETURNING id",
	);
	await db.query(
		`INSERT INTO taxonomy_chapters(subject,chapter,title,taxonomy_version)
		 VALUES ('physics','electrostatics','Electrostatics',1),('chemistry','mole_concept','Mole concept',1)`,
	);
	const question = async (s: string) =>
		(
			await one(
				"INSERT INTO questions(slug,subject) VALUES ($1,'physics') RETURNING id",
				[s],
			)
		).id;
	const revision = (
		q: string,
		no: number,
		state: string,
		extra = { subject: "physics", chapter: "electrostatics" },
	) =>
		`INSERT INTO question_revisions(question_id,subject,revision_no,state,source_id,provenance,
		  stem_html,answer_type,answer,chapter,content_hash,html_bytes,math_spans,
		  embedding,embedding_model,published_at)
		 VALUES ('${q}','${extra.subject}',${no},'${state}','${source}','imported','<p>x</p>',
		  'integer','{"value":1}','${extra.chapter}',decode(repeat('ab',32),'hex'),8,0,
		  ${state === "published" ? `'${vector}','m',now()` : "NULL,NULL,NULL"}) RETURNING id`;

	const q1 = await question("q-one");
	const { id: live } = await one(revision(q1, 1, "published"));
	await db.query("UPDATE questions SET published_revision_id=$1 WHERE id=$2", [
		live,
		q1,
	]);
	await rejects(revision(q1, 2, "published"), "23505");
	await one(revision(q1, 2, "draft"));
	await rejects(revision(q1, 3, "in_review"), "23505");
	await rejects(revision(q1, 3, "archived"), "23514");
	await rejects(
		revision(q1, 3, "superseded", {
			subject: "chemistry",
			chapter: "mole_concept",
		}),
		"23503",
	);
	await rejects(
		revision(q1, 3, "superseded", { subject: "physics", chapter: "optics" }),
		"23503",
	);
	const q2 = await question("q-two");
	await one(revision(q2, 1, "draft"));
	await rejects(
		`UPDATE question_revisions SET state='published', published_at=now()
		 WHERE question_id='${q2}'`,
		"23514",
	);
	await rejects(
		"UPDATE questions SET published_revision_id=$1 WHERE id=$2",
		"23503",
		[live, q2],
	);
	await rejects(
		"INSERT INTO question_hashes VALUES (decode(repeat('ab',32),'hex'),$1),(decode(repeat('ab',32),'hex'),$2)",
		"23505",
		[q1, q2],
	);

	const paper = (shift: string) =>
		`INSERT INTO papers(exam,year,sat_on,shift,paper_no)
		 VALUES ('jee_advanced',2026,'2026-05-17',${shift},1) RETURNING id`;
	await one(paper("NULL"));
	await rejects(paper("NULL"), "23505");
	await rejects(paper("1"), "23514");

	await db.query(
		`INSERT INTO question_search(question_id,revision_id,subject,chapter,answer_type,
		 has_assets,html_bytes,math_spans,embedding,embedding_model)
		 VALUES ($1,$2,'physics','electrostatics','integer',false,8,0,$3,'m')`,
		[q1, live, vector],
	);
	const nearest = await one(
		"SELECT question_id FROM question_search ORDER BY embedding <=> $1 LIMIT 1",
		[vector],
	);
	assert.equal(nearest.question_id, q1);
	await rejects(
		`INSERT INTO review_events(entity,revision_id,action,from_state,to_state)
		 VALUES ('question',$1,'create','draft','draft')`,
		"23514",
		[live],
	);

	// finish() writes an outbox row per job, and the CHECK refuses this kind.
	const { id: account } = await one(
		"INSERT INTO accounts(email,password_salt,password_hash) VALUES ('a@example.com','\\x00','\\x00') RETURNING id",
	);
	await rejects(
		"INSERT INTO notification_outbox(event,account_id,job_id,job_kind) VALUES ('job.succeeded',$1,gen_random_uuid(),'content_import')",
		"23514",
		[account],
	);
	await db.query("ROLLBACK");
});

test("every external link is https and listed under sources", () => {
	const sources = block("##", "Sources");
	assert.match(sources, /Checked on \d{1,2} \w+ \d{4}/);
	const listed = new Set(
		[...sources.matchAll(/\]\((https:[^)]+)\)/g)].map((m) => m[1]),
	);
	for (const [, link] of doc.matchAll(/\]\(([a-z]+:[^)]*)\)/g)) {
		assert.match(link, /^https:\/\/[^\s/]+\.[^\s/]+\//, link);
		assert.ok(listed.has(link), `${link} is not listed under Sources`);
	}
});

test("relative links and anchors resolve", () => {
	for (const [, target, hash] of doc.matchAll(
		/\]\(([^)#:]*)(?:#([^)]*))?\)/g,
	)) {
		const file = target ? new URL(target, path) : path;
		assert.ok(existsSync(file), target);
		if (hash) {
			assert.ok(anchors(readFileSync(file, "utf8")).has(hash), `#${hash}`);
		}
	}
});

test("backlog items named in the design exist", () => {
	const backlog = readFileSync(
		new URL("../docs/IMPROVEMENTS.md", import.meta.url),
		"utf8",
	);
	const cited = new Set(doc.match(/\b(?!UTF-|SHA-)[A-Z]{3}-\d+\b/g));
	for (const id of ["CON-1", "CON-2", "CON-3"]) {
		assert.ok(cited.has(id), `${id} is not cited`);
	}
	for (const id of cited) {
		assert.ok(backlog.includes(`### ${id}: `), `${id} is not in the backlog`);
	}
});
