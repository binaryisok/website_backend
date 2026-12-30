import assert from "node:assert/strict";
import { createPublicKey, generateKeyPairSync, verify } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { gzipSync } from "node:zlib";
import { errorCatalogue } from "../src/errors.js";
import {
	anchors,
	block,
	bucketOf,
	code,
	type Device,
	delta,
	doc,
	envelope,
	evict,
	fenced,
	type Manifest,
	manifestValid,
	pae,
	path,
	payloadType,
	rows,
	type Segment,
	sha,
	uuid,
	v1,
	v2,
	verifyManifest,
	verifySegment,
} from "./offline-packs-reference.js";

// Checks docs/design/offline-packs.md (OFF-1) against its own examples and
// against the reference verifier, delta and eviction rule.
test("the offline packs design covers every required topic", () => {
	for (const name of [
		"Summary",
		"Scope",
		"What exists today",
		"Threat model",
		"Manifest format",
		"Signing",
		"Delta updates",
		"Storage budget and eviction",
		"API",
		"Offline answers",
		"Retention, export and deletion",
		"Tests",
		"Open decisions",
		"Sources",
	])
		block("##", name);
	for (const name of [
		"Manifest fields",
		"Question entry fields",
		"Segment fields",
		"Envelope",
		"Keys and rotation",
		"Verification on the device",
		"Reject codes",
		"Test vector",
		"Eviction rule",
	])
		block("###", name);
	assert.match(doc, /`PACK_SIGNING_KEY`/);
	assert.match(doc, /Idempotency-Key/);
});

test("the example manifests follow the field tables and rules", () => {
	const fields = (name: string) =>
		rows(block("###", name)).map(([field]) => code(field));
	for (const m of [v1, v2]) {
		assert.deepEqual(Object.keys(m), fields("Manifest fields"));
		for (const q of m.questions)
			assert.deepEqual(Object.keys(q), fields("Question entry fields"));
		for (const s of m.segments)
			assert.deepEqual(Object.keys(s), fields("Segment fields"));
		assert.equal(m.format, "jee-pack.v1");
		assert.ok(manifestValid(m), `version ${m.version} breaks a rule`);
	}
	assert.equal(v2.pack_id, v1.pack_id);
	assert.equal(v2.version, v1.version + 1);
	// Changing one rule breaks the check, so the check is not vacuous.
	const moved = structuredClone(v1);
	moved.questions[0].bucket = (moved.questions[0].bucket + 1) % 16;
	assert.equal(manifestValid(moved), false);
	const unsorted = structuredClone(v1);
	unsorted.questions.reverse();
	assert.equal(manifestValid(unsorted), false);
	const orphan = structuredClone(v2);
	orphan.questions[1].assets = [];
	orphan.questions[3].assets = [];
	assert.equal(manifestValid(orphan), false);
});

test("the question record matches its manifest entry and segment rules", () => {
	const [line] = fenced("json", block("###", "Question records"));
	assert.equal(line.trim().split("\n").length, 1);
	const record = JSON.parse(line);
	const entry = v1.questions.find((q) => q.question_id === record.question_id);
	assert.ok(entry);
	assert.equal(record.revision_id, entry.revision_id);
	assert.deepEqual(
		record.assets.map((a: { sha256: string }) => a.sha256),
		entry.assets,
	);
	for (const a of entry.assets)
		assert.ok(record.stem_html.includes(`asset:${a}`));
	assert.equal(`${record.subject}.${record.chapter}`, v1.pack_id);
	assert.doesNotMatch(record.stem_html, /https?:/);
});

test("the test vector verifies and fails after any one-byte change", () => {
	const vector = block("###", "Test vector");
	const [text] = fenced("text", vector);
	const spki = Buffer.from(
		/SPKI DER, base64\): (\S+)/.exec(text)?.[1] ?? "",
		"base64",
	);
	const key = createPublicKey({ key: spki, format: "der", type: "spki" });
	assert.equal(key.asymmetricKeyDetails?.namedCurve, "prime256v1");
	const [envText] = fenced("json", vector);
	const env = JSON.parse(envText);
	assert.equal(/keyid: (\S+)/.exec(text)?.[1], sha(spki).slice(0, 16));
	assert.equal(env.signatures[0].keyid, sha(spki).slice(0, 16));
	const payload = Buffer.from(env.payload, "base64");
	const [, length, digest] =
		/payload: ([\d,]+) bytes, SHA-256 (\S+)/.exec(text) ?? [];
	assert.equal(Number(length.replace(/,/g, "")), payload.length);
	assert.equal(digest, sha(payload));
	assert.equal(payload.toString("utf8"), JSON.stringify(v1));
	const device = { keys: [key], pack: v1.pack_id, highest: 0 };
	assert.deepEqual(verifyManifest(envText, device).manifest, v1);
	for (const at of [0, 17, payload.length - 1]) {
		const changed = Buffer.from(payload);
		changed[at] ^= 1;
		const tampered = JSON.stringify({
			...env,
			payload: changed.toString("base64"),
		});
		assert.equal(verifyManifest(tampered, device).reject, "signature_invalid");
	}
	// The type is authenticated by the PAE: a near-identical type must not verify.
	const otherType = `${payloadType.slice(0, -1)}N`;
	const message = pae(otherType, payload);
	assert.equal(
		verify(
			"sha256",
			message,
			key,
			Buffer.from(env.signatures[0].sig, "base64"),
		),
		false,
	);
	assert.equal(
		verifyManifest(JSON.stringify({ ...env, payloadType: otherType }), device)
			.reject,
		"payload_type_unsupported",
	);
});

