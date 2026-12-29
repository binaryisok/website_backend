import assert from "node:assert/strict";
import { createHash, type KeyObject, sign, verify } from "node:crypto";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";

// Parsing helpers and a reference verifier for docs/design/offline-packs.md
// (OFF-1), used by test/offline-packs-design.test.ts. The verifier follows the
// numbered device steps in the document, so a rule changed there changes here.
export const path = new URL("../docs/design/offline-packs.md", import.meta.url);
export const doc = readFileSync(path, "utf8");

export const slug = (heading: string) =>
	heading
		.trim()
		.toLowerCase()
		.replace(/[^\p{L}\p{N} -]/gu, "")
		.replace(/ /g, "-");

export const anchors = (text: string) =>
	new Set([...text.matchAll(/^#{1,6} (.+)$/gm)].map((m) => slug(m[1])));

export function block(level: string, name: string) {
	const start = doc.search(new RegExp(`^${level} ${name}$`, "m"));
	assert.ok(start >= 0, `${name} section is missing`);
	const rest = doc.slice(start + level.length + 1);
	const end = rest.search(new RegExp(`^#{1,${level.length}} `, "m"));
	return end < 0 ? rest : rest.slice(0, end);
}

export const rows = (text: string) =>
	text
		.split("\n")
		.filter((line) => /^\| `/.test(line))
		.map((line) =>
			line
				.split("|")
				.slice(1, -1)
				.map((cell) => cell.trim()),
		);

export const code = (cell: string) => /`([^`]+)`/.exec(cell)?.[1] ?? "";

export const fenced = (language: string, text = doc) =>
	[
		...text.matchAll(
			new RegExp(`^\`\`\`${language}\\n([\\s\\S]*?)^\`\`\`$`, "gm"),
		),
	].map((m) => m[1]);

export const sha = (data: Buffer | string) =>
	createHash("sha256").update(data).digest("hex");

export type Segment = {
	sha256: string;
	kind: string;
	bytes: number;
	raw_sha256: string;
	raw_bytes: number;
	bucket: number | null;
	media_type: string;
};
export type Entry = {
	question_id: string;
	revision_id: string;
	bucket: number;
	assets: string[];
};
export type Manifest = {
	format: string;
	pack_id: string;
	version: number;
	subject: string;
	chapter: string;
	question_count: number;
	bytes: number;
	questions: Entry[];
	segments: Segment[];
	[field: string]: unknown;
};

export const [v1, v2] = fenced("json", block("###", "Example manifests")).map(
	(text) => JSON.parse(text) as Manifest,
);
export const payloadType = "application/vnd.jee-pack.manifest.v1+json";
export const uuid =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const hex = /^[0-9a-f]{64}$/;
export const sorted = (list: string[]) =>
	list.every((item, i) => i === 0 || list[i - 1] < item);
export const bucketOf = (id: string) => Number.parseInt(sha(id)[0], 16);

// Step 5: every rule in "Manifest format".
export function manifestValid(m: Manifest) {
	const ids = m.questions.map((q) => q.question_id);
	const texts = m.segments.filter((s) => s.kind === "questions");
	const assets = m.segments.filter((s) => s.kind === "asset");
	const used = new Set(m.questions.flatMap((q) => q.assets));
	const buckets = new Set(m.questions.map((q) => q.bucket));
	const [subject, chapter] = m.pack_id.split(".");
	return (
		/^(physics|chemistry|mathematics)\.[a-z0-9]+(_[a-z0-9]+)*$/.test(
			m.pack_id,
		) &&
		m.subject === subject &&
		m.chapter === chapter &&
		Number.isInteger(m.version) &&
		m.version >= 1 &&
		m.question_count === m.questions.length &&
		m.question_count <= 2000 &&
		m.bytes === m.segments.reduce((n, s) => n + s.bytes, 0) &&
		m.bytes <= 67108864 &&
		sorted(ids) &&
		m.questions.every(
			(q) =>
				uuid.test(q.question_id) &&
				uuid.test(q.revision_id) &&
				q.bucket === bucketOf(q.question_id) &&
				q.assets.every((a) => assets.some((s) => s.sha256 === a)),
		) &&
		m.segments.every((s) => hex.test(s.sha256) && hex.test(s.raw_sha256)) &&
		new Set(m.segments.map((s) => s.sha256)).size === m.segments.length &&
		m.segments.every((s) => s.kind === "questions" || s.kind === "asset") &&
		texts.every(
			(s) =>
				s.bucket !== null &&
				buckets.has(s.bucket) &&
				s.bytes <= 1048576 &&
				s.raw_bytes <= 1048576 &&
				s.media_type === "application/x-ndjson",
		) &&
		texts.length === buckets.size &&
		sorted(texts.map((s) => String(s.bucket).padStart(2, "0"))) &&
		assets.every(
			(s) =>
				s.bucket === null &&
				s.sha256 === s.raw_sha256 &&
				s.bytes === s.raw_bytes &&
				s.bytes <= 2097152 &&
				["image/png", "image/jpeg"].includes(s.media_type) &&
				used.has(s.sha256),
		) &&
		sorted(assets.map((s) => s.sha256)) &&
		m.segments.every((s, i) => (s.kind === "questions") === i < texts.length)
	);
}

export const pae = (type: string, body: Buffer) =>
	Buffer.concat([
		Buffer.from(`DSSEv1 ${Buffer.byteLength(type)} ${type} ${body.length} `),
		body,
	]);

// `highestSha` is the payload SHA-256 of the highest accepted version.
export type Device = {
	keys: KeyObject[];
	pack: string;
	highest: number;
	highestSha?: string;
};

// Steps 1 to 7 of "Verification on the device".
export function verifyManifest(text: string, device: Device) {
	let payload: Buffer;
	let env: {
		payloadType: string;
		signatures: { keyid: string; sig: string }[];
	};
	try {
		env = JSON.parse(text);
		assert.deepEqual(Object.keys(env).sort(), [
			"payload",
			"payloadType",
			"signatures",
		]);
		payload = Buffer.from(
			(env as unknown as { payload: string }).payload,
			"base64",
		);
		assert.ok(env.signatures.length > 0);
	} catch {
		return { reject: "envelope_malformed" };
	}
	if (env.payloadType !== payloadType)
		return { reject: "payload_type_unsupported" };
	const message = pae(env.payloadType, payload);
	const ok = env.signatures.some((s) =>
		device.keys.some((key) =>
			verify("sha256", message, key, Buffer.from(s.sig, "base64")),
		),
	);
	if (!ok) return { reject: "signature_invalid" };
	let m: Manifest;
	try {
		m = JSON.parse(payload.toString("utf8"));
	} catch {
		return { reject: "manifest_invalid" };
	}
	if (m.format !== "jee-pack.v1") return { reject: "format_unsupported" };
	if (!manifestValid(m)) return { reject: "manifest_invalid" };
	if (m.pack_id !== device.pack) return { reject: "pack_mismatch" };
	if (
		m.version < device.highest ||
		(m.version === device.highest &&
			device.highestSha !== undefined &&
			device.highestSha !== sha(payload))
	)
		return { reject: "version_rollback" };
	return { manifest: m };
}

// Step 8.
export function verifySegment(s: Segment, body: Buffer) {
	if (body.length !== s.bytes) return "segment_size_mismatch";
	if (sha(body) !== s.sha256) return "segment_hash_mismatch";
	if (s.kind === "questions") {
		let raw: Buffer;
		try {
			raw = gunzipSync(body, { maxOutputLength: s.raw_bytes + 1 });
		} catch {
			return "segment_raw_mismatch";
		}
		if (raw.length !== s.raw_bytes || sha(raw) !== s.raw_sha256)
			return "segment_raw_mismatch";
	}
	return "ok";
}

export function envelope(m: object, keys: KeyObject[], type = payloadType) {
	const payload = Buffer.from(JSON.stringify(m));
	return JSON.stringify({
		payloadType: type,
		payload: payload.toString("base64"),
		signatures: keys.map((key) => ({
			keyid: "0000000000000000",
			sig: sign("sha256", pae(type, payload), key).toString("base64"),
		})),
	});
}

export function delta(from: Manifest, to: Manifest, others: Manifest[] = []) {
	const have = new Set(
		[from, ...others].flatMap((m) => m.segments.map((s) => s.sha256)),
	);
	const keep = new Set(
		[to, ...others].flatMap((m) => m.segments.map((s) => s.sha256)),
	);
	const download = to.segments.filter((s) => !have.has(s.sha256));
	const remove = from.segments.filter((s) => !keep.has(s.sha256));
	const sum = (list: Segment[]) => list.reduce((n, s) => n + s.bytes, 0);
	return {
		download,
		remove,
		downloadBytes: sum(download),
		removeBytes: sum(remove),
	};
}

export type Installed = {
	id: string;
	mb: number;
	pinned: boolean;
	open: boolean;
	last: string;
};

// "Eviction rule", with MB as the unit and only exclusive bytes.
export function evict(
	packs: Installed[],
	budget: number,
	need: number,
	free: number,
) {
	const reserve = 512;
	let used = packs.reduce((n, p) => n + p.mb, 0);
	const fits = (u: number, f: number) =>
		u + need <= budget && f - need >= reserve;
	if (fits(used, free)) return [];
	const order = packs
		.filter((p) => !p.pinned && !p.open)
		.sort((a, b) => a.last.localeCompare(b.last) || a.id.localeCompare(b.id));
	const plan: string[] = [];
	for (const p of order) {
		plan.push(p.id);
		used -= p.mb;
		free += p.mb;
		if (fits(used, free)) return plan;
	}
	return null;
}
