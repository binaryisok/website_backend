# Content pipeline design: questions, PYQ papers and worksheets

Status: proposed, 29 December 2026. Nothing in this document is implemented.
Backlog items: CON-1, CON-2 and CON-3 in [IMPROVEMENTS.md](../IMPROVEMENTS.md#content-pipeline),
with the write side of ADM-1 as a prerequisite. The read-only admin routes
and `requireAdmin` from ADM-1 already exist.
The CON-1 build specification, [question-bank.md](question-bank.md),
refines steps 2, 3 and 5 and lists where it differs from this document.

This document specifies how questions, previous-year papers (PYQs) and
worksheets enter website_backend, how staff review them, what students can
see, and how corrections and answer key revisions flow through. It is
engineering input. The rights questions in [Owner decisions](#owner-decisions)
need the owner and, where noted, counsel.

## Summary

- Every piece of content is a **stable entity with immutable revisions**.
  Questions, papers and curated worksheet sets share one closed set of
  **review states**: `draft`, `in_review`, `changes_requested`, `approved`,
  `published`, `superseded`, `withdrawn` and `rejected`.
- Students only ever see `published` revisions. A question has at most one
  published revision and at most one open revision (draft to approved) at a
  time. Both rules are partial unique indexes in PostgreSQL.
- Approval needs a **second person**: the reviewer must not be anyone who
  wrote or edited the revision. An import counts the importing admin as the
  author.
- Content arrives through an **import job** that takes a versioned JSON Lines
  bundle, rejects the whole bundle on any invalid line, normalizes text to
  NFC, dedups by `content_hash`, and lands every new item as `draft`. Nothing
  imported is visible until reviewed.
- **PYQ answer keys** are data on a revision (`key_status` provisional or
  final, accepted answers, a dropped flag). An NTA key revision becomes a new
  question revision keyed by the NTA question ID, reviewed like any edit.
- **Generated worksheets** (CON-2) need no review of their own: they draw only
  from published revisions and record which revision each item came from.
  **Curated worksheet sets** made by staff go through the review states.
- Students report errors (CON-3). A report never changes content. A staff
  member turns it into a new draft revision or dismisses it.
- Publishing needs a recorded **rights basis** for the source. The origin of
  the TotalEducationn corpus is unknown, so no import of it can be published
  until the owner records one.

## Scope

In scope: the content data model, review states and transitions, the import
job, validation and normalization, PYQ papers and answer keys, worksheets
built from the bank, user reports, search and embeddings, the staff and
student API, retention and the delivery plan.

Out of scope:

- Practice and mock test sessions (start, submit, timers, scoring of a
  student's attempt). They consume published content and get their own
  design. [PYQ answer keys](#pyq-papers-and-answer-keys) only fixes what they
  must store.
- Lessons, roadmap, flashcards and mastery. They can reuse the same states
  later.
- A rich editor in website_frontend. This design defines the API it calls.
- Offline packs (OFF-1). They read published revisions only.
- Machine-generated questions. AI may draft solutions under
  [Provenance](#provenance), but new stems come from people or licensed sources.

## Content types

| Type | What it is | Reviewed | Owner of the shape |
| --- | --- | --- | --- |
| Question | One item: stem, options, answer, solution, taxonomy, marks hint | Yes | `question_revisions` |
| Paper (PYQ) | One sitting of an exam: exam, year, session, date, shift, language, ordered sections with marking and their question IDs | Yes | `paper_revisions` |
| Curated worksheet set | A named, ordered list of question IDs made by staff, such as "Electrostatics drill 1" | Yes | `worksheet_set_revisions` |
| Generated worksheet | A per-student job result from the existing `worksheet` job kind | No, built only from published questions | Job result (`application/vnd.study.worksheet+json`) |
| Report | A student's note that a question or answer is wrong | Triage states, see [Reports and corrections](#reports-and-corrections) | `content_reports` |

Papers and worksheet sets refer to **question IDs**, not revisions. A
correction to one question therefore does not need a new paper revision. A
change to paper structure (order, sections, marking) does.

## Review states

The same states apply to question, paper and worksheet set revisions.

| State | Meaning | Visible to students | Content editable | Next states |
| --- | --- | --- | --- | --- |
| `draft` | Being written or just imported | No | Yes, by staff | `in_review` |
| `in_review` | Submitted and frozen, waiting for a second person | No | No | `approved`, `changes_requested`, `rejected` |
| `changes_requested` | Sent back with a note | No | Yes, by staff | `in_review` |
| `approved` | Checked by a second person, waiting to be released | No | No | `published`, `changes_requested` |
| `published` | The one revision students see | Yes | No | `superseded`, `withdrawn` |
| `superseded` | Replaced by a newer published revision | No | No | none |
| `withdrawn` | Pulled with no replacement | No | No | none |
| `rejected` | Will not be published | No | No | none |

Rules that follow from the table:

- A revision's content can change only in `draft` and `changes_requested`.
  Editing recomputes `content_hash` and the validation report. Once
  submitted, a revision is frozen, so the reviewer approves exactly what will
  ship.
- To change published content, staff open a new draft that starts as a copy
  of the published revision. The published revision stays live until the new
  one is published, then becomes `superseded` in the same transaction.
- `approved` is separate from `published` so that a paper's questions can be
  approved one by one and released together, and so that a release can wait
  for a date (a new paper after its answer key is final).
- `withdrawn` is for content that is wrong and has no fix yet. A question with
  no published revision drops out of search, papers show a placeholder at its
  position, and generated worksheets stop selecting it.
- The terminal states keep their rows. History is never deleted while the
  entity exists.

### Transitions

| Action | From | To | Who | Guard |
| --- | --- | --- | --- | --- |
| `submit` | `draft` or `changes_requested` | `in_review` | Any staff | Validation report has no errors |
| `approve` | `in_review` | `approved` | Staff | The reviewer is neither the author nor an editor of the revision |
| `request_changes` | `in_review` or `approved` | `changes_requested` | Staff | A note is required |
| `reject` | `in_review` | `rejected` | Staff | A note is required, and the reviewer is neither the author nor an editor of the revision |
| `publish` | `approved` | `published` | Staff | The source has a recorded rights basis, and every asset is stored |
| `supersede` | `published` | `superseded` | System, inside `publish` | A newer revision of the same entity is being published |
| `withdraw` | `published` | `withdrawn` | Staff | A note is required |

Each action is one `UPDATE ... WHERE id = $1 AND state = $expected`. The
request carries `expected_state`. Zero rows updated returns 409 `CONFLICT`
with the current state in `details`, so two reviewers cannot both act on the
same revision. Every transition writes one `review_events` row in the same
transaction.

`publish` has two extra guards for structure:

- A question that belongs to a paper with no published revision is published
  only by publishing that paper. Publishing a paper publishes its
  approved question revisions in the same transaction and fails if any item
  has neither an approved nor a published revision.
- A worksheet set can be published only when every item has a published
  question revision.

`withdraw` on a question returns the published papers and worksheet sets that
contain it, and opens a `content_reports` row of kind `dependency` for each so
the queue shows them.

### Roles and separation of duties

Version one uses the existing `admin` role for all staff actions and adds no
new role. `/v1/auth/me` and `/v1/admin/accounts` publish `role` as the enum
`student` or `admin`, so
an `editor` role would widen a response enum that web and Android already
generate code from. The separation-of-duties guard compares account IDs, so
two admin accounts are enough to run the pipeline. A narrower role is an
[owner decision](#owner-decisions).

The author of a revision is the account that created it, or the admin who
started the import. A reviewer who edits a revision in `changes_requested`
becomes a co-author and cannot then approve it: the guard checks every
account in the revision's edit history, not only the creator.

## Data model

All tables live in the backend schema in one additive migration. IDs are
UUIDs. Timestamps are `timestamptz`. States are `text` with a CHECK over the
closed list above, the same pattern as `analytics_events.name`.

| Table | Key columns | Notes |
| --- | --- | --- |
| `content_sources` | `id`, `name`, `kind` (`official_paper`, `licensed`, `original`), `rights_basis`, `rights_recorded_by`, `rights_recorded_at`, `licence_url` | `publish` requires a non-null `rights_basis` |
| `questions` | `id`, `slug` (public, stable), `subject`, `published_revision_id`, `created_at` | Stable identity. `slug` keeps the digest's readable form, such as `jee-main-2025-m6qvbw44` |
| `question_revisions` | `id`, `question_id`, `revision_no`, `state`, `source_id`, `provenance`, content columns, `content_hash`, `key_status`, `dropped`, `embedding vector(384)`, `embedding_model`, `embedded_fields`, `embedding_truncated`, `validation jsonb`, `created_by`, `created_at`, `submitted_at`, `reviewed_by`, `reviewed_at`, `published_at` | Unique `(question_id, revision_no)` |
| `question_editors` | `revision_id`, `account_id` | Everyone who changed the revision, for the approval guard |
| `question_hashes` | `content_hash` primary key, `question_id` | One question per hash across the bank, while revisions of one question may share it |
| `question_assets` | `sha256` primary key, `mime`, `bytes`, `width`, `height`, `object_key` | Images in MinIO, content-addressed |
| `question_revision_assets` | `revision_id`, `sha256`, `alt_text` | Alt text is required |
| `papers` | `id`, `exam` (`jee_main`, `jee_advanced`), `year`, `session`, `sat_on` (date), `shift`, `paper_no`, `language`, `published_revision_id` | Unique over the identity columns, because NTA papers are per date and shift |
| `paper_revisions` | `id`, `paper_id`, `revision_no`, `state`, `source_id`, `sections jsonb`, `created_by` and review columns | `sections` holds names, order, question type and marking per section |
| `paper_items` | `paper_revision_id`, `position`, `section`, `question_id`, `external_ref` | `external_ref` is the NTA question ID, unique per paper revision |
| `worksheet_sets` and `worksheet_set_revisions` | as for papers, plus `title`, `subject`, `chapter`, `items` (ordered question IDs) | |
| `review_events` | `id`, `entity` (`question`, `paper`, `worksheet_set`), `revision_id`, `action`, `from_state`, `to_state`, `actor_id`, `note`, `request_id`, `created_at` | Append-only. No UPDATE or DELETE grant for the app role |
| `content_reports` | `id`, `account_id`, `question_id`, `revision_id`, `kind`, `reason`, `note`, `state`, `resolution`, `resolved_by`, `resolved_at`, `created_at` | See [Reports and corrections](#reports-and-corrections) |
| `content_imports` | `job_id`, `source_id`, `bundle_sha256`, `format`, line, new, duplicate, revised and invalid counts | One row per import job, no content |
| `question_search` | `question_id` primary key, `revision_id`, `subject`, `chapter`, `topic`, `difficulty`, `answer_type`, `exam`, `year`, `embedding` | Only published questions. HNSW index on `embedding` |

Indexes that enforce the review rules, using PostgreSQL
[partial unique indexes](https://www.postgresql.org/docs/current/indexes-partial.html):

- `UNIQUE (question_id) WHERE state = 'published'`: one live revision.
- `UNIQUE (question_id) WHERE state IN ('draft', 'in_review',
  'changes_requested', 'approved')`: one open revision, so two staff cannot
  fork a question.
- The same pair on `paper_revisions` and `worksheet_set_revisions`.

### Question content

Content columns on `question_revisions`:

- `stem_html`, `options jsonb` (ordered list of `{label, html}`),
  `solution_html`, `one_line_solution`, `concept`. These are the fields the
  digest lists, minus the old `question_latex` duplicate.
- `answer_type`: `single_correct`, `multiple_correct`, `integer`,
  `numerical`, `matching`.
- `answer jsonb`: a set of accepted option labels for option types, or
  `{value, tolerance}` for numerical answers, with tolerance 0 for integers.
  A set is used even for `single_correct`, because NTA can accept several
  options after a key challenge.
- Taxonomy: `subject`, `chapter`, `chapter_group`, `topic`, `subtopic`,
  `difficulty` (1 to 5). Chapters come from a closed list per subject held in
  a seed table, so imports cannot invent spellings.
- `marks_hint`: the marks a standalone practice item uses. Paper marking
  comes from the paper's section, not from here.

## Import pipeline

An import is a job of the new kind `content_import`, created by an admin with
an `Idempotency-Key` like every other job-creating POST.

1. **Upload.** `POST /v1/admin/content/imports` takes
   `application/x-ndjson`, optionally gzip-encoded, up to 25 MB on the wire
   and 200 MB decompressed. The backend stores the bundle in MinIO under its
   SHA-256, inserts the job, the queue row and the `content_imports` row in
   one transaction, and returns 202. A second upload of the same bytes with a
   new key creates a new job that will find every item a duplicate.
2. **Parse.** The bundle is [JSON Lines](https://jsonlines.org/): UTF-8, no
   byte order mark, one JSON value per line. Line 1 is a manifest:
   `{"format": "jee-content.v1", "source_id": ..., "embedding_model": ...}`.
   Later lines are records with a `type` of `question`, `paper`, `asset` or
   `key_revision`. Records are validated against JSON Schemas committed under
   `contracts/content/`.
3. **Validate.** Every line runs through the checks in
   [Validation](#validation). If any line fails, the job fails and nothing is
   written. The result lists line numbers and check codes, never content.
   A paper that imports half its questions is worse than one that does not
   import.
4. **Normalize and hash.** See [Normalization](#normalization).
5. **Dedup.** A record whose `content_hash` is already in `question_hashes`
   is counted as a duplicate and skipped, unless it is a `key_revision`.
6. **Stage.** New questions get a `questions` row and revision 1 in `draft`.
   Papers get a `draft` paper revision whose items point at the new or
   existing question IDs. Key revisions open a new draft revision of the
   existing question.
7. **Embed.** The worker asks llm_orchestration for embeddings over the
   existing signed internal HTTP, in batches of 64. The model name is one
   setting (`QUESTION_EMBEDDING_MODEL`) that both services check at startup
   and that must equal the manifest's `embedding_model`, or the job fails
   before step 3. Embedding failures retry with the job lease. They do not
   fail validation.
8. **Report.** The job result holds the counts and, for each new draft, the
   nearest published neighbour with cosine distance below a threshold (0.08
   to start), as a hint for the reviewer. Near duplicates are not rejected,
   because two PYQs can differ by one number.

The job runs inside the existing queue with its lease and guarded `finish`.
Steps 5 and 6 run in one transaction per bundle, so a worker killed midway
leaves nothing behind and the redelivered job starts again.

### Validation

| Check | Rule |
| --- | --- |
| Schema | The record matches its JSON Schema. Unknown fields are errors |
| HTML | Only `p`, `br`, `b`, `i`, `u`, `sub`, `sup`, `ul`, `ol`, `li`, `table`, `thead`, `tbody`, `tr`, `th`, `td` and `img`. No attributes except `img src` pointing to `asset:<sha256>` of an asset in the same bundle or already stored. No URLs, styles, scripts or comments |
| Math | Every `\(...\)` and `\[...\]` span parses with KaTeX using `throwOnError: true`, `trust: false`, `maxSize: 10` and `maxExpand: 1000` |
| Answer | `single_correct` has one accepted label at import, `multiple_correct` at least one, every label exists in `options`, and numerical answers are finite |
| Taxonomy | `subject` and `chapter` are in the seed lists |
| Assets | PNG or JPEG only, at most 2 MB and 4,000 pixels a side, SHA-256 matches. SVG is refused because it can carry script |
| Paper | Positions are 1 to n with no gaps, every section has marking, `external_ref` is unique in the paper |
| Size | Stem at most 8,000 characters, solution at most 20,000, at most 6 options |

Validation **rejects** and never rewrites HTML, so the reviewer sees exactly
what students will get. The frontend still sanitizes on render with a
maintained sanitizer, as the [OWASP XSS cheat sheet](https://cheatsheetseries.owasp.org/cheatsheets/Cross_Site_Scripting_Prevention_Cheat_Sheet.html)
recommends for any HTML it did not create. [KaTeX's security notes](https://katex.org/docs/security)
warn that error messages can contain unescaped input, so validation reports
carry the KaTeX error code and position only.

The same checks run on every staff edit and are stored in
`validation jsonb`. `submit` refuses a revision with errors.

### Normalization

- Text is normalized to **NFC**, not NFKC. [UAX #15](https://www.unicode.org/reports/tr15/)
  defines NFKC as a compatibility mapping that turns superscript digits into
  plain digits and `¼` into `1/4`, which changes the meaning of a physics
  stem. NFC only merges canonically equivalent sequences.
- Math delimiters are rewritten to `\(...\)` and `\[...\]`. pdf_katex accepts
  five delimiter styles, and one stored form makes hashing stable.
- Runs of whitespace collapse to one space outside math.
- `content_hash` is SHA-256 over the canonical JSON of the normalized stem and
  the options in order. Answers, solutions and taxonomy are left out, so a
  key revision or a better solution keeps the question's identity.

### Provenance

`provenance` is one of `imported`, `authored` and `ai_drafted`. A solution
drafted by llm_orchestration is stored as `ai_drafted` on a draft revision
and must be approved by a person like anything else. The student view shows
no difference in version one. The review screen shows the provenance next to
each field group.

## PYQ papers and answer keys

What the exams publish decides the model:

- JEE Main papers are per date and shift. The [2026 Information Bulletin](https://cdnbbsr.s3waas.gov.in/s3f8e59f4b2fe7c5705bf878bbd494ccdf/uploads/2025/10/202510311145384616.pdf)
  sets +4, −1 and 0 for both the MCQ and numerical sections, and numerical
  answers are integers. A question with more than one correct option gives +4
  to anyone who picked one of them, and a dropped question gives +4 to every
  candidate in that shift.
- NTA first publishes **provisional keys** and takes challenges at ₹200 per
  question for about three days. For Session 1 of 2026 the window was 4 to 6
  February ([NTA public notice](https://cdnbbsr.s3waas.gov.in/s3f8e59f4b2fe7c5705bf878bbd494ccdf/uploads/2026/02/202602041670681672.pdf)).
  The final key then [dropped nine questions](https://economictimes.indiatimes.com/news/new-updates/jee-main-2026-session-1-results-declared-direct-link-scorecard-questions-dropped-steps-to-download-and-view-result/articleshow/128409026.cms)
  (news report), listed by NTA question ID.
- JEE Advanced states its marking in the instructions on each paper, and
  question types change from year to year. The official
  [archive](https://jeeadv.ac.in/archive.html) lists papers from 2019 to 2026.

So:

- Marking lives in `paper_revisions.sections`, per section, as data:
  `{correct, wrong, unattempted, partial}` where `partial` describes partial
  credit for `multiple_correct`. Nothing in code assumes +4 and −1.
- Each revision has `key_status` (`provisional` or `final`) and `dropped`.
  The NTA question ID is `paper_items.external_ref`.
- A `key_revision` record in a bundle names the paper and the
  `external_ref`, and carries the new `answer`, `dropped` and `key_status`.
  The import opens a new draft revision of that question with only those
  fields changed. Review shows a field diff, so checking a key revision is
  quick, but it still needs a second person.
- A paper can be published while its key is provisional. The paper view
  shows `key_status` so students know marks may change.
- Practice attempts, when they exist, must store the `revision_id` they were
  scored against. Whether a key revision rescores earlier attempts is an
  [owner decision](#owner-decisions).
- A paper's `language` is part of its identity. Version one imports English
  only.

## Worksheets

### Generated worksheets (CON-2)

The existing `worksheet` job keeps its request contract (`topic`,
`question_count`) and gains optional filters (`subject`, `chapter`,
`difficulty`, `exclude_question_ids`). The worker selects from
`question_search` only, so a generated worksheet can contain nothing that was
not reviewed and published. Selection is deterministic for a seed stored on
the job, so a redelivered job produces the same worksheet.

The result stays a snapshot: each item keeps `prompt` and `answer` and gains
optional `question_id`, `revision_id` and `source` (`bank` or `template`).
Adding optional response fields is additive under the oasdiff gate. When the
bank has no match, the worker falls back to today's templates and marks those
items `source: "template"`, so clients and analytics can tell them apart.

Generated worksheets are job results, so the existing `RETENTION_DAYS` purge
and the account export already cover them. A later withdrawal does not edit a
stored worksheet. Showing a notice on old worksheets is an
[owner decision](#owner-decisions).

### Curated worksheet sets

Staff compose a set from question IDs and send it through the same states.
Students list published sets by subject and chapter and start one through
the worksheet job with `set_id` instead of filters, so PDF rendering and
grading by question ID follow the same path.

## Reports and corrections

Students report a problem on a published question (CON-3):
`POST /v1/questions/{id}/reports` with `reason` from a closed list
(`wrong_answer`, `wrong_solution`, `typo`, `rendering`, `unclear`, `other`)
and an optional plain-text `note` of at most 1,000 characters. The route is
rate-limited to 20 reports per account per day and one open report per
account and question.

| Report state | Meaning |
| --- | --- |
| `open` | New |
| `triaged` | Linked to a draft revision that fixes it |
| `resolved` | The fixing revision was published, or the revision was withdrawn |
| `dismissed` | No change, with a resolution note |

A report never changes content. Staff open a draft from the report, which
links the two. Publishing that draft resolves every report linked to it. The
reporter sees the state of their own reports through
`GET /v1/me/content-reports`. Notes are user text: stored as plain text and
escaped on display, never rendered as HTML or KaTeX.

Rows of kind `dependency` have no `account_id`. The system opens them when a
withdrawal leaves a published paper or worksheet set pointing at a question
with no published revision. Student reports have kind `user`.

The grading `needs_review` flag in CON-3 uses the same queue screen but is a
different record, because it concerns a student's script, not content. It is
left to the CON-3 implementation.

## Search and embeddings

- Search, by-IDs and paper reads use published content only, through
  `question_search` and the `published_revision_id` pointers. Publishing
  updates `question_search` in the same transaction, and `withdraw` deletes
  its row.
- Embeddings cover the stem and options, not the solution. The
  [all-MiniLM-L6-v2 model card](https://huggingface.co/sentence-transformers/all-MiniLM-L6-v2)
  says input longer than 256 word pieces is truncated, so the worker records
  `embedded_fields` and sets `embedding_truncated` when the stem and options
  pass that limit. The review screen shows the flag.
- The [pgvector README](https://github.com/pgvector/pgvector/blob/master/README.md)
  says an HNSW index only serves an ascending `ORDER BY` on a distance
  operator with a `LIMIT`, and filtered HNSW queries can return fewer rows
  than the limit. pgvector 1.0, which the Compose stack runs, turns on
  iterative scans by default. Filtered search therefore needs a test that a
  filtered query fills its limit, and the test database moves to a pinned
  pgvector image.
- Build the HNSW index after the first bulk publish, and benchmark it on a
  representative bank size before launch, as [plan.md](../plan.md#risks-and-release-controls)
  already requires.

## API

Staff routes go through the existing `requireAdmin` in `src/auth.ts`, which
reads `role` from PostgreSQL on every request and returns 403. The read-only
admin routes use the `UNAUTHORIZED` code for that 403 today. If the ADM-1
write actions add `FORBIDDEN` to the closed enum, the content routes use it
too. Like the other `/v1/admin/` routes, they are reached only through the
internal ingress path in [RUNBOOK.md](../RUNBOOK.md#admin-read-access) and
appear in `openapi.json` under the `admin` tag.

| Operation | Route | Notes |
| --- | --- | --- |
| Start an import | `POST /v1/admin/content/imports` | `Idempotency-Key` required, returns 202 with the job |
| Import status | `GET /v1/admin/content/imports/{id}` | Counts and the line report |
| Review queue | `GET /v1/admin/content/queue` | Filter by entity, state, subject, source. Keyset paging as in `pagination.ts` |
| Read a revision | `GET /v1/admin/content/revisions/{id}` | Content, validation, provenance, field diff against the published revision, nearest-neighbour hint |
| Open a draft | `POST /v1/admin/content/questions/{id}/revisions` | Copies the published revision. 409 if an open revision exists |
| Edit a draft | `PATCH /v1/admin/content/revisions/{id}` | Only in `draft` or `changes_requested`, with `If-Match` on the revision's version |
| Transition | `POST /v1/admin/content/revisions/{id}/transitions` | `{action, expected_state, note}` |
| Sources | `GET` and `POST /v1/admin/content/sources` | Recording a rights basis is a separate audited action |
| Reports | `GET /v1/admin/content/reports`, `POST .../{id}/dismiss` | |

Student routes, with per-plan rate limits:

| Operation | Route |
| --- | --- |
| Search | `GET /v1/questions/search` |
| By IDs | `GET /v1/questions?ids=` (at most 50) |
| Facets | `GET /v1/questions/facets` |
| Papers | `GET /v1/papers`, `GET /v1/papers/{id}` |
| Worksheet sets | `GET /v1/worksheet-sets`, `GET /v1/worksheet-sets/{id}` |
| Report | `POST /v1/questions/{id}/reports`, `GET /v1/me/content-reports` |

llm_orchestration gets signed internal `search` and `by-ids` routes over the
same published data, with a contract in `contracts/`, replacing the digest's
internal question-bank routes. Responses use the existing error envelope.
The pipeline adds no error code of its own. State conflicts use
`CONFLICT`, and validation failures use `BAD_REQUEST` with line numbers and
check codes in `details`.

## Security

- Staff authority comes from `accounts.role` in PostgreSQL on each request,
  never from a token claim, as for plans today.
- Import bundles are untrusted input even from staff: size and decompression
  limits, a line length limit of 1 MB, schema validation, rejecting HTML
  instead of cleaning it, and no URL fetching during import.
- Assets are served from our own origin with the stored MIME type,
  `X-Content-Type-Options: nosniff` and a long cache keyed by SHA-256.
- Question text reaches the tutor model through llm_orchestration. The
  internal contract marks stems and solutions as data, and
  llm_orchestration must quote them as such in prompts, so a hostile stem in
  a bundle cannot steer the tutor.
- `review_events` is append-only for the application role. Notes hold staff
  text only. Report notes are never copied into it.
- Logs carry IDs, states and counts, never content or report notes.

## Retention, export and deletion

- Questions, papers, worksheet sets and their revisions are reference data,
  not artefacts derived from a user session, so `RETENTION_DAYS` does not
  apply to them. This matches the treatment of offline packs in OFF-1.
- Staff columns (`created_by`, `reviewed_by`, `actor_id`) reference
  `accounts` with `ON DELETE SET NULL`. Deleting a staff account keeps the
  content and its history without the person.
- `content_reports` belong to the reporting account. They appear in the
  account export, cascade on account deletion and are counted by the purge
  audit. A report is deleted `RETENTION_DAYS` after it is resolved or
  dismissed. The fixing revision and its `review_events` stay, and hold no
  report text.
- Generated worksheets are job results and keep their current retention.

## Delivery plan

Each step is one commit on main with its tests, in this order.

1. **ADM-1 write side.** `admin_audit` and the decision on `FORBIDDEN`.
   `requireAdmin` and the read-only admin routes already exist. Staff write
   routes below need the audit table.
2. **Schema and state machine.** The migration with all tables, CHECKs and
   partial unique indexes, the seed chapter lists, and a pure transition
   module. Unit tests cover every row of [Transitions](#transitions);
   integration tests prove the indexes reject a second published or open
   revision and that two concurrent approvals give one 200 and one 409. Move
   the test database to a pinned pgvector image.
3. **Import job (CON-1).** `content_import` kind, bundle storage, JSON
   Schemas, validation, NFC normalization, hashing, dedup and embedding with
   the model check. Tests: an invalid line fails the whole bundle with line
   numbers and no content, the same bundle twice gives all duplicates, a
   model mismatch fails before validation, a killed worker leaves nothing.
4. **Review routes.** Queue, read with diff, drafts, edits and transitions.
   Tests: author cannot approve, co-author cannot approve, frozen states
   refuse edits, publish without a rights basis fails, publish supersedes.
5. **Student and internal reads.** Search, by IDs, facets and papers over
   published data, rate limits, internal contract. Tests: drafts and
   withdrawn revisions never appear, filtered search fills its limit on real
   pgvector, contract tests on both surfaces.
6. **PYQ papers and key revisions.** Paper publish with its items, the
   `key_revision` record, placeholders for withdrawn items. Tests: a paper
   with an unapproved item cannot publish, a key revision changes only key
   fields.
7. **Generated worksheets (CON-2).** Bank selection with seed, filters,
   template fallback and the optional result fields. Tests: deterministic
   selection, no repeats, nothing unpublished selected, oasdiff clean, the
   platform smoke PDF check still passes.
8. **Reports and worksheet sets (CON-3).** Report routes, triage, export and
   purge, curated sets. Tests: rate limit, one open report per question,
   export includes reports, purge removes them, publish resolves linked
   reports.
9. **Benchmark** the HNSW index on a representative bank and record the
   numbers in `docs/hardening.md`.

## Owner decisions

1. **Rights per source.** The digest does not say where the TotalEducationn
   corpus came from. The Delhi High Court [held in 1993](https://www.casemine.com/judgement/in/56090a24e4b01497111717b3)
   that an examination question paper is a work under the Copyright Act,
   with the compiler as author. The exception in
   [section 52(1)(i)](https://ipindia.gov.in/acts/copyright-act-1957/section-52-2)
   covers reproduction by a teacher or pupil in the course of instruction,
   and as part of the questions set in an examination or the answers to
   them. It may not cover a paid question bank.
   Neither the NTA bulletin nor the JEE Advanced archive grants reuse. The
   owner should get counsel's view and record a `rights_basis` for each
   source. Until then nothing imported can be published.
2. **Per-item or sampled review for official papers.** Version one requires
   a second person on every item. For official papers the owner may allow
   approving a whole paper after a recorded sample check, for example 10% of
   items plus every key revision.
3. **Single staff member.** The approval guard needs two admin accounts. If
   only one person runs content at launch, the owner must either accept a
   delay or allow self-approval for `key_revision` changes from a final
   official key, recorded as such in `review_events`.
4. **A narrower role.** Whether to add `editor` to `accounts.role`, which is
   a published enum change for web and Android.
5. **Rescoring.** Whether a final key revision rescores practice attempts
   already scored against the provisional key.
6. **Old worksheets.** Whether generated worksheets that contain a later
   withdrawn question show a notice.
7. **AI-drafted solutions.** Whether `ai_drafted` solutions are allowed at
   all, and whether students should see that label.
8. **Languages.** Whether Hindi and other NTA languages are in scope, since
   each would be a separate paper identity.
9. **Interchange format.** This design uses its own JSON Lines format. If
   content will come from vendors who export
   [1EdTech QTI](https://www.1edtech.org/standards/qti), a QTI-to-bundle
   converter can be added without changing the pipeline.

## Sources

Checked on 29 December 2026. Source text is paraphrased.

- NTA, [JEE (Main) 2026 Information Bulletin](https://cdnbbsr.s3waas.gov.in/s3f8e59f4b2fe7c5705bf878bbd494ccdf/uploads/2025/10/202510311145384616.pdf) (section 2.4, marking)
- NTA, [Public notice on the JEE (Main) 2026 Session 1 provisional answer key challenge](https://cdnbbsr.s3waas.gov.in/s3f8e59f4b2fe7c5705bf878bbd494ccdf/uploads/2026/02/202602041670681672.pdf)
- The Economic Times, [JEE Main 2026 Session 1 results and dropped questions](https://economictimes.indiatimes.com/news/new-updates/jee-main-2026-session-1-results-declared-direct-link-scorecard-questions-dropped-steps-to-download-and-view-result/articleshow/128409026.cms) (news report)
- IIT, [JEE (Advanced) past question papers](https://jeeadv.ac.in/archive.html)
- IP India, [Copyright Act, 1957, section 52](https://ipindia.gov.in/acts/copyright-act-1957/section-52-2)
- Delhi High Court, [Rupendra Kashyap v. Jiwan Publishing House, 1993](https://www.casemine.com/judgement/in/56090a24e4b01497111717b3)
- Unicode, [UAX #15: Unicode Normalization Forms](https://www.unicode.org/reports/tr15/)
- [JSON Lines](https://jsonlines.org/)
- PostgreSQL, [Partial indexes](https://www.postgresql.org/docs/current/indexes-partial.html) (partial unique index example)
- pgvector, [README](https://github.com/pgvector/pgvector/blob/master/README.md) (HNSW, filtering, iterative scans, 1.0 upgrade notes)
- Hugging Face, [all-MiniLM-L6-v2 model card](https://huggingface.co/sentence-transformers/all-MiniLM-L6-v2)
- KaTeX, [Security](https://katex.org/docs/security)
- KaTeX, [Options](https://katex.org/docs/options) (`throwOnError`, `trust`, `maxSize`, `maxExpand`)
- OWASP, [Cross Site Scripting Prevention Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Cross_Site_Scripting_Prevention_Cheat_Sheet.html)
- 1EdTech, [Question and Test Interoperability](https://www.1edtech.org/standards/qti)
