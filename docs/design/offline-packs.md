# Offline content packs for Android (OFF-1)

Status: proposed, 29 December 2026. Nothing in this document is implemented.
Backlog item: [OFF-1](../IMPROVEMENTS.md#off-1-versioned-offline-content-packs-for-android).
It builds on [question-bank.md](question-bank.md) (CON-1), which owns the
tables and the published read path that packs draw from, and on
[content-pipeline.md](content-pipeline.md), which owns the review states.
The Android side is built in 5thbrain-android under its own plan. This
document fixes the contract both sides build against: the manifest format,
signing, delta updates, the storage budget and eviction.

## Summary

- A pack holds the published questions of one taxonomy chapter, for example
  `physics.ray_optics`. Each build that changes content gets the next
  integer `version`. A build that changes nothing creates no version.
- A version is a signed manifest plus content-addressed segments. Question
  text lives in 16 gzip JSON Lines segments, one per bucket, chosen by the
  first hex digit of `sha256(question_id)`. Each figure is its own segment
  and keeps the CON-1 asset hash.
- The manifest is signed with ECDSA P-256 and SHA-256 inside a DSSE
  envelope. The private key comes from `PACK_SIGNING_KEY` in the
  environment. The app pins at most two public keys. ECDSA is used instead
  of Ed25519 because Android only offers Ed25519 from API 33.
- Delta updates need no patch format. The device fetches the new manifest,
  downloads the segments it does not have and deletes the ones no installed
  pack still lists. One changed question costs one bucket segment.
- Packs live in app-specific internal storage, outside SQLCipher and the
  cache directory, under a 500 MB default budget. Eviction removes whole
  unpinned packs, least recently opened first, only if the result fits.
  Otherwise the download is refused.
- Answers given offline sync back through `POST /v1/packs/attempts`, keyed
  by a client-generated ID per attempt, so a repeated batch applies once.

## Scope

In scope: the formats, signing and key rotation, device verification, the
build job, the download and sync routes, delta updates, storage and eviction.

Out of scope: the Android UI, practice scoring beyond right or wrong,
mastery and SRS scheduling from attempts, starter flashcards (see
[Open decisions](#open-decisions)), PYQ papers as packs, protecting content
from a signed-in user who wants to copy it, and rooted devices.

## What exists today

- No pack tables, routes or jobs exist. CON-1 has only its schema (migration
  `020_question_bank.sql`), so OFF-1 cannot start before its import job.
- Published content is reached through `questions.published_revision_id`.
  A revision's `content_hash`, `has_assets` and the `question_assets` rows
  keyed by SHA-256 come from
  [the CON-1 schema](question-bank.md#schema). HTML refers to figures as
  `asset:` plus the hex hash. Math already passes KaTeX 0.19 with
  `strict: "error"` and `trust: false`.
- `finish` in `src/queue.ts` writes a `notification_outbox` row for every
  finished job, and that table's CHECK allows only `worksheet`,
  `evaluation` and `pdf`. A `pack_build` job hits the same problem CON-1
  found for `content_import` ([What exists today in
  CON-1](question-bank.md#what-exists-today)), and gets the same fix.
- `jobs.account_id` is NOT NULL, so every job needs an account. Builds are
  therefore started by staff, not by a scheduler.
- The backend has no object store client. CON-1 keeps assets in
  PostgreSQL, and packs do the same.
- The backend does not register `@fastify/compress`. Segments must never
  get a `Content-Encoding` header, because OkHttp would then inflate them and
  the hash check would fail.

## Threat model

| Threat | Defence |
| --- | --- |
| A proxy, a cache or a bad storage layer changes a segment | Every segment is checked against the SHA-256 and size in the signed manifest before it is used |
| Someone serves a forged manifest | The DSSE signature must verify against a pinned key |
| Someone replays an old, validly signed version to bring back withdrawn content | The device stores the highest version seen per pack and rejects anything lower ([TUF rollback attack](https://theupdateframework.github.io/specification/latest/)) |
| A segment from another pack is swapped in | Segments are named by hash and only accepted if this manifest lists them |
| A segment inflates to a huge size | Inflation stops at the manifest's `raw_bytes`, and `raw_bytes` is capped |
| An attacker blocks updates so a withdrawn question stays visible (freeze attack) | Partly. Manifests and catalogs come over TLS from `/v1`. A device that never comes online keeps what it has, which is accepted for reference content |

Packs hold reference data only. Answers are personal data and stay in the
SQLCipher database.

## Pack identity and versions

- `pack_id` is `{subject}.{chapter}` with the CON-1 taxonomy slugs, and
  matches `^(physics|chemistry|mathematics)\.[a-z0-9]+(_[a-z0-9]+)*$`.
- A pack contains every question whose published revision has that subject
  and chapter, including `dropped` PYQ items with their flag.
- `version` starts at 1 and grows by 1. It identifies the manifest
  payload, so two different payloads never share a version. Re-signing for a
  key rotation keeps the version, because the payload is unchanged.
- The format string is `jee-pack.v1`. A device rejects any other value.
  A later format adds a new string, and `GET /v1/packs?format=` lets an
  older app ask only for formats it can read.

## Manifest format

The manifest is one JSON object, UTF-8, without a byte order mark, at most
262,144 bytes. Its payload is the compact serialization with keys in the
order below, as `JSON.stringify` writes it. The device never re-serializes
it: it parses exactly the bytes it verified.

### Manifest fields

| Field | Type | Rule |
| --- | --- | --- |
| `format` | string | `jee-pack.v1` |
| `pack_id` | string | As in [Pack identity and versions](#pack-identity-and-versions) |
| `version` | integer | 1 or more |
| `title` | string | The chapter title from the taxonomy, at most 120 characters |
| `subject` | string | Equal to the part of `pack_id` before the dot |
| `chapter` | string | Equal to the part of `pack_id` after the dot |
| `taxonomy_version` | integer | The CON-1 taxonomy version used |
| `katex_version` | string | The KaTeX minor version the content was checked with, `0.19` |
| `built_at` | string | RFC 3339 UTC time of the build snapshot, for display only |
| `question_count` | integer | Length of `questions`, at most 2,000 |
| `bytes` | integer | Sum of `bytes` over `segments`, at most 67,108,864 |
| `questions` | array | Question entries, sorted by `question_id`, IDs unique |
| `segments` | array | Segment entries: `questions` segments by `bucket`, then `asset` segments by `sha256` |

### Question entry fields

| Field | Type | Rule |
| --- | --- | --- |
| `question_id` | string | Lowercase UUID of the CON-1 question |
| `revision_id` | string | Lowercase UUID of its published revision at build time |
| `bucket` | integer | The first hex digit of `sha256(question_id)` as a number from 0 to 15, hashed over the lowercase UUID text |
| `assets` | array | Hex SHA-256 of each figure the record uses, each listed as an `asset` segment |

### Segment fields

| Field | Type | Rule |
| --- | --- | --- |
| `sha256` | string | Lowercase hex SHA-256 of the bytes as served and stored, unique in the manifest |
| `kind` | string | `questions` or `asset` |
| `bytes` | integer | Length as served. At most 1,048,576 for `questions` and 2,097,152 for `asset` |
| `raw_sha256` | string | Hex SHA-256 after inflation. Equal to `sha256` for `asset` |
| `raw_bytes` | integer | Length after inflation, at most 1,048,576 for `questions`. Equal to `bytes` for `asset` |
| `bucket` | integer or null | 0 to 15 for `questions`, one segment per used bucket. `null` for `asset` |
| `media_type` | string | `application/x-ndjson` for `questions`. `image/png` or `image/jpeg` for `asset` |

Every bucket named by a question entry has exactly one `questions` segment,
and no `questions` segment is empty. Every `asset` segment is used by at
least one question.

### Question records

A `questions` segment is a gzip member (RFC 1952) with no file name and an
mtime of 0. It inflates to JSON Lines: one record per question of that
bucket, sorted by `question_id`, LF line ends. Records copy the CON-1
revision fields a student sees:

```json
{"question_id":"3c9e7d21-8b4a-4e6f-b1c2-7a5d9e0f1a23","revision_id":"adfb5ac7-ec3b-4e25-a961-66bfb00d9f2c","slug":"ray-optics-mirror-focal-7k2q","subject":"physics","chapter":"ray_optics","topic":"spherical mirrors","subtopic":null,"difficulty":2,"answer_type":"single_correct","stem_html":"<p>An object sits 30 cm in front of a concave mirror of focal length 20 cm. Where is the image?</p><p><img src=\"asset:b4005adfea53d9a8fa0e70057f2284611c90cb60afcb248f54cf2cf2a3d22522\"></p>","options":[{"label":"A","html":"\\(60\\) cm in front"},{"label":"B","html":"\\(60\\) cm behind"},{"label":"C","html":"\\(12\\) cm in front"},{"label":"D","html":"\\(12\\) cm behind"}],"answer":{"options":["A"]},"solution_html":"<p>\\(\\frac{1}{v}+\\frac{1}{u}=\\frac{1}{f}\\) with \\(u=-30\\), \\(f=-20\\) gives \\(v=-60\\).</p>","one_line_solution":"\\(v=-60\\) cm, real and in front","concept":"Mirror formula","marks_hint":4,"key_status":null,"dropped":false,"source":{"exam":null,"year":null},"assets":[{"sha256":"b4005adfea53d9a8fa0e70057f2284611c90cb60afcb248f54cf2cf2a3d22522","alt_text":"Concave mirror with the object on the principal axis"}]}
```

The device renders HTML in a WebView with network access blocked, and
resolves `asset:` references to local segment files only. Packs include the
answer and solution, because offline practice checks answers on the device.

### Example manifests

Version 1 of the ray optics pack, five questions and two figures:

```json
{"format":"jee-pack.v1","pack_id":"physics.ray_optics","version":1,
 "title":"Ray optics","subject":"physics","chapter":"ray_optics",
 "taxonomy_version":1,"katex_version":"0.19",
 "built_at":"2027-01-04T02:00:00Z","question_count":5,"bytes":101638,
 "questions":[
  {"question_id":"0b6f2a4e-6c1d-4f3a-9a7e-2d4c8b1e5f60","revision_id":"08f39337-433c-42cc-ac3e-d0937cc84d72","bucket":6,"assets":[]},
  {"question_id":"3c9e7d21-8b4a-4e6f-b1c2-7a5d9e0f1a23","revision_id":"adfb5ac7-ec3b-4e25-a961-66bfb00d9f2c","bucket":8,"assets":["b4005adfea53d9a8fa0e70057f2284611c90cb60afcb248f54cf2cf2a3d22522"]},
  {"question_id":"5a1d3f8c-2e7b-4c9d-8f6a-1b3e5d7c9a01","revision_id":"770f0850-524d-46a2-aa7b-04273ab258a7","bucket":15,"assets":[]},
  {"question_id":"8e4b6c2a-9d1f-4a3e-b7c5-0f2d4e6a8b13","revision_id":"518077a0-6c41-44ab-afb2-79a823563c4f","bucket":14,"assets":["52092ec1cdc9e234bd80a65938b2d44aace6dd82b939a95e8ac7d21c35630221"]},
  {"question_id":"c7f1e3a5-4b8d-4e2f-9a6c-3d5b7f1e2a0a","revision_id":"ee9e0202-7eea-4471-aa81-e061f59469ef","bucket":6,"assets":["b4005adfea53d9a8fa0e70057f2284611c90cb60afcb248f54cf2cf2a3d22522"]}],
 "segments":[
  {"sha256":"c7ec4b514f58e5741dffb68721633777c4bb8dc9d5a869c23d6581d374a1d014","kind":"questions","bytes":9412,"raw_sha256":"69b37392b38f950d2b4420e959406ff526a627dc04de82b933cd2a35b3a38001","raw_bytes":31877,"bucket":6,"media_type":"application/x-ndjson"},
  {"sha256":"e6b8b9584169120740463a0f5f897b5aa3188ef0545cace5aca42076157ea5f2","kind":"questions","bytes":5120,"raw_sha256":"282f02e444a1997db32a697d28b008790207a104e81f2a0eae52a11232fe2aa3","raw_bytes":16394,"bucket":8,"media_type":"application/x-ndjson"},
  {"sha256":"8b7a0c4c43f2409dcf7a9587d2f11118d6c8092b859b02d068aa54c6b995201b","kind":"questions","bytes":4387,"raw_sha256":"7efa14352f4daf5d2e45c2737ead37701b56af3ee6ed1dc1e733c97a5c7f02ac","raw_bytes":13960,"bucket":14,"media_type":"application/x-ndjson"},
  {"sha256":"c591a95e28ad0f64275d57b5c81a132e068a500e94cc5c9d9eb5d1f04faeaeac","kind":"questions","bytes":3954,"raw_sha256":"bdddca65cb7e81b39dc0f0b50acf104e19ea5e1e5a9b95b240d012d5392a2a4b","raw_bytes":12011,"bucket":15,"media_type":"application/x-ndjson"},
  {"sha256":"52092ec1cdc9e234bd80a65938b2d44aace6dd82b939a95e8ac7d21c35630221","kind":"asset","bytes":30554,"raw_sha256":"52092ec1cdc9e234bd80a65938b2d44aace6dd82b939a95e8ac7d21c35630221","raw_bytes":30554,"bucket":null,"media_type":"image/png"},
  {"sha256":"b4005adfea53d9a8fa0e70057f2284611c90cb60afcb248f54cf2cf2a3d22522","kind":"asset","bytes":48211,"raw_sha256":"b4005adfea53d9a8fa0e70057f2284611c90cb60afcb248f54cf2cf2a3d22522","raw_bytes":48211,"bucket":null,"media_type":"image/png"}]}
```

Version 2, a week later. Question `5a1d3f8c` was withdrawn, `3c9e7d21` has a
corrected revision, and `8e4b6c2a` has a new revision with a new figure:

```json
{"format":"jee-pack.v1","pack_id":"physics.ray_optics","version":2,
 "title":"Ray optics","subject":"physics","chapter":"ray_optics",
 "taxonomy_version":1,"katex_version":"0.19",
 "built_at":"2027-01-11T02:00:00Z","question_count":4,"bytes":94633,
 "questions":[
  {"question_id":"0b6f2a4e-6c1d-4f3a-9a7e-2d4c8b1e5f60","revision_id":"08f39337-433c-42cc-ac3e-d0937cc84d72","bucket":6,"assets":[]},
  {"question_id":"3c9e7d21-8b4a-4e6f-b1c2-7a5d9e0f1a23","revision_id":"901fce4a-8eb6-480d-afca-2c022c213de7","bucket":8,"assets":["b4005adfea53d9a8fa0e70057f2284611c90cb60afcb248f54cf2cf2a3d22522"]},
  {"question_id":"8e4b6c2a-9d1f-4a3e-b7c5-0f2d4e6a8b13","revision_id":"44364a3a-f64c-4ed4-a641-00a576ba6721","bucket":14,"assets":["a9b167000c8471b534bbe6a37233980948b280a9dbdee2a6fb20ba9ebf48ee7e"]},
  {"question_id":"c7f1e3a5-4b8d-4e2f-9a6c-3d5b7f1e2a0a","revision_id":"ee9e0202-7eea-4471-aa81-e061f59469ef","bucket":6,"assets":["b4005adfea53d9a8fa0e70057f2284611c90cb60afcb248f54cf2cf2a3d22522"]}],
 "segments":[
  {"sha256":"c7ec4b514f58e5741dffb68721633777c4bb8dc9d5a869c23d6581d374a1d014","kind":"questions","bytes":9412,"raw_sha256":"69b37392b38f950d2b4420e959406ff526a627dc04de82b933cd2a35b3a38001","raw_bytes":31877,"bucket":6,"media_type":"application/x-ndjson"},
  {"sha256":"5dbe232748bac3dfe01a09f6849f7f93476dab8651d329f12e04e84bfcd75e44","kind":"questions","bytes":5233,"raw_sha256":"9423610cef4d43d348ea992121a05315dacef5ee51281bca3be3638d165674ff","raw_bytes":16820,"bucket":8,"media_type":"application/x-ndjson"},
  {"sha256":"4e0e346281c9a4ca178c684003f2ff12160aa622ff8119632ec51b8975226dea","kind":"questions","bytes":4471,"raw_sha256":"402a992273c723a4178d6559d38e9fc46ca819588e1c40bac15cb9ca823b0044","raw_bytes":14205,"bucket":14,"media_type":"application/x-ndjson"},
  {"sha256":"a9b167000c8471b534bbe6a37233980948b280a9dbdee2a6fb20ba9ebf48ee7e","kind":"asset","bytes":27306,"raw_sha256":"a9b167000c8471b534bbe6a37233980948b280a9dbdee2a6fb20ba9ebf48ee7e","raw_bytes":27306,"bucket":null,"media_type":"image/png"},
  {"sha256":"b4005adfea53d9a8fa0e70057f2284611c90cb60afcb248f54cf2cf2a3d22522","kind":"asset","bytes":48211,"raw_sha256":"b4005adfea53d9a8fa0e70057f2284611c90cb60afcb248f54cf2cf2a3d22522","raw_bytes":48211,"bucket":null,"media_type":"image/png"}]}
```

## Signing

### Envelope

`GET /v1/packs/{pack_id}/manifest` returns a DSSE JSON envelope:
`payloadType`, `payload` (standard base64 of the manifest bytes) and
`signatures`, a list of `{keyid, sig}`. The payload type is
`application/vnd.jee-pack.manifest.v1+json`. Each signature is ECDSA
P-256 with SHA-256 over the DSSE pre-authentication encoding:

```text
PAE = "DSSEv1" SP LEN(payloadType) SP payloadType SP LEN(payload) SP payload
```

`LEN` is the byte length in ASCII decimal and `SP` is one space. `sig` is
the ASN.1 DER signature in standard base64, which is what
`Signature.getInstance("SHA256withECDSA")` produces and accepts on Android
and what Node's `crypto.sign("sha256", ...)` produces by default. `keyid`
is the first 16 hex digits of the SHA-256 of the public key's
SubjectPublicKeyInfo DER. It only picks which key to try first.

The envelope is at most 524,288 bytes. The manifest route's `ETag` is the
payload SHA-256, so a re-signed envelope still matches a cached payload.

### Keys and rotation

- `PACK_SIGNING_KEY` holds a PKCS#8 PEM P-256 private key. The build worker
  starts only when it is set and valid. Readiness does not depend on it, so a
  stack without the key still passes the platform smoke run. The key and the
  signatures never appear in logs. Logs carry `pack_id`, `version`, `keyid`
  and counts.
- `PACK_SIGNING_KEY_NEXT` is optional. When set, every version is signed
  with both keys, and a backfill adds the second signature to every retained
  version. The envelope then holds two signatures.
- The app pins at most two public keys in its build config and accepts an
  envelope when any signature verifies against any pinned key.
- Planned rotation: generate the next key outside the repository, ship an
  app release that pins both keys, set `PACK_SIGNING_KEY_NEXT`, wait until
  the owner's adoption threshold is met, then make the next key the only
  key and remove the old one in a later app release.
- Compromise: stop using the key at once, re-sign retained versions with the
  next key and publish an app release without the compromised key. Apps that
  do not update still trust it, which is the limit of pinning without an
  online root of trust.

### Verification on the device

The device runs these steps in order and stops at the first failure, with
the reject code in brackets:

1. Parse the envelope as JSON with exactly the three fields, and decode the
   payload and every signature from base64 [`envelope_malformed`].
2. Check `payloadType` equals `application/vnd.jee-pack.manifest.v1+json`
   [`payload_type_unsupported`].
3. Build the PAE and verify each signature against each pinned key. At least
   one pair must verify [`signature_invalid`].
4. Parse the verified payload bytes, not a re-encoded copy, and check
   `format` [`format_unsupported`].
5. Check every rule in [Manifest format](#manifest-format), including
   sorting, bucket digits, sums and caps [`manifest_invalid`].
6. Check `pack_id` equals the pack the device asked for
   [`pack_mismatch`].
7. Check `version` is at least the highest version this device has accepted
   for this pack. Equal is allowed only with the same payload SHA-256, for
   re-signed envelopes [`version_rollback`].
8. For each downloaded segment, check its length equals `bytes`
   [`segment_size_mismatch`] and its SHA-256 equals `sha256`
   [`segment_hash_mismatch`]. For `questions` segments, inflate with a stop
   at `raw_bytes` + 1 bytes, and check the length and `raw_sha256`
   [`segment_raw_mismatch`].

### Reject codes

| Code | Step | Device action |
| --- | --- | --- |
| `envelope_malformed` | 1 | Discard, retry later |
| `payload_type_unsupported` | 2 | Discard, ask the user to update the app |
| `signature_invalid` | 3 | Discard, report the code without the payload |
| `format_unsupported` | 4 | Discard, ask the user to update the app |
| `manifest_invalid` | 5 | Discard, report the code |
| `pack_mismatch` | 6 | Discard, report the code |
| `version_rollback` | 7 | Discard and keep the installed version |
| `segment_size_mismatch` | 8 | Delete the partial file and download it again from byte 0, at most 3 times |
| `segment_hash_mismatch` | 8 | Delete the file and download it again, at most 3 times |
| `segment_raw_mismatch` | 8 | Delete the file and download it again, at most 3 times |

Codes stay in the device's own diagnostics. No backend route receives them.

### Test vector

This envelope signs the version 1 manifest above with a throwaway key made
for this document. Only the public key exists. Both implementations must
accept it and must reject it after any one byte of the payload or the
payload type changes.

```text
public key (SPKI DER, base64): MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEt0PXH2lbWlbYUJf84M4AglZBLTxv+IaMh8tg9wm8sOMFNv2wn0osjCgOiiBfrzINqFbbkzR5JhweAmVVa3i6GQ==
keyid: 4cdd122a8b37649e
payload: 2,635 bytes, SHA-256 7b21ba314255c3e085d54b7a8ae5a9a819fb29cec09c11d0d0b52a2fb71c4dde
```

```json
{
  "payloadType": "application/vnd.jee-pack.manifest.v1+json",
  "payload": "eyJmb3JtYXQiOiJqZWUtcGFjay52MSIsInBhY2tfaWQiOiJwaHlzaWNzLnJheV9vcHRpY3MiLCJ2ZXJzaW9uIjoxLCJ0aXRsZSI6IlJheSBvcHRpY3MiLCJzdWJqZWN0IjoicGh5c2ljcyIsImNoYXB0ZXIiOiJyYXlfb3B0aWNzIiwidGF4b25vbXlfdmVyc2lvbiI6MSwia2F0ZXhfdmVyc2lvbiI6IjAuMTkiLCJidWlsdF9hdCI6IjIwMjctMDEtMDRUMDI6MDA6MDBaIiwicXVlc3Rpb25fY291bnQiOjUsImJ5dGVzIjoxMDE2MzgsInF1ZXN0aW9ucyI6W3sicXVlc3Rpb25faWQiOiIwYjZmMmE0ZS02YzFkLTRmM2EtOWE3ZS0yZDRjOGIxZTVmNjAiLCJyZXZpc2lvbl9pZCI6IjA4ZjM5MzM3LTQzM2MtNDJjYy1hYzNlLWQwOTM3Y2M4NGQ3MiIsImJ1Y2tldCI6NiwiYXNzZXRzIjpbXX0seyJxdWVzdGlvbl9pZCI6IjNjOWU3ZDIxLThiNGEtNGU2Zi1iMWMyLTdhNWQ5ZTBmMWEyMyIsInJldmlzaW9uX2lkIjoiYWRmYjVhYzctZWMzYi00ZTI1LWE5NjEtNjZiZmIwMGQ5ZjJjIiwiYnVja2V0Ijo4LCJhc3NldHMiOlsiYjQwMDVhZGZlYTUzZDlhOGZhMGU3MDA1N2YyMjg0NjExYzkwY2I2MGFmY2IyNDhmNTRjZjJjZjJhM2QyMjUyMiJdfSx7InF1ZXN0aW9uX2lkIjoiNWExZDNmOGMtMmU3Yi00YzlkLThmNmEtMWIzZTVkN2M5YTAxIiwicmV2aXNpb25faWQiOiI3NzBmMDg1MC01MjRkLTQ2YTItYWE3Yi0wNDI3M2FiMjU4YTciLCJidWNrZXQiOjE1LCJhc3NldHMiOltdfSx7InF1ZXN0aW9uX2lkIjoiOGU0YjZjMmEtOWQxZi00YTNlLWI3YzUtMGYyZDRlNmE4YjEzIiwicmV2aXNpb25faWQiOiI1MTgwNzdhMC02YzQxLTQ0YWItYWZiMi03OWE4MjM1NjNjNGYiLCJidWNrZXQiOjE0LCJhc3NldHMiOlsiNTIwOTJlYzFjZGM5ZTIzNGJkODBhNjU5MzhiMmQ0NGFhY2U2ZGQ4MmI5MzlhOTVlOGFjN2QyMWMzNTYzMDIyMSJdfSx7InF1ZXN0aW9uX2lkIjoiYzdmMWUzYTUtNGI4ZC00ZTJmLTlhNmMtM2Q1YjdmMWUyYTBhIiwicmV2aXNpb25faWQiOiJlZTllMDIwMi03ZWVhLTQ0NzEtYWE4MS1lMDYxZjU5NDY5ZWYiLCJidWNrZXQiOjYsImFzc2V0cyI6WyJiNDAwNWFkZmVhNTNkOWE4ZmEwZTcwMDU3ZjIyODQ2MTFjOTBjYjYwYWZjYjI0OGY1NGNmMmNmMmEzZDIyNTIyIl19XSwic2VnbWVudHMiOlt7InNoYTI1NiI6ImM3ZWM0YjUxNGY1OGU1NzQxZGZmYjY4NzIxNjMzNzc3YzRiYjhkYzlkNWE4NjljMjNkNjU4MWQzNzRhMWQwMTQiLCJraW5kIjoicXVlc3Rpb25zIiwiYnl0ZXMiOjk0MTIsInJhd19zaGEyNTYiOiI2OWIzNzM5MmIzOGY5NTBkMmI0NDIwZTk1OTQwNmZmNTI2YTYyN2RjMDRkZTgyYjkzM2NkMmEzNWIzYTM4MDAxIiwicmF3X2J5dGVzIjozMTg3NywiYnVja2V0Ijo2LCJtZWRpYV90eXBlIjoiYXBwbGljYXRpb24veC1uZGpzb24ifSx7InNoYTI1NiI6ImU2YjhiOTU4NDE2OTEyMDc0MDQ2M2EwZjVmODk3YjVhYTMxODhlZjA1NDVjYWNlNWFjYTQyMDc2MTU3ZWE1ZjIiLCJraW5kIjoicXVlc3Rpb25zIiwiYnl0ZXMiOjUxMjAsInJhd19zaGEyNTYiOiIyODJmMDJlNDQ0YTE5OTdkYjMyYTY5N2QyOGIwMDg3OTAyMDdhMTA0ZTgxZjJhMGVhZTUyYTExMjMyZmUyYWEzIiwicmF3X2J5dGVzIjoxNjM5NCwiYnVja2V0Ijo4LCJtZWRpYV90eXBlIjoiYXBwbGljYXRpb24veC1uZGpzb24ifSx7InNoYTI1NiI6IjhiN2EwYzRjNDNmMjQwOWRjZjdhOTU4N2QyZjExMTE4ZDZjODA5MmI4NTliMDJkMDY4YWE1NGM2Yjk5NTIwMWIiLCJraW5kIjoicXVlc3Rpb25zIiwiYnl0ZXMiOjQzODcsInJhd19zaGEyNTYiOiI3ZWZhMTQzNTJmNGRhZjVkMmU0NWMyNzM3ZWFkMzc3MDFiNTZhZjNlZTZlZDFkYzFlNzMzYzk3YTVjN2YwMmFjIiwicmF3X2J5dGVzIjoxMzk2MCwiYnVja2V0IjoxNCwibWVkaWFfdHlwZSI6ImFwcGxpY2F0aW9uL3gtbmRqc29uIn0seyJzaGEyNTYiOiJjNTkxYTk1ZTI4YWQwZjY0Mjc1ZDU3YjVjODFhMTMyZTA2OGE1MDBlOTRjYzVjOWQ5ZWI1ZDFmMDRmYWVhZWFjIiwia2luZCI6InF1ZXN0aW9ucyIsImJ5dGVzIjozOTU0LCJyYXdfc2hhMjU2IjoiYmRkZGNhNjVjYjdlODFiMzlkYzBmMGI1MGFjZjEwNGUxOWVhNWUxZTVhOWI5NWIyNDBkMDEyZDUzOTJhMmE0YiIsInJhd19ieXRlcyI6MTIwMTEsImJ1Y2tldCI6MTUsIm1lZGlhX3R5cGUiOiJhcHBsaWNhdGlvbi94LW5kanNvbiJ9LHsic2hhMjU2IjoiNTIwOTJlYzFjZGM5ZTIzNGJkODBhNjU5MzhiMmQ0NGFhY2U2ZGQ4MmI5MzlhOTVlOGFjN2QyMWMzNTYzMDIyMSIsImtpbmQiOiJhc3NldCIsImJ5dGVzIjozMDU1NCwicmF3X3NoYTI1NiI6IjUyMDkyZWMxY2RjOWUyMzRiZDgwYTY1OTM4YjJkNDRhYWNlNmRkODJiOTM5YTk1ZThhYzdkMjFjMzU2MzAyMjEiLCJyYXdfYnl0ZXMiOjMwNTU0LCJidWNrZXQiOm51bGwsIm1lZGlhX3R5cGUiOiJpbWFnZS9wbmcifSx7InNoYTI1NiI6ImI0MDA1YWRmZWE1M2Q5YThmYTBlNzAwNTdmMjI4NDYxMWM5MGNiNjBhZmNiMjQ4ZjU0Y2YyY2YyYTNkMjI1MjIiLCJraW5kIjoiYXNzZXQiLCJieXRlcyI6NDgyMTEsInJhd19zaGEyNTYiOiJiNDAwNWFkZmVhNTNkOWE4ZmEwZTcwMDU3ZjIyODQ2MTFjOTBjYjYwYWZjYjI0OGY1NGNmMmNmMmEzZDIyNTIyIiwicmF3X2J5dGVzIjo0ODIxMSwiYnVja2V0IjpudWxsLCJtZWRpYV90eXBlIjoiaW1hZ2UvcG5nIn1dfQ==",
  "signatures": [{"keyid":"4cdd122a8b37649e","sig":"MEYCIQCtoFB7RvVXv/h8xIWN1pC1ncJRLVsdBeSjqZz/6PMZEgIhAOEOxD3dkC4mOcTUG++lcVRwkgaY2Eq95mAj7xH82Aq5"}]
}
```

## Delta updates

### Building a version

`POST /v1/admin/packs/builds` with `{pack_id}` and an `Idempotency-Key`
creates a `pack_build` job and returns 202. `requireAdmin` guards it, like
the CON-1 admin routes. The worker claims one `pack_build` job at a time
with a 600-second lease and:

1. Reads, in one `REPEATABLE READ` read-only transaction, every question of
   the chapter with a published revision, and the revision's assets.
2. Builds the records, assigns buckets and serializes each bucket. For each
   bucket it computes `raw_sha256` first. If `pack_segments` already has that
   `raw_sha256`, it reuses the stored gzip bytes and their `sha256`, so a
   new zlib version does not change unchanged buckets. Otherwise it
   compresses at level 9.
3. Compares `questions` and `segments` with the current version. If both
   are equal, it finishes `succeeded` with `{"pack_id": ..., "version": N,
   "unchanged": true}` and writes nothing else.
4. Otherwise, in one transaction: locks the `packs` row, inserts new
   segments with `ON CONFLICT DO NOTHING`, inserts version N + 1 with its
   payload and signatures, moves `packs.current_version` and calls `finish`
   with the same client. `finish` writes no `notification_outbox` row for
   this kind, and `jobKinds` in `src/admin.ts` gains `pack_build`.

A pack over 2,000 questions, 64 MB or 1 MB of raw text in one bucket fails
the job with `pack_too_large` in the result and creates no version. The
owner then splits the chapter in the taxonomy.

Publishing or withdrawing a revision sets `packs.dirty_since` in the same
transaction, and a committed build clears it. `{"dirty": true}` instead of a
`pack_id` builds every dirty pack in one job. The withdraw route of the review
API creates that build itself under the withdrawing staff account, with the
Idempotency-Key `withdraw:{revision_id}`, so wrong content leaves packs at once.

Tables, in a migration after 014: `packs`, `pack_segments` (`sha256` PK,
`raw_sha256` UNIQUE, sizes, `media_type`, `body` bytea), `pack_versions`
(payload bytes and SHA-256, counts, `published_at`), `pack_version_segments`
and `pack_signatures` (`keyid`, `sig`). `body` uses `SET STORAGE EXTERNAL`,
because segments are already compressed and uncompressed out-of-line values
let `substring` read only the chunks a range request needs
([PostgreSQL TOAST](https://www.postgresql.org/docs/current/storage-toast.html)).
Asset segments copy the `question_assets` bytes, so a pack never depends on
the state of a CON-1 row.

The server keeps the current version and every version published in the
last 30 days, with their segments. A daily cleanup deletes older versions and
then segments no retained version lists.

### Updating on the device

A periodic WorkManager job, and the app on start when online, read
`GET /v1/packs` with `If-None-Match`. For each installed pack whose
`version` is higher than the installed one:

1. Fetch and verify the new manifest (steps 1 to 7). Store it as
   `pending_version` and record the new highest version seen.
2. Hide at once every installed question that is not in the new manifest.
   Withdrawn content disappears even if the segments cannot be downloaded
   yet. Questions with a new revision keep showing the old one until step 5.
3. Compute `need`: the `bytes` of segments in the new manifest that are not
   on the device in any pack. Run the [eviction rule](#eviction-rule) for
   `need`.
4. Download each missing segment into `staging/{sha256}.part` with
   WorkManager constraints: unmetered network unless the user allowed mobile
   data, and storage not low. Resume a partial file with `Range:
   bytes={size}-` and `If-Range` set to the stored `ETag`. Verify (step 8)
   and rename into `segments/{sha256}`.
5. In one Room transaction, point the pack at the new version, replace its
   segment references and clear `pending_version`.
6. Delete every file in `segments/` that no installed pack references, and
   every staging file that no pending version lists.

A crash before step 5 leaves the old version usable and the staging files
resumable. A crash after it leaves only garbage for step 6 on the next
start. A segment that returns 404 means the server dropped that version.
The device then restarts at step 1 with the current version.

### Worked example

From version 1 to version 2 of the example manifests, the device downloads
3 segments, 37,010 bytes: buckets 8 and 14 and the new figure `a9b16700`. It
then deletes 4 segments, 44,015 bytes: the old buckets 8, 14 and 15 and the
figure `52092ec1`, unless another installed pack lists that figure. Bucket 6
and figure `b4005adf` are kept. A full download of version 2 would be 94,633
bytes.

## Storage budget and eviction

### Where packs live

- Segments: `filesDir/packs/segments/{sha256}`, read-only after rename.
  Partial downloads: `filesDir/packs/staging/{sha256}.part`. This is
  app-specific internal storage, encrypted with file-based encryption on
  Android 10 and later and private to the app
  ([Android app-specific files](https://developer.android.com/training/data-storage/app-specific)).
- Not `cacheDir`, because the system may delete cache files when storage
  is low, which would break a pack in the middle of offline practice.
- Not in SQLCipher, because the content is signed public reference data.
  Room (SQLCipher) holds the state: installed and pending version, the
  verified payload and signatures, the highest version seen, segment
  references, `installed_at`, `last_opened_at`, `pinned`, and pending
  attempts.
- Sign-out and account deletion delete every pack file and row, so the
  device keeps the empty library that the release journey in
  [RELEASE.md](../RELEASE.md) checks after sign-out.
  Pending attempts are synced first if the device is online. Otherwise the
  app warns that they will be lost.

### Budget

- The user picks a budget of 250 MB, 500 MB, 1 GB or 2 GB. The default is
  500 MB. MB here is 10^6 bytes.
- `used` is the size of every file under `filesDir/packs`, counting a
  shared segment once.
- The device keeps a reserve of 512 MB free for the rest of the phone. Free
  space is `StorageManager.getAllocatableBytes`, which counts cache the
  system can clear. Before writing a segment the app calls
  `allocateBytes` on the open file
  ([StorageManager](https://developer.android.com/reference/android/os/storage/StorageManager)).
- The pack list shows each pack's download size from `GET /v1/packs`, and
  the update size as `need`. The server caps a pack at 64 MB. A chapter of
  300 text questions with 60 figures of 80 KB is about 6 MB, so the default
  budget holds the whole syllabus at that density.

### Eviction rule

Inputs: `need`, `budget`, `used`, `free` and the installed packs. A pack is
protected while it is pinned, open in a practice session, or being updated.
The rest are candidates, ordered by `last_opened_at` (or `installed_at` if
never opened), oldest first, then by `pack_id`.

1. A download fits when `used + need <= budget` and
   `free - need >= 512 MB`.
2. If it fits, evict nothing.
3. Otherwise walk the candidates in order and add each to the plan. A pack
   frees the bytes of segments that no other installed pack references.
   After each addition, test the fit with `used - freed` and
   `free + freed`. Stop at the first plan that fits.
4. If no plan fits, evict nothing and refuse the download, showing how many
   bytes are missing.
5. Otherwise delete the planned packs, then download.

Eviction never removes part of a pack, never runs in the background and
removes no answers, which live in Room and reference revision IDs.

### Eviction example

Budget 500 MB and `used` is 470 MB. All bytes are exclusive to their pack.

| Pack | MB | Pinned | Open | Last opened |
| --- | --- | --- | --- | --- |
| `physics.ray_optics` | 120 | yes | no | 2027-01-10 |
| `chemistry.mole_concept` | 150 | no | no | 2026-12-20 |
| `mathematics.matrices` | 90 | no | no | 2027-01-08 |
| `physics.kinematics` | 110 | no | yes | 2027-01-11 |

| Case | Need MB | Free MB | Result |
| --- | --- | --- | --- |
| `fits` | 20 | 4000 | evicts none |
| `evict_one` | 80 | 4000 | evicts `chemistry.mole_concept` |
| `evict_two` | 200 | 4000 | evicts `chemistry.mole_concept`, `mathematics.matrices` |
| `too_big` | 300 | 4000 | refused, evicts none |
| `device_full` | 20 | 400 | evicts `chemistry.mole_concept` |

## API

All routes need a signed-in account. Every signed-in account may download
every pack until the owner decides otherwise. Errors use the existing
envelope and codes, and OFF-1 adds no code.

| Operation | Route | Notes |
| --- | --- | --- |
| List packs | `GET /v1/packs` | `{packs: [{pack_id, title, subject, chapter, format, version, payload_sha256, bytes, question_count, published_at}]}` for packs with a version, at most one per taxonomy chapter, so no paging. Weak `ETag` over the list, `Cache-Control: private, no-cache` |
| Manifest | `GET /v1/packs/{pack_id}/manifest` | The current DSSE envelope. `ETag` is the quoted payload SHA-256. 404 `NOT_FOUND` for an unknown pack |
| Segment | `GET` and `HEAD /v1/packs/segments/{sha256}` | See below |
| Sync attempts | `POST /v1/packs/attempts` | See [Offline answers](#offline-answers) |
| Build | `POST /v1/admin/packs/builds` | Admin, `Idempotency-Key`, 202 with the job |

The segment route serves only segments of retained versions, as
`application/octet-stream` with no `Content-Encoding`. It sends a strong
`ETag` equal to the quoted `sha256`, `Accept-Ranges: bytes` and
`Cache-Control: private, max-age=31536000, immutable`. `If-None-Match` with
that tag returns 304. Range support follows
[RFC 9110](https://www.rfc-editor.org/rfc/rfc9110.html): one range
(`a-b`, `a-` or `-n`) returns 206 with `Content-Range`. A request with
several ranges gets the whole segment with 200, which the RFC allows. An
`If-Range` that does not match returns 200 with the whole segment. An
unsatisfiable range returns 416 with `Content-Range: bytes */{length}` and
the envelope with `BAD_REQUEST`.

## Offline answers

The device gives each answer a random UUID `client_attempt_id` when the
student submits it, and stores it in Room. When online it sends batches of at
most 200:

```json
{"attempts":[{"client_attempt_id":"6f1c0b9e-2a4d-4c8e-9b7f-3e5a1d2c4b60","pack_id":"physics.ray_optics","pack_version":1,"question_id":"3c9e7d21-8b4a-4e6f-b1c2-7a5d9e0f1a23","revision_id":"adfb5ac7-ec3b-4e25-a961-66bfb00d9f2c","response":{"options":["A"]},"answered_at":"2027-01-05T17:42:10Z","duration_ms":48000}]}
```

The route needs no `Idempotency-Key`, because it creates no job and each
item carries its own key. In one transaction it inserts each item into
`pack_attempts` with `ON CONFLICT (account_id, client_attempt_id) DO
NOTHING`, marks it with the CON-1 marking module against the named
revision, and returns one result per item in request order:

| Status | Meaning |
| --- | --- |
| `applied` | Stored now, with `correct` |
| `duplicate` | Stored before with the same content, with the stored `correct` |
| `rejected` | Not stored, with `reason`: `revision_unknown`, `response_invalid` (wrong shape for the answer type), `time_invalid` (more than 5 minutes ahead, or older than `RETENTION_DAYS`) or `id_reused` (same ID, different content) |

A revision that was superseded or withdrawn after the answer is still
accepted, because the student answered what the pack showed. The device
deletes items that came back `applied`, `duplicate` or `rejected`, and keeps
the rest for the next batch. A batch over 200 items or 256 KB is 400
`BAD_REQUEST` or 413 `PAYLOAD_TOO_LARGE`, and nothing is stored.

## Retention, export and deletion

- Packs, versions and segments are reference data. `RETENTION_DAYS` does not
  apply to them, as [content-pipeline.md](content-pipeline.md#retention-export-and-deletion)
  says for content.
- `pack_attempts` is personal data. It expires with `RETENTION_DAYS` by
  `received_at`, appears in the account export, cascades on account deletion
  and is added to `src/erasure.ts`. The purge row count in
  `test/routes.test.ts` grows accordingly.
- Analytics and notifications record nothing for packs in this design.

## Tests

The OFF-1 implementation is done when these exist and pass:

- **Unit.** Bucket assignment, deterministic serialization of records and
  manifests, reuse of stored gzip bytes by `raw_sha256`, the size caps, the
  delta computation and the eviction rule on the examples in this document.
- **Contract.** The manifest and the envelope have JSON Schemas under
  `contracts/packs/`, and the example manifests validate. The test vector
  verifies, and fails after a one-byte change, with Node in this repository
  and with `SHA256withECDSA` in 5thbrain-android. The new operations are in
  `openapi.json` and the route inventory, and oasdiff reports no breaking
  change.
- **Integration on PostgreSQL.** A build after an import and publish signs a
  version that verifies. A second build is `unchanged`. Changing one question
  changes one bucket. Withdrawing a question removes it from the next
  version. Range requests return the right bytes for `a-b`, `a-`, `-n`,
  several ranges, a stale `If-Range` and an unsatisfiable range, with no
  `Content-Encoding`. Two identical attempt batches store each item once,
  and a reused ID with new content is `id_reused`. Attempts appear in the
  export and disappear on erasure and after `RETENTION_DAYS`.
- **Android, in 5thbrain-android.** A tampered segment and a tampered
  manifest are rejected with the codes above. An older version is rejected.
  An update killed mid-download resumes and leaves the old version usable.
  Airplane-mode practice works from an installed pack.

## Open decisions

1. **Rights for offline copies.** The rights basis CON-1 records for
   publishing must also cover copies kept on devices. Until the owner
   records that per source, as a flag on `content_sources`, builds skip the
   source's questions.
2. **Plan gating.** Packs are open to every signed-in account in this
   design. If the owner limits them to a plan, the list and segment routes
   check the plan from the `accounts` table, as the tutor does.
3. **Starter flashcards.** The backlog mentions them, but no reviewed
   flashcard content exists in CON-1. A `cards` segment kind would come
   with a reviewed source, as a new format string.
4. **Key adoption threshold.** The share of active app versions that must
   pin the next key before the old one is dropped.
5. **minSdk.** If 5thbrain-android moves to API 33 or later, Ed25519 becomes
   available through `Signature`, and a `jee-pack.v2` envelope could use it.
   ECDSA works on every API level the app could target today.

## Sources

Checked on 29 December 2026. Source text is paraphrased.

- DSSE, [Protocol](https://github.com/secure-systems-lab/dsse/blob/master/protocol.md) (PAE, multi-signature verification, KEYID only as a hint)
- Android, [Signature](https://developer.android.com/reference/java/security/Signature) (ECDSA from API 11, Ed25519 from API 33)
- Android, [StorageManager](https://developer.android.com/reference/android/os/storage/StorageManager) (`getAllocatableBytes`, `allocateBytes`)
- Android, [Access app-specific files](https://developer.android.com/training/data-storage/app-specific) (internal storage encrypted on Android 10 and later, cache files may be removed)
- Android, [Define work requests](https://developer.android.com/develop/background-work/background-tasks/persistent/getting-started/define-work) (WorkManager constraints)
- IETF, [RFC 9110 HTTP Semantics](https://www.rfc-editor.org/rfc/rfc9110.html) (`ETag`, `Range`, `If-Range`, 206 and 416)
- IETF, [RFC 1952 GZIP file format](https://www.rfc-editor.org/rfc/rfc1952.html)
- The Update Framework, [Specification](https://theupdateframework.github.io/specification/latest/) (rollback and freeze attacks)
- PostgreSQL, [TOAST](https://www.postgresql.org/docs/current/storage-toast.html) (`EXTERNAL` storage and `substring`)
