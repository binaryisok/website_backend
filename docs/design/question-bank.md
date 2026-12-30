# Question bank schema and import job (CON-1)

Status: schema in migration 020; taxonomy seed, import job and routes proposed.
Backlog item: [CON-1](../IMPROVEMENTS.md#con-1-question-bank-schema-and-import-job).
Parent design: [content-pipeline.md](content-pipeline.md), which defines the
review states, roles and the wider pipeline. This document is the build
specification for delivery steps 2, 3 and 5 of that design: the migration,
the bundle format, the validation rules, the import job and the read path
that worksheets (CON-2) and PYQ papers use. Where the two documents differ,
this one wins, and [Changes to the parent design](#changes-to-the-parent-design)
lists every difference with its reason.

## Summary

- One additive migration, [020_question_bank.sql](../../migrations/020_question_bank.sql),
  adds 15 tables. `test/question-bank-design.test.ts` applies migrations 001
  to 020 to the platform's `pgvector/pgvector:pg16` image and checks the
  constraints. The backend's own database runs `pgvector/pgvector:1.0.0-pg18-trixie`.
- A question is a stable row in `questions` with immutable rows in
  `question_revisions`. The review state is a column on the revision, with the
  eight states of the parent design. Partial unique indexes allow one
  published and one open revision per question and per paper.
- Imports are JSON Lines bundles in the format `jee-content.v1`. The upload
  route checks the manifest line at once. A `content_import` job then
  validates every line, and any error rejects the whole bundle. It stages new
  content as `draft` in one transaction and then fetches embeddings in
  batches.
- Validation results use a closed list of check codes. Reports give the line
  number, the record type, the check code and a JSON pointer. They never
  include content.
- Math must pass the strictest KaTeX settings used by our two renderers:
  pdf_katex and the web client. Until pdf_katex can print figures, generated
  worksheets do not select questions that have figures.
- Worksheets and PYQ papers read published revisions only. Worksheets read
  `question_search` and PYQ papers read `paper_items` joined to each
  question's `published_revision_id`.

## Scope

In scope for CON-1: the migration and taxonomy seed, the bundle format and
its JSON Schemas, validation and normalization, the `content_import` job,
the embedding contract with llm_orchestration, the admin import routes, and
the student read routes for search, by-IDs, facets and papers.

Out of scope: the review routes and transitions (parent step 4), curated
worksheet sets and reports (CON-3), the worksheet selector itself (CON-2,
which this document constrains), practice sessions and scoring of attempts,
and publishing anything from a source without a recorded rights basis.

## What exists today

The current code and the neighbouring services set these constraints:

- Migration 020 creates the tables, but no code reads or writes them. The
  backend test and Compose databases moved from `postgres:18-alpine` to
  `pgvector/pgvector:1.0.0-pg18-trixie` for it. The platform stack runs
  `pgvector/pgvector:pg16`, a floating tag that does not pin pgvector.
- The backend has no object store client. PDFs, audio and job results live
  in PostgreSQL. `deploy/backup.sh` already backs up PostgreSQL.
- `finish` in `src/queue.ts` writes a `notification_outbox` row for every
  finished job. `notification_outbox.job_kind` has a CHECK limited to
  `worksheet`, `evaluation` and `pdf`, so finishing a `content_import` job
  would raise a CHECK violation and the job would never complete. `finish`
  must skip outbox rows for this kind. The kind is internal, so the
  notification contract stays as it is.
- `jobEvent` in `src/analytics.ts` returns NULL for unknown kinds, so imports
  record no analytics events without any change.
- GET `/v1/admin/jobs` publishes `kind` as a closed enum. Adding
  `content_import` widens a response enum, which must pass the oasdiff gate.
- Leases last at most 3,600 seconds and cannot be extended. Long work has to
  record checkpoints and give the lease back, as grading does with
  `checkpointGrading`.
- llm_orchestration has no embedding route. The model name
  `QUESTION_EMBEDDING_MODEL` is used only by the digest's original code.
- pdf_katex (`src/document.ts`) accepts at most 32,768 bytes of markup, at
  most 128 formulas of at most 1,024 characters each, uses KaTeX 0.19 with
  `trust: false`, `maxExpand: 100` and `maxSize: 20`, and removes every
  attribute and every `img` tag. Its Content-Security-Policy also blocks
  images.
- The web client (`components/Answer.tsx`) renders math with
  `strict: "error"`, `maxExpand: 500` and the mhchem extension. pdf_katex
  does not load mhchem.

## Changes to the parent design

| Parent design | This document | Reason |
| --- | --- | --- |
| KaTeX check with `maxExpand: 1000`, `maxSize: 10` | `strict: "error"`, `trust: false`, `maxExpand: 100`, `maxSize: 20`, KaTeX 0.19 | A formula that passes must render in pdf_katex and on the web. `maxSize` only caps sizes, so it never rejects a formula |
| Chemistry macros not mentioned | `\ce` and `\pu` are rejected with `math_unsupported` | pdf_katex does not load mhchem, so the formula would print as an error |
| Bundles and assets in MinIO | Both in PostgreSQL. The bundle is deleted after staging, and assets are capped at 2 MB | The backend has no object store client. The upload and the job row then commit in one transaction. The backup already covers both |
| Line limit 1 MB | 3 MB for `asset` lines, 1 MB for the rest | A 2 MB image is about 2.7 MB in base64 |
| Import fails in the job on a model mismatch | The upload route returns 400 for a bad manifest, including a model mismatch | The admin gets the error before a job exists |
| HNSW index after the first bulk publish | Created by the migration | HNSW has no training step, so an empty table is fine. Benchmarks still decide `m` and `ef_construction` |
| `key_revision` always opens a new draft | Updates an open revision in place while it is `draft` or `changes_requested` | A final key often arrives before the first review ends |
| `review_events.entity` includes `worksheet_set` | `question` and `paper` only, plus `create` and `edit` actions | Worksheet sets come with CON-3. Creation and edits need an audit row too |

## Schema

[020_question_bank.sql](../../migrations/020_question_bank.sql) creates the
schema. Questions use `questions`, `question_revisions`, `question_hashes`,
`question_editors`, `question_assets` and `question_revision_assets`. Papers
use `papers`, `paper_revisions` and `paper_items`. Imports use
`content_sources`, `content_imports` and `content_import_bundles`.
`taxonomy_chapters`, `review_events` and the published-only
`question_search` are shared.

States, kinds and enums are `text` with a CHECK, the same pattern as
`analytics_events.name`. Staff columns are `ON DELETE SET NULL` so that
content survives a deleted staff account. Content is never deleted, so
content foreign keys have no cascade.

### Constraints the schema enforces

- A revision's `subject` must equal its question's subject, because of the
  composite foreign key to `questions(id, subject)`. A question cannot change
  subject, so a bundle that moves one is a new question.
- `questions.published_revision_id` can only point at a revision of the same
  question, because of the composite key `(id, question_id)`. The same holds
  for papers. The application sets the pointer in the same transaction as
  the `published` state. A test checks that the pointer and the state agree.
- A published revision always has an embedding. pgvector does not index NULL
  vectors, or zero vectors under cosine distance, so search could not find
  it otherwise.
- `question_hashes` gives each `content_hash` to one question across the
  bank. Two revisions of one question may share a hash.
- The paper identity is unique even when `shift` is NULL (JEE Advanced),
  because of `NULLS NOT DISTINCT`.
- The `review_events` table is append-only: the application role gets no
  UPDATE or DELETE grant on it, as the parent design says.
- `vector` lives in `public`. The migration refuses a database with no
  recorded collation version (an alpine data directory under glibc).

### Taxonomy seed

`contracts/content/taxonomy.v1.json` lists the chapters per subject, with
slug, title, group and aliases, taken from the NTA syllabus in the JEE Main
bulletin. A later migration inserts the same rows with `taxonomy_version = 1`.
A unit test checks that the JSON and the SQL rows match. Aliases resolve the
existing worksheet `topic` field: "ray optics" maps to `physics/ray_optics`.
A new version is a later migration and a new manifest value.

## Review states

The states are the parent design's set, and the same CHECK applies on
`question_revisions`, `paper_revisions` and `review_events`.

| State | Visible to students | Created by CON-1 | Import behaviour |
| --- | --- | --- | --- |
| `draft` | No | Yes | Every new question and paper lands here, with a `create` event naming the import |
| `in_review` | No | No | Frozen. A `key_revision` for it fails with `open_revision_exists` |
| `changes_requested` | No | No | Editable. A `key_revision` updates it in place with an `edit` event |
| `approved` | No | No | Frozen. A `key_revision` for it fails with `open_revision_exists` |
| `published` | Yes | No | A duplicate record links to it. A `key_revision` opens a new draft copied from it |
| `superseded` | No | No | History only |
| `withdrawn` | No | No | A duplicate record still counts as a duplicate, so re-importing cannot bring it back |
| `rejected` | No | No | Counted as `duplicates_rejected`, so a rejected item is never re-staged by import |

Rules for the import:

- An import never moves a revision out of `draft` or `changes_requested`,
  and never publishes. CON-1 ships no transition route. The schema is ready
  for parent step 4.
- The importing admin is the author of every revision the import creates
  and an editor of every revision it changes, so they cannot later approve
  them.
- A key revision on a draft created by the same import cannot happen,
  because a bundle may not hold a `question` and a `key_revision` for the
  same question (`ref_duplicate`).

## Import format

A bundle is [JSON Lines](https://jsonlines.org/): UTF-8 without a byte order
mark, one JSON object per line, LF line ends, optionally gzip-compressed on
the wire. Line 1 is the manifest. The other lines are records in any order.
Each record type has a JSON Schema under `contracts/content/` with
`additionalProperties: false`. Field names below are the schema property
names.

### Manifest

| Field | Type | Required | Rule |
| --- | --- | --- | --- |
| `type` | string | Yes | `manifest` |
| `format` | string | Yes | `jee-content.v1` |
| `source_id` | UUID | Yes | An existing `content_sources` row |
| `embedding_model` | string | Yes | Equals `QUESTION_EMBEDDING_MODEL` |
| `taxonomy_version` | integer | Yes | Equals the seeded version |
| `record_count` | integer | Yes | Number of lines after the manifest, so a cut-off file fails |
| `created_at` | string | No | RFC 3339 timestamp, for the import list |

### Question record

| Field | Type | Required | Rule |
| --- | --- | --- | --- |
| `type` | string | Yes | `question` |
| `ref` | string | Yes | Unique in the bundle, `[A-Za-z0-9._-]{1,64}`. Papers refer to it |
| `external_id` | string | No | The source's own ID, kept for tracing |
| `slug` | string | No | Proposed public slug. Generated from the source and a random suffix when absent |
| `subject` | string | Yes | `physics`, `chemistry` or `mathematics` |
| `chapter` | string | Yes | A chapter slug of that subject in the seed |
| `topic` | string | No | At most 120 characters |
| `subtopic` | string | No | At most 120 characters |
| `difficulty` | integer | No | 1 to 5 |
| `answer_type` | string | Yes | `single_correct`, `multiple_correct`, `integer`, `numerical` or `matching` |
| `stem_html` | string | Yes | Allowed HTML with math, at most 8,000 characters |
| `options` | array | No | Required for option types, absent for `integer` and `numerical`. Items are `{label, html}` |
| `answer` | object | Yes | `{"options": [...]}` for option types, `{"value": n}` for `integer`, `{"value": n, "tolerance": t}` for `numerical` |
| `solution_html` | string | No | At most 20,000 characters |
| `one_line_solution` | string | No | At most 500 characters, math allowed, no HTML |
| `concept` | string | No | At most 200 characters, plain text |
| `marks_hint` | number | No | Positive, default 4 |
| `assets` | array | No | `{sha256, alt_text}` for every `asset:` reference in the HTML fields |

`matching` covers list-matching items whose options are the combinations,
as JEE Advanced prints them. It is scored like `single_correct`.

### Paper record

| Field | Type | Required | Rule |
| --- | --- | --- | --- |
| `type` | string | Yes | `paper` |
| `ref` | string | Yes | Unique in the bundle |
| `exam` | string | Yes | `jee_main` or `jee_advanced` |
| `year` | integer | Yes | Equals the year of `sat_on` |
| `session` | integer | No | 1 or 2, JEE Main only |
| `sat_on` | string | Yes | ISO date of the sitting |
| `shift` | integer | No | 1 or 2, JEE Main only |
| `paper_no` | integer | Yes | 1 or 2 |
| `language` | string | Yes | `en` in version one |
| `duration_minutes` | integer | Yes | 1 to 600 |
| `sections` | array | Yes | `{code, title, subject, answer_types, marking, attempt_limit}`, see [PYQ papers](#how-pyq-papers-draw-from-the-bank) |
| `items` | array | Yes | `{position, section, question_ref, external_ref}` or `{position, section, question_slug, external_ref}` |

### Asset record

| Field | Type | Required | Rule |
| --- | --- | --- | --- |
| `type` | string | Yes | `asset` |
| `sha256` | string | Yes | Lowercase hex SHA-256 of the decoded bytes |
| `mime` | string | Yes | `image/png` or `image/jpeg`, and the magic bytes must agree |
| `data` | string | Yes | Base64 of at most 2 MB, at most 4,000 pixels a side |

### Key revision record

| Field | Type | Required | Rule |
| --- | --- | --- | --- |
| `type` | string | Yes | `key_revision` |
| `paper` | object | Yes | `{exam, sat_on, shift, paper_no, language}` naming an existing paper |
| `external_ref` | string | Yes | The NTA question ID within that paper |
| `key_status` | string | Yes | `provisional` or `final`. A `final` key never goes back to `provisional` |
| `answer` | object | No | New accepted answers, same shape as on a question |
| `dropped` | boolean | No | True when the final key drops the question |

A key revision changes only `answer`, `dropped` and `key_status`. At least
one of `answer` and `dropped` must be present.

### Example bundles

Illustrative values. The external references are not real NTA IDs.

```jsonl
{"type":"manifest","format":"jee-content.v1","source_id":"7d4b2c1e-3f5a-4b6c-9d8e-0a1b2c3d4e5f","embedding_model":"sentence-transformers/all-MiniLM-L6-v2","taxonomy_version":1,"record_count":4,"created_at":"2026-12-29T10:00:00Z"}
{"type":"asset","sha256":"d44c0303173ecdb8ba72a7ab688f020583b31865537e2f9ab57e56aeec687807","mime":"image/png","data":"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGP4DwABAQEAsTj2FAAAAABJRU5ErkJggg=="}
{"type":"question","ref":"q1","subject":"physics","chapter":"electrostatics","difficulty":2,"answer_type":"single_correct","stem_html":"<p>A charge \\(q\\) sits at the centre of a cube. What is the electric flux through one face?</p>","options":[{"label":"A","html":"\\(\\frac{q}{\\varepsilon_0}\\)"},{"label":"B","html":"\\(\\frac{q}{6\\varepsilon_0}\\)"},{"label":"C","html":"\\(\\frac{q}{4\\varepsilon_0}\\)"},{"label":"D","html":"\\(\\frac{6q}{\\varepsilon_0}\\)"}],"answer":{"options":["B"]},"solution_html":"<p>By symmetry each of the six faces carries one sixth of \\(\\frac{q}{\\varepsilon_0}\\).</p>"}
{"type":"question","ref":"q2","subject":"physics","chapter":"laws_of_motion","answer_type":"integer","stem_html":"<p>The block in the figure has mass \\(2\\,\\text{kg}\\) and a net force of \\(6\\,\\text{N}\\) acts on it. Find its acceleration in \\(\\text{m s}^{-2}\\).</p><p><img src=\"asset:d44c0303173ecdb8ba72a7ab688f020583b31865537e2f9ab57e56aeec687807\"></p>","answer":{"value":3},"assets":[{"sha256":"d44c0303173ecdb8ba72a7ab688f020583b31865537e2f9ab57e56aeec687807","alt_text":"A block on a smooth floor pulled to the right"}]}
{"type":"paper","ref":"p1","exam":"jee_main","year":2026,"session":1,"sat_on":"2026-01-22","shift":1,"paper_no":1,"language":"en","duration_minutes":180,"sections":[{"code":"physics_a","title":"Physics Section A","subject":"physics","answer_types":["single_correct"],"marking":{"correct":4,"wrong":-1,"unattempted":0,"partial":null},"attempt_limit":null},{"code":"physics_b","title":"Physics Section B","subject":"physics","answer_types":["integer"],"marking":{"correct":4,"wrong":-1,"unattempted":0,"partial":null},"attempt_limit":null}],"items":[{"position":1,"section":"physics_a","question_ref":"q1","external_ref":"900001"},{"position":2,"section":"physics_b","question_ref":"q2","external_ref":"900002"}]}
```

A later bundle with the final key:

```jsonl
{"type":"manifest","format":"jee-content.v1","source_id":"7d4b2c1e-3f5a-4b6c-9d8e-0a1b2c3d4e5f","embedding_model":"sentence-transformers/all-MiniLM-L6-v2","taxonomy_version":1,"record_count":1}
{"type":"key_revision","paper":{"exam":"jee_main","sat_on":"2026-01-22","shift":1,"paper_no":1,"language":"en"},"external_ref":"900001","key_status":"final","answer":{"options":["B","C"]}}
```

### Mapping from the TotalEducationn question table

A one-off converter reads an export of the digest's `questions` table and
writes bundles. It runs outside the backend, and the source repositories
stay read-only.

| Digest column | Bundle field |
| --- | --- |
| `id` (`jee-main-2025-m6qvbw44`) | `slug`, so links from the old product keep working |
| `source_record_id` | `external_id` |
| `subject`, `chapter`, `topic`, `subtopic` | Same fields. Chapters map through the seed aliases, and unmapped ones fail with `taxonomy_unknown` |
| `question_text` | `stem_html`. `question_latex` is dropped as a duplicate |
| `options`, `correct_answer`, `correct_answers` | `options` and `answer.options` |
| `one_line_solution`, `full_solution`, `concept` | `one_line_solution`, `solution_html`, `concept` |
| `hidden_trick` | Final paragraph of `solution_html` |
| `assertion`, `reason` | Two paragraphs of `stem_html`, with `answer_type` `single_correct` |
| `marks`, negative marks | `marks_hint`. Paper marking comes from the paper's sections |
| `exam_tag`, `year`, `paper_id` | A `paper` record per sitting |
| `embedding` | Not imported. Embeddings are always recomputed |

The digest does not say where this corpus came from, so it imports as
`draft` under a source with no rights basis and cannot be published.

## Validation rules

Every check has a closed code. `error` rejects the whole bundle. `warning`
is stored in the revision's `validation` and shown to the reviewer. The
same checks run again on every staff edit later.

| Code | Severity | Rule |
| --- | --- | --- |
| `bundle_encoding` | error | Invalid gzip, invalid UTF-8, a byte order mark or a CR line end |
| `bundle_too_large` | error | Over 25 MB on the wire, 200 MB decompressed or 5,000 records |
| `line_too_long` | error | Over 3 MB for an `asset` line, over 1 MB otherwise |
| `json_invalid` | error | The line is not one JSON object |
| `manifest_invalid` | error | Line 1 is not a valid manifest |
| `format_unsupported` | error | `format` is not `jee-content.v1` |
| `source_unknown` | error | `source_id` has no `content_sources` row |
| `embedding_model_mismatch` | error | `embedding_model` differs from `QUESTION_EMBEDDING_MODEL` |
| `taxonomy_version_mismatch` | error | `taxonomy_version` differs from the seed |
| `record_count_mismatch` | error | The number of records differs from `record_count` |
| `schema_invalid` | error | The record fails its JSON Schema: unknown type or field, missing field, wrong type |
| `ref_duplicate` | error | Two records share a `ref`, or a question and a key revision in one bundle target the same question |
| `ref_unknown` | error | A paper item names a `question_ref` not in the bundle or a `question_slug` not in the bank |
| `slug_taken` | error | A proposed slug belongs to another question |
| `html_disallowed` | error | A tag outside `p`, `br`, `b`, `i`, `u`, `sub`, `sup`, `ul`, `ol`, `li`, `table`, `thead`, `tbody`, `tr`, `th`, `td`, `img`, any attribute other than `img src`, a comment, a URL or a style |
| `html_malformed` | error | Unclosed or misnested tags, or an unknown character reference |
| `math_unbalanced` | error | An opening math delimiter without its closing pair |
| `math_parse` | error | KaTeX throws with `strict: "error"`, `trust: false`, `maxExpand: 100` |
| `math_limit` | error | A formula over 1,024 characters, or over 128 formulas in one question |
| `math_unsupported` | error | `\ce`, `\pu`, `\href`, `\url`, `\includegraphics` or an `\html` command |
| `text_too_long` | error | A field over its character limit |
| `options_count` | error | An option type with fewer than 2 or more than 6 options, or options on a numeric type |
| `option_label` | error | Labels are not `A`, `B`, `C` and onwards in order |
| `answer_shape` | error | The answer object does not fit the answer type, or a `single_correct` or `matching` question record does not have exactly one option. A key revision may accept several |
| `answer_label_unknown` | error | An accepted label is not among the options |
| `answer_not_finite` | error | A value or tolerance is not finite, a tolerance is negative, or an `integer` value is not an integer |
| `taxonomy_unknown` | error | The subject and chapter pair is not in the seed |
| `asset_missing` | error | An `asset:` reference has neither an asset record nor a stored asset, or no `assets` entry with alt text |
| `asset_invalid` | error | Wrong MIME type, magic bytes or dimensions, or over the size limit |
| `asset_hash_mismatch` | error | The decoded bytes do not hash to `sha256` |
| `duplicate_in_bundle` | error | Two question records normalize to the same `content_hash` |
| `paper_positions` | error | Positions are not 1 to n without gaps |
| `paper_section` | error | An item names an unknown section, a section has no marking, or an item's answer type is not allowed in its section |
| `paper_external_ref_duplicate` | error | An `external_ref` repeats within a paper |
| `key_target_unknown` | error | The paper or the `external_ref` of a key revision does not exist |
| `key_status_regression` | error | A key revision sets `provisional` on a `final` key |
| `open_revision_exists` | error | The target question or paper has an open revision in `in_review` or `approved` |
| `duplicate_answer_differs` | warning | A duplicate's answer differs from the answer of the bank question it matches |
| `near_duplicate` | warning | A published question is within cosine distance 0.08 |
| `embedding_truncated` | warning | The stem and options pass 256 word pieces |
| `difficulty_missing` | warning | No `difficulty`, so the worksheet filters skip the question |
| `solution_missing` | warning | No `solution_html` |

Reports hold at most 1,000 entries per import. Each entry is
`{line, type, check, pointer, position}`, where `pointer` is a JSON pointer
into the record and `position` is a character offset inside a formula. When
there are more entries, `errors_truncated` is set. Reports never contain
content, and they never contain KaTeX messages, because
[KaTeX's security notes](https://katex.org/docs/security) warn that those
can contain the input without escaping.

### Normalization and hashing

- Text fields are normalized to NFC, never NFKC, as the parent design says.
- `$...$` and `$$...$$` are rewritten to `\(...\)` and `\[...\]` before
  validation. Stored content uses only the second form.
- Runs of whitespace collapse to one space, inside and outside math. TeX
  treats a run of spaces as one space, so this does not change any formula.
- `content_hash` is the SHA-256 of the UTF-8 text of
  `JSON.stringify(["jee-content-hash.v1", stem, [[label, html], ...]])`
  over the normalized stem and options. The array form avoids depending on
  key order. `asset:` references are part of the text, so a different
  figure gives a different hash. Answers, solutions and taxonomy are not
  hashed, so a key revision keeps the question's identity.
- `html_bytes` and `math_spans` are computed over the stem and options as
  they would be sent to pdf_katex. They let the worksheet selector stay
  within the renderer's limits.

## Import job

### Upload

`POST /v1/admin/content/imports` goes through `requireAdmin` and needs an
`Idempotency-Key`. It takes `application/x-ndjson`, optionally with
`Content-Encoding: gzip`, with a route `bodyLimit` of 25 MB. The handler
decompresses only up to the first LF, at most 1 MB, and checks the manifest.
Any manifest check fails with 400 `BAD_REQUEST` and the check code in
`details`, and no job is created. Otherwise one transaction inserts the
`jobs` row with the request `{kind: "content_import", bundle_sha256,
source_id}`, the `job_queue` row, the `content_imports` row and the bundle
bytes, and the handler returns 202 with the job and import IDs.

The request holds only the hash and the source, so the existing
`(account_id, idempotency_key)` rule works unchanged. A replay with the same
bytes returns the same job. The same key with different bytes returns 409
`CONFLICT`. The same bytes with a new key create a new import, which finds
every item a duplicate. That is also how embeddings get repaired, see below.

### Phases

The import worker claims only `content_import` jobs, one at a time per
process, with a 900-second lease. It runs only when
`QUESTION_EMBEDDING_MODEL` is set. A mismatch with llm_orchestration's model
at startup turns the worker off and logs the mismatch, but readiness stays
green, so the platform smoke run is not affected.

1. **Validate** (`phase` `queued`). The worker streams the bundle twice. Pass
   1 parses and validates every line and keeps only refs, hashes, asset
   hashes and paper identities in memory. Any error makes the worker delete
   the bundle, set `phase` to `failed` with the report and call `finish` as
   `failed`, all in one transaction.
2. **Stage** (`queued` to `staged`). Pass 2 runs in one transaction. It first
   locks the `job_queue` row by `lease_id` and takes
   `pg_advisory_xact_lock(hashtext('content_import'))`, so two imports cannot
   race on `question_hashes`. It inserts assets (`ON CONFLICT DO NOTHING`),
   questions, revision 1 rows, hashes, papers, paper revisions, items and
   key revision changes, plus a `create` or `edit` event for each. It then
   deletes the bundle, stores the counts and sets `phase` to `staged`. A
   worker killed before the commit leaves nothing behind, and the
   redelivered job starts again. After the commit the worker releases the
   lease with `available_at` one second ahead, as `checkpointGrading` does.
3. **Embed** (`staged` to `embedded`). Each batch takes up to 64 revisions
   with `embedding IS NULL` among the questions this import created,
   matched or changed. It calls the embedding contract and writes each
   vector with `UPDATE ... WHERE id = $1 AND embedding IS NULL`. It then
   computes the `near_duplicate` hint against `question_search`. The worker
   stops at 80% of the lease and releases it. A transport error or a 5xx
   releases the lease with a 2^n second delay (n = `embed_attempts`). After
   8 attempts the job is finished as `failed` with `phase` `staged`. Its
   drafts stay, and uploading the bundle again under a new key embeds them,
   because duplicates without an embedding are embedded too.
4. **Finish.** When nothing is left to embed, `phase` becomes `embedded` and
   `finish` marks the job `succeeded` with the result.

Changes to existing code: `finish` writes no `notification_outbox` row for
`content_import`, `finish` accepts a client so that the import's last write
and the job completion commit together, `jobKinds` in `src/admin.ts` gains
`content_import`, and the `Work` type gains the import request. POST
`/v1/jobs` keeps its `worksheet`-only kind enum.

### Result

The job result and GET `/v1/admin/content/imports/{id}` return:

```json
{"import_id":"1b0e6c55-9a51-4d1f-8f8e-3b0c3f4ad7a2","phase":"embedded","counts":{"lines":5,"questions_new":2,"questions_duplicate":0,"duplicates_rejected":0,"papers_new":1,"paper_revisions":0,"key_revisions":0,"assets_new":1,"assets_existing":0,"embedded":2},"errors":[],"errors_truncated":false,"warnings":[{"line":4,"type":"question","check":"difficulty_missing","pointer":"/difficulty","position":null},{"line":4,"type":"question","check":"solution_missing","pointer":"/solution_html","position":null}]}
```

### Embedding contract

The backend owns the contract, `contracts/content/embeddings.json`, and
llm_orchestration implements it as `POST /internal/v1/embeddings`, signed as
in [internal-auth.md](../internal-auth.md) with the importing admin's
account ID as `x-user-id` and the import ID plus the batch number as
`Idempotency-Key`. The request is `{model, inputs: [{id, text}]}` with at
most 64 inputs, where `text` is the stem and options with tags removed and
math kept as source. The response is `{model, dimensions, vectors: [{id,
embedding, truncated}]}`. The backend rejects the whole batch if `model`
differs, `dimensions` is not 384, an ID is missing or extra, or a vector has
a non-finite or all-zero value. A `GET /internal/v1/embeddings/model` route
returns the model name for the startup check.

## How worksheets draw from the bank

This is the contract CON-2 builds against.

- **Only published content.** The selector reads `question_search`, which
  holds exactly one row per published question. Drafts, rejected and
  withdrawn items cannot be selected.
- **Filters.** The existing `topic` resolves through the seed aliases to a
  subject and chapter. The new optional filters `subject`, `chapter`,
  `difficulty` and `exclude_question_ids` map to columns of
  `question_search` and use `question_search_filter`.
- **Deterministic order.** The selector orders by
  `sha256(convert_to($seed || question_id::text, 'UTF8'))` and then by
  `question_id`, with the job ID as the seed, so a redelivered job picks the
  same questions and never repeats one.
- **Renderer limits.** Questions with `has_assets` are skipped while
  pdf_katex removes images. The selector stops before the summed
  `html_bytes` would pass 30,000 bytes or the summed `math_spans` would pass
  120, which leaves room for the worksheet's own markup under pdf_katex's
  32,768-byte and 128-formula limits. A worksheet can therefore have fewer
  items than `question_count`.
- **Result items.** `prompt` stays plain text: tags are removed, math stays
  in `\(...\)`, and options follow as `(A) ...` lines. `answer` is the
  accepted labels or the value. Each bank item gains `question_id`,
  `revision_id` and `source: "bank"`. Template items get `source:
  "template"`.
- **Fallback.** No match, including an empty bank, means today's
  templates, so the worksheet in the platform smoke run does not change.
- Semantic search by embedding is not part of worksheet selection.

## How PYQ papers draw from the bank

- **Structure.** `paper_revisions.sections` holds each section's `code`,
  `title`, `subject`, allowed `answer_types`, `marking` as `{correct,
  wrong, unattempted, partial}` and `attempt_limit`. `partial` is `null` or
  `{"per_correct": n}`: when no wrong option is chosen, each chosen correct
  option scores n, and choosing all of them scores `correct`.
  `attempt_limit` is for papers where candidates answer only some questions
  of a section. Code assumes no marks. The
  [JEE Main 2026 bulletin](https://cdnbbsr.s3waas.gov.in/s3f8e59f4b2fe7c5705bf878bbd494ccdf/uploads/2025/10/202510311145384616.pdf)
  example is +4, −1 and 0 in every section.
- **Read path.** `GET /v1/papers/{id}` reads the paper's
  `published_revision_id`, its `paper_items` in `position` order, and for
  each item the question's current `published_revision_id`. A correction to
  a question shows up in the paper without a new paper revision. An item
  whose question has no published revision is returned as a placeholder
  `{position, section, withdrawn: true}`.
- **Keys.** Each item returns `key_status` and `dropped` from its revision,
  and the paper returns `key_status: "provisional"` while any item is
  provisional, so students know marks can change.
- **Scoring.** A pure module, `src/questions/marking.ts`, scores one
  response from the answer type, the accepted answers, `dropped` and the
  section marking. A response that matches any accepted option is correct.
  A dropped question scores `correct` for every candidate. Practice
  attempts, when they exist, store the `revision_id` they were scored
  against.
- **Publishing.** Publishing a paper publishes its approved item revisions
  in the same transaction, as the parent design says. CON-1 only stages
  papers.
- **Listing.** `GET /v1/papers` filters by `exam`, `year` and `session` with
  keyset paging. Facets count published questions per subject and chapter
  within one paper.

## API

Admin routes, all behind `requireAdmin` with the `admin` OpenAPI tag:

| Operation | Route | Notes |
| --- | --- | --- |
| Start an import | `POST /v1/admin/content/imports` | `Idempotency-Key`, returns 202 |
| Import status | `GET /v1/admin/content/imports/{id}` | The result above |
| List imports | `GET /v1/admin/content/imports` | Newest first, keyset paging as in `pagination.ts` |
| Sources | `GET` and `POST /v1/admin/content/sources` | Creating a source never sets `rights_basis` |

Student routes read published data only. Over-limit requests get 429 with
`CONFLICT`, as the login limit does today. Responses use the existing error
envelope, and CON-1 adds no error code.

| Operation | Route | Limits |
| --- | --- | --- |
| Search | `GET /v1/questions/search` | `query` text or filters, `limit` at most 50. A text query is embedded through the same contract |
| By IDs | `GET /v1/questions?ids=` | At most 50 IDs or slugs |
| Facets | `GET /v1/questions/facets` | Counts per subject, chapter and difficulty |
| Papers | `GET /v1/papers`, `GET /v1/papers/{id}` | See [PYQ papers](#how-pyq-papers-draw-from-the-bank) |
| Asset | `GET /v1/questions/assets/{sha256}` | Stored MIME type, `nosniff`, immutable cache |

Filtered vector search runs the query in a `MATERIALIZED` CTE with the
distance filter outside it, as the
[pgvector README](https://github.com/pgvector/pgvector/blob/master/README.md)
advises for version 1.0. The read paths replace `asset:` references with
the asset route.

## Tests

The CON-1 implementation is done when these exist and pass:

- **Unit.** Every check code with a passing and a failing record, NFC
  versus NFKC, delimiter rewriting, the hash ignoring answers, the marking
  module for each answer type with `dropped` and `partial`, and the taxonomy
  JSON matching the seed rows.
- **Contract.** The example bundles in this document validate against the
  committed JSON Schemas. The new operations are in `openapi.json` and the
  route inventory, and oasdiff reports no breaking change.
- **Integration on pgvector.** One invalid line fails the bundle with line
  numbers and no content. The same bundle under two keys gives all
  duplicates. A model mismatch returns 400 with no job. A worker killed
  during staging leaves no rows. A key revision changes only key fields. Two
  concurrent imports of overlapping bundles stage each question once.
  Filtered search fills its limit. `finish` of an import writes no outbox
  row.
- **Benchmark.** The HNSW index on a representative bank size, recorded in
  `docs/hardening.md`, as [plan.md](../plan.md#risks-and-release-controls)
  requires.

## Open decisions

1. **Rights basis** for the TotalEducationn corpus and for official papers,
   as in [the parent's owner decisions](content-pipeline.md#owner-decisions).
   Until then imports work but nothing can be published.
2. **mhchem in pdf_katex.** Chemistry uses `\ce` widely. Loading mhchem in
   pdf_katex (its own repository and task) would let `math_unsupported`
   allow it.
3. **Figures in PDFs.** pdf_katex removes images. Allowing `data:` images
   from the backend would let worksheets select questions with figures.
4. **Embedding route** in llm_orchestration, built against the contract
   above as that repository's own task. Imports cannot reach `embedded`, and
   nothing can be published, until it exists.
5. **Pre-2013 papers.** `exam` covers JEE Main and JEE Advanced only. Older
   IIT-JEE and AIEEE papers would need a new exam value.

## Sources

Checked on 29 December 2026. Source text is paraphrased.

- [JSON Lines](https://jsonlines.org/)
- KaTeX, [Options](https://katex.org/docs/options) (`strict`, `trust`, `maxSize`, `maxExpand`)
- KaTeX, [Security](https://katex.org/docs/security)
- pgvector, [README](https://github.com/pgvector/pgvector/blob/master/README.md) (HNSW, NULL and zero vectors, iterative scans in 1.0)
- PostgreSQL, [CREATE TABLE](https://www.postgresql.org/docs/current/sql-createtable.html) (`UNIQUE NULLS NOT DISTINCT`, composite foreign keys)
- NTA, [JEE (Main) 2026 Information Bulletin](https://cdnbbsr.s3waas.gov.in/s3f8e59f4b2fe7c5705bf878bbd494ccdf/uploads/2025/10/202510311145384616.pdf) (section 2.4, marking)