test("the reference verifier produces every documented reject code", () => {
	const table = rows(block("###", "Reject codes")).map(([c, step]) => [
		code(c),
		Number(step),
	]);
	const steps = block("###", "Verification on the device");
	const inSteps = [...steps.matchAll(/\[`([a-z_]+)`\]/g)].map((m) => m[1]);
	assert.deepEqual(
		table.map(([c]) => c),
		inSteps,
	);
	assert.equal(new Set(inSteps).size, inSteps.length);

	const { privateKey, publicKey } = generateKeyPairSync("ec", {
		namedCurve: "P-256",
	});
	const next = generateKeyPairSync("ec", { namedCurve: "P-256" });
	const stranger = generateKeyPairSync("ec", { namedCurve: "P-256" });
	const device = {
		keys: [publicKey, next.publicKey],
		pack: v1.pack_id,
		highest: 1,
	};
	const [line] = fenced("json", block("###", "Question records"));
	const raw = Buffer.from(`${line.trim()}\n`);
	const body = gzipSync(raw, { level: 9 });
	const record = JSON.parse(line);
	const segment: Segment = {
		sha256: sha(body),
		kind: "questions",
		bytes: body.length,
		raw_sha256: sha(raw),
		raw_bytes: raw.length,
		bucket: bucketOf(record.question_id),
		media_type: "application/x-ndjson",
	};
	const pack: Manifest = {
		...v1,
		question_count: 1,
		questions: v1.questions.filter((q) => q.question_id === record.question_id),
		segments: [
			segment,
			...v1.segments.filter(
				(s) => s.kind === "asset" && record.stem_html.includes(s.sha256),
			),
		],
	};
	pack.bytes = pack.segments.reduce((n, s) => n + s.bytes, 0);
	assert.ok(manifestValid(pack));

	const got = (text: string, d: Device = device) =>
		verifyManifest(text, d).reject ?? "ok";
	assert.equal(got(envelope(pack, [privateKey])), "ok");
	assert.equal(got(envelope(pack, [next.privateKey])), "ok");
	assert.equal(got(envelope(pack, [stranger.privateKey, privateKey])), "ok");
	assert.equal(got("{not json"), "envelope_malformed");
	assert.equal(
		got(
			JSON.stringify({ ...JSON.parse(envelope(pack, [privateKey])), extra: 1 }),
		),
		"envelope_malformed",
	);
	assert.equal(
		got(envelope(pack, [privateKey], "application/json")),
		"payload_type_unsupported",
	);
	assert.equal(got(envelope(pack, [stranger.privateKey])), "signature_invalid");
	assert.equal(
		got(envelope({ ...pack, format: "jee-pack.v2" }, [privateKey])),
		"format_unsupported",
	);
	assert.equal(
		got(envelope({ ...pack, bytes: pack.bytes + 1 }, [privateKey])),
		"manifest_invalid",
	);
	assert.equal(
		got(envelope(pack, [privateKey]), { ...device, pack: "physics.optics" }),
		"pack_mismatch",
	);
	assert.equal(
		got(envelope(pack, [privateKey]), { ...device, highest: 2 }),
		"version_rollback",
	);
	// The same version is accepted again only with the same payload.
	const same = { ...device, highestSha: sha(JSON.stringify(pack)) };
	assert.equal(got(envelope(pack, [next.privateKey]), same), "ok");
	assert.equal(
		got(envelope({ ...pack, title: "Optics" }, [privateKey]), same),
		"version_rollback",
	);

	assert.equal(verifySegment(segment, body), "ok");
	assert.equal(
		verifySegment(segment, body.subarray(0, -1)),
		"segment_size_mismatch",
	);
	const flipped = Buffer.from(body);
	flipped[20] ^= 1;
	assert.equal(verifySegment(segment, flipped), "segment_hash_mismatch");
	// A signed segment whose inflated size exceeds raw_bytes stops early.
	const bomb = gzipSync(Buffer.alloc(4 * 1048576));
	assert.equal(
		verifySegment(
			{ ...segment, sha256: sha(bomb), bytes: bomb.length, raw_bytes: 1024 },
			bomb,
		),
		"segment_raw_mismatch",
	);
});

test("the worked delta example matches the example manifests", () => {
	const text = block("###", "Worked example").replace(/\s+/g, " ");
	const d = delta(v1, v2);
	const n = (s: string) => Number(s.replace(/,/g, ""));
	const [, dl, dlBytes] =
		/downloads (\d+) segments, ([\d,]+) bytes/.exec(text) ?? [];
	const [, rm, rmBytes] =
		/deletes (\d+) segments, ([\d,]+) bytes/.exec(text) ?? [];
	assert.equal(n(dl), d.download.length);
	assert.equal(n(dlBytes), d.downloadBytes);
	assert.equal(n(rm), d.remove.length);
	assert.equal(n(rmBytes), d.removeBytes);
	assert.equal(
		n(
			/full download of version 2 would be ([\d,]+) bytes/.exec(text)?.[1] ??
				"",
		),
		v2.bytes,
	);
	assert.deepEqual(
		d.download.map((s) => s.bucket ?? s.sha256.slice(0, 8)),
		[8, 14, "a9b16700"],
	);
	assert.deepEqual(
		d.remove.map((s) => s.bucket ?? s.sha256.slice(0, 8)),
		[8, 14, 15, "52092ec1"],
	);
	// A figure another installed pack lists is kept.
	const other = {
		...v1,
		pack_id: "physics.wave_optics",
		segments: v1.segments.filter((s) => s.sha256.startsWith("52092ec1")),
	};
	assert.equal(delta(v1, v2, [other]).remove.length, 3);
	// One changed question changes exactly its bucket segment.
	const changedBuckets = new Set(
		v2.questions
			.filter((q) =>
				v1.questions.some(
					(p) =>
						p.question_id === q.question_id && p.revision_id !== q.revision_id,
				),
			)
			.map((q) => q.bucket),
	);
	for (const s of d.download.filter((x) => x.kind === "questions"))
		assert.ok(changedBuckets.has(s.bucket ?? -1));
});

test("the eviction example follows the eviction rule", () => {
	const section = block("###", "Eviction example");
	const budget = Number(/Budget (\d+) MB/.exec(section)?.[1]);
	const [packTable, caseTable] = section.split(/\n\n(?=\| Case)/);
	const packs = rows(packTable).map(([id, mb, pinned, open, last]) => ({
		id: code(id),
		mb: Number(mb),
		pinned: pinned === "yes",
		open: open === "yes",
		last,
	}));
	assert.equal(
		Number(/`used` is (\d+) MB/.exec(section)?.[1]),
		packs.reduce((n, p) => n + p.mb, 0),
	);
	const cases = rows(caseTable);
	assert.ok(cases.length >= 5);
	const results = new Set<string>();
	for (const [name, need, free, result] of cases) {
		const plan = evict(packs, budget, Number(need), Number(free));
		const expected = result.startsWith("refused")
			? null
			: [...result.matchAll(/`([^`]+)`/g)].map((m) => m[1]);
		assert.deepEqual(plan, expected, code(name));
		results.add(plan === null ? "refused" : String(plan.length));
	}
	// The cases cover no eviction, one, several and a refusal.
	assert.deepEqual([...results].sort(), ["0", "1", "2", "refused"]);
	const rule = block("###", "Eviction rule");
	assert.match(rule, /`free - need >= 512 MB`/);
	assert.match(rule, /pinned, open in a practice session, or being updated/);
});

test("the sync route and segment route keep the platform rules", () => {
	const answers = block("##", "Offline answers");
	const [batch] = fenced("json", answers);
	const item = JSON.parse(batch).attempts[0];
	assert.match(item.client_attempt_id, uuid);
	assert.ok(
		v1.questions.some(
			(q) =>
				q.question_id === item.question_id &&
				q.revision_id === item.revision_id,
		),
	);
	assert.deepEqual(
		rows(answers).map(([s]) => code(s)),
		["applied", "duplicate", "rejected"],
	);
	const api = block("##", "API");
	assert.match(api, /no `Content-Encoding`/);
	assert.match(api, /416/);
	// Every error the design names after a status is in the closed enum.
	const catalogue: Record<string, { statuses: readonly number[] }> =
		errorCatalogue;
	const pairs = [...doc.matchAll(/\b([45]\d\d)\s+`([A-Z_]+)`/g)];
	const named = new Set(pairs.map((m) => m[2]));
	assert.deepEqual([...named].sort(), [
		"BAD_REQUEST",
		"NOT_FOUND",
		"PAYLOAD_TOO_LARGE",
	]);
	for (const [, status, c] of pairs)
		assert.ok(
			catalogue[c]?.statuses.includes(Number(status)),
			`${status} ${c} is not in the error catalogue`,
		);
	assert.match(
		block("##", "Retention, export and deletion"),
		/`pack_attempts` is personal data/,
	);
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
		if (hash)
			assert.ok(anchors(readFileSync(file, "utf8")).has(hash), `#${hash}`);
	}
});

test("backlog items named in the design exist", () => {
	const backlog = readFileSync(
		new URL("../docs/IMPROVEMENTS.md", import.meta.url),
		"utf8",
	);
	const cited = new Set(doc.match(/\b(?!UTF-|SHA-|API-)[A-Z]{3}-\d+\b/g));
	for (const id of ["OFF-1", "CON-1"])
		assert.ok(cited.has(id), `${id} is not cited`);
	for (const id of cited)
		assert.ok(backlog.includes(`### ${id}: `), `${id} is not in the backlog`);
});
