# Content review workflow design (CON-3)

Status: proposed, 29 December 2026. Nothing in this document is implemented.
Backlog item: CON-3 in [IMPROVEMENTS.md](../IMPROVEMENTS.md#content-pipeline).
Parent design: [content-pipeline.md](content-pipeline.md), which defines the
content revision states, the second-person approval rule and the outline of
student reports. This document is the CON-3 build specification. It fixes
the review queue, the report and grading review states, who may do what, and
what every action must leave in the audit log.

## Summary

- One **review queue** for staff holds three kinds of work: content
  revisions waiting for a second person, student reports on questions, and
  grading reviews of a student's evaluation.
- **Content revisions** keep the parent design's eight states and
  transitions unchanged. CON-3 adds only the queue view and the audit rows.
- **Content reports** have four states: `open`, `triaged`, `resolved` and
  `dismissed`. A report never changes content. Staff link it to a fixing
  revision or dismiss it with a resolution code.
- **Grading reviews** have six states: `flagged`, `requested`, `in_review`,
  `overridden`, `confirmed` and `cancelled`. The system flags an evaluation
  when the grading model marks a question `needs_review`. Staff read the
  student's script only after the student asks for a review and consents.
- An **override** changes per-question marks. The backend then re-totals from
  the stored per-question marks and never trusts a model or client total.
- **Roles** stay `student` and `admin`, read from PostgreSQL on every
  request. The system actor covers worker and in-transaction actions.
- **Audit**: every state change writes one `audit_log` row in the same
  transaction as the change, so a change without its audit row cannot
  commit. Refused attempts and staff reads are audited too. Audit rows hold
  IDs, states and closed codes only: no script text, notes or marks.

## Scope

In scope: the review queue, content report states and transitions, grading
review states and transitions, the override and re-total rule, roles and
separation of duties, audit events and their rules, the tables, the routes,
retention and export, metrics, the delivery plan and the owner decisions.

Out of scope:

- The content revision states and the import job. They are in the parent
  design and in [question-bank.md](question-bank.md).
- Curated worksheet sets. The parent design lists them under CON-3 step 8,
  but they reuse the revision states and need no new workflow. They ship as
  their own commit after this one.
- Notifying a student that a review finished. `notification_outbox` has a
  closed event CHECK and a published contract, so a new event is a separate
  change. The student sees the state on the evaluation.
- Appeals after a decision, and second-person checks on overrides. Both are
  [owner decisions](#owner-decisions).
- Teacher accounts (SCH-1). If they come, a teacher is a new reviewer role
  scoped to an organization, and this workflow applies to them unchanged.

## What exists today

- Roles are `student` and `admin` in `accounts.role`. `requireAdmin` in
  `src/auth.ts` reads the role from PostgreSQL and returns 403 with the
  `UNAUTHORIZED` code. The closed enum in `src/errors.ts` has no
  `FORBIDDEN`.
- `audit_log` (migration 015) is append-only through triggers. It has a
  closed CHECK on `event` and outlives the account. `src/audit.ts` writes
  the stdout line first, inserts the row after the action, and never throws.
  That is right for reads and for the purge, but not for state changes that
  move a student's marks.
- An evaluation is a `jobs` row of kind `evaluation`. Its result is
  `{feedback: string}`, the text of the verify phase in llm_orchestration
  (`app/grading.py`). There are no per-question marks, no total and no
  `needs_review` flag anywhere in the backend. The draft contract in
  `contracts/openapi.contract.yaml` already has a `Verdict` enum with
  `needs_review` and a per-question `QuestionEvaluation`.
- The retention job deletes `jobs` rows older than `RETENTION_DAYS` and
  counts deletions by kind in `retention_audit`. Account erasure deletes
  owned tables explicitly in `src/erasure.ts`.
- No content tables exist yet. CON-1 adds them.

## Changes to the parent design

| Parent design | This document | Reason |
| --- | --- | --- |
| `GET /v1/admin/content/queue` for content only | `GET /v1/admin/review-queue` for all three kinds | CON-3 asks for one queue screen. Grading reviews are not content and should not sit under `/content/` |
| `POST /v1/admin/content/reports/{id}/dismiss` | `POST /v1/admin/content/reports/{id}/transitions` with `triage` or `dismiss` | Same shape as revision transitions, with `expected_state` |
| Step 1 names an `admin_audit` table | The existing `audit_log` with new event names | Migration 015 already built the append-only table |
| Report state changes not audited | Every report transition writes an audit row | CON-3 says every change goes to the audit log |
| `resolved` when the fix is published or the revision is withdrawn | Also back to `open` when the linked fix is rejected | Otherwise a rejected fix leaves the report stuck in `triaged` |
| Grading `needs_review` left to CON-3 | [Grading reviews](#grading-reviews) | This document |

## Review queue

`GET /v1/admin/review-queue` lists open work, oldest first, with keyset
paging as in `src/pagination.ts`. Items carry IDs, kind, state, age and
closed codes only. Detail comes from each kind's own route.

| Kind | Enters the queue in | Leaves the queue in |
| --- | --- | --- |
| `content_revision` | `in_review`, `approved` | Any other state |
| `content_report` | `open`, `triaged` | `resolved`, `dismissed` |
| `grading_review` | `requested`, `in_review` | `overridden`, `confirmed`, `cancelled` |

Filters are `kind`, `state`, `subject` for content and `claimed_by=me` for
grading reviews. A `flagged` grading review is not in the queue: until the
student asks, staff have no consent to read the script.

## Roles and separation of duties

| Actor | Who | Can |
| --- | --- | --- |
| Student | Any signed-in account, including an admin acting on their own data | Report a published question, request or cancel a review of their own evaluation, read their own reports and reviews |
| Staff | An account with `role = 'admin'` in PostgreSQL at the time of the request | Read the queue, triage and dismiss reports, claim, release, override and confirm grading reviews, and the parent design's revision actions |
| System | The worker or a transaction started by another action | Flag evaluations, open `dependency` reports, resolve or reopen reports, release stale claims |

Rules:

- Staff authority is never a token claim. A demoted admin loses every staff
  action on the next request, including a claim they hold.
- Staff may not act on their own data. The guard compares account IDs: a
  reviewer cannot dismiss a report they filed, and cannot claim, override or
  confirm a review of their own evaluation.
- Content approval keeps the parent rule: the reviewer is neither the author
  nor an editor of the revision.
- Only the claimant may override or confirm a grading review. Another admin
  must wait for a release, so two reviewers cannot decide one review.
- Every staff action is also a guarded `UPDATE ... WHERE id = $1 AND
  state = $expected`. Zero rows returns 409 `CONFLICT` with the current
  state in `details`.

## Content reports

A report is a student's claim that a published question is wrong. Kinds are
`user` (a student) and `dependency` (opened by the system when a withdrawal
leaves a published paper or worksheet set pointing at a question with no
published revision, as in the parent design).

### Report states

| State | Meaning | Reporter sees | In the queue | Next states |
| --- | --- | --- | --- | --- |
| `open` | New, or a linked fix was rejected | Received | Yes | `triaged`, `dismissed`, `resolved` |
| `triaged` | Linked to an open revision that fixes it | Being fixed | Yes | `resolved`, `dismissed`, `open` |
| `resolved` | The fix was published, or the question was withdrawn | Fixed, or Removed | No | none |
| `dismissed` | No change, with a resolution code | Closed, with the code | No | none |

### Report transitions

| Action | From | To | Who | Guard |
| --- | --- | --- | --- | --- |
| `create` | none | `open` | Student or system | Students: the question has a published revision, at most 20 reports per account per day, and one `open` or `triaged` report per account and question |
| `triage` | `open` | `triaged` | Staff | Links a `draft` or `changes_requested` revision of the same question, or opens one from the published revision in the same transaction |
| `dismiss` | `open` or `triaged` | `dismissed` | Staff | A resolution code and a note are required, and the reviewer is not the reporter |
| `reopen` | `triaged` | `open` | System, inside `reject` of the linked revision | The link is cleared |
| `resolve` | `open` or `triaged` | `resolved` | System, inside `publish` of the linked revision or `withdraw` of the question | `publish` resolves the reports linked to it, `withdraw` resolves every open or triaged report on the question. A `dependency` report resolves when its item has a published revision again |

Resolution codes are a closed list: `fixed` and `withdrawn` (set by the
system), and `duplicate`, `not_an_error`, `cannot_reproduce` and
`out_of_scope` (chosen by staff on `dismiss`). Report reasons are the parent
design's list: `wrong_answer`, `wrong_solution`, `typo`, `rendering`,
`unclear` and `other`.

Many reports may link to one fixing revision. The staff note on a dismissal
is shown to the reporter, so it is written for them. The reporter's own note
is plain text, at most 1,000 characters, and is never copied into
`review_events`, `audit_log` or logs.

## Grading reviews

A grading review is a second look by a person at a student's evaluation. It
concerns one student's script, so it is personal data under retention, not
content.

### Prerequisite: structured grading results

Overrides need per-question marks. Today llm_orchestration returns one text
field. CON-3 grading depends on a versioned internal result,
`grading-result.v2`, with a contract in `contracts/`:

- `questions`: ordered items with `question_no` (1 to 200), `label` (the
  student's own numbering, at most 32 characters), `max_marks`,
  `min_marks`, `marks`, `verdict` from the draft contract's `Verdict` enum,
  and `flag_reason` when the verdict is `needs_review`.
- `flag_reason` is a closed list: `verify_disagreed` (the verify phase
  changed the grade phase's marks), `unreadable` and `low_confidence`.
- `feedback`, as today. The v2 result has no total field.

The backend validates the result against the contract, rejects marks
outside `[min_marks, max_marks]` or not a multiple of 0.25, and stores it in
`evaluation_questions`. The public evaluation keeps `feedback` and gains
optional `questions`, `total`, `max_total`, `provisional` and `review`
fields, which is additive under the oasdiff gate. A job graded under
`grading-v1` has no per-question rows, so it can be neither flagged nor
reviewed. This change is in llm_orchestration and is not part of this
repository's work.

### Grading review states

| State | Meaning | Student sees | Staff may read the script | Next states |
| --- | --- | --- | --- | --- |
| `flagged` | The model marked at least one question `needs_review` | Marks are provisional, with a request button | No | `requested` |
| `requested` | The student asked for a review and consented to staff reading the script | Review requested | Yes | `in_review`, `cancelled` |
| `in_review` | Claimed by one staff member | In review | Yes, the claimant | `overridden`, `confirmed`, `requested` |
| `overridden` | Marks changed and re-totalled | Marks changed, with the staff note | No | none |
| `confirmed` | Marks kept | Marks confirmed, with the staff note | No | none |
| `cancelled` | The student withdrew the request before a claim | Not reviewed | No | none |

### Grading review transitions

| Action | From | To | Who | Guard |
| --- | --- | --- | --- | --- |
| `flag` | none | `flagged` | System, when it stores a `grading-result.v2` result | At least one question has verdict `needs_review` |
| `request` | none or `flagged` | `requested` | The evaluation owner | The evaluation succeeded with a v2 result, `consent` is true, at least 7 days remain before retention deletes it, and at most 10 requests per account per day |
| `cancel` | `requested` | `cancelled` | The evaluation owner | None |
| `claim` | `requested` | `in_review` | Staff | The claimant is not the evaluation owner |
| `release` | `in_review` | `requested` | The claimant, or the system after 24 hours without a decision | None |
| `override` | `in_review` | `overridden` | The claimant | A note is required, at least one question's marks change, and every new mark is within its bounds |
| `confirm` | `in_review` | `confirmed` | The claimant | A note is required |

One review exists per evaluation, enforced by a unique key on `job_id`. A
request is refused with 409 `CONFLICT` once a review is terminal. While a
review is `flagged`, `requested` or `in_review`, the evaluation shows
`provisional: true`.

### Override and re-total

An override sends `{question_no, marks}` for each changed question. In one
transaction the backend:

1. Locks the review row with the guarded update and the evaluation's rows.
2. Writes one `grading_overrides` row per changed question with the marks
   before and after.
3. Sets `evaluation_questions.marks` to the new value. `model_marks` is
   never changed.
4. Recomputes `evaluation_results.total` as the sum of
   `evaluation_questions.marks` for the job and stores it.
5. Writes the audit row.

Neither the model's arithmetic nor a client total is trusted. This is what
the old orchestrator did. Worked example, with JEE Main marking of +4 and −1:

| Question | Max | Min | Model marks | Override | Marks |
| --- | --- | --- | --- | --- | --- |
| 1 | 4 | -1 | 4 | | 4 |
| 2 | 4 | -1 | -1 | 4 | 4 |
| 3 | 4 | -1 | 0 | | 0 |
| 4 | 4 | -1 | 4 | 0 | 0 |
| 5 | 4 | -1 | 2.5 | 3 | 3 |

Model total 9.5, total after override 11, out of 20.

## Audit requirements

These follow the "when, where, who and what" rule and the data exclusions
in the [OWASP Logging Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Logging_Cheat_Sheet.html).

### Audit events

New values for the `audit_log.event` CHECK and for
`contracts/audit/event.json`, each with a closed `details` schema:

| Event | Actions | Actor | Target account | Details |
| --- | --- | --- | --- | --- |
| `content.report_transition` | `create`, `triage`, `dismiss`, `reopen`, `resolve` | Student, staff or system | The reporter, or null for `dependency` | `report_id`, `question_id`, `action`, `from_state`, `to_state`, `reason`, `resolution`, `revision_id` |
| `content.revision_transition` | `create`, `edit`, `submit`, `approve`, `request_changes`, `reject`, `publish`, `supersede`, `withdraw` | Staff or system | Null | `entity`, `revision_id`, `action`, `from_state`, `to_state`, `import_id` |
| `content.source_rights_recorded` | `record_rights` | Staff | Null | `source_id`, `kind` |
| `grading.review_transition` | `flag`, `request`, `cancel`, `claim`, `release`, `override`, `confirm` | Student, staff or system | The evaluation owner | `review_id`, `job_id`, `action`, `from_state`, `to_state`, `flag_reason`, `request_reason`, `questions_changed` |
| `admin.read` | Queue, report, revision and grading review reads | Staff | The evaluation owner or reporter, when there is one | The existing shape, with the new operation IDs |

`from_state` is null for `create` and `flag`, and for `request` when no
review existed. A `request` row is written only after the student consented,
so consent needs no field of its own.

### Rules

- **Same transaction.** A succeeded state change inserts its `audit_log` row
  through the transaction's client, and an insert failure rolls the change
  back with 500 `INTERNAL_ERROR`. The stdout line is written after commit.
  `src/audit.ts` gains a variant that takes a transaction client and throws.
  The existing best-effort `audit` stays for reads and refusals.
- **Refusals.** A transition refused by a guard is audited after the
  response with outcome `rejected` (409 or 400) or `denied` (403), the
  action and the state the caller expected. Unauthenticated calls use
  `unauthenticated`, as `auditAdminRead` does.
- **System actions** use `actor_type` `system`, the `request_id` of the
  request or job that caused them, and the route of that request or the job
  kind.
- **One row per action.** A `publish` that supersedes a revision and
  resolves three reports writes one `publish`, one `supersede` and three
  `resolve` rows, all with the same `request_id`.
- **Reads of personal data.** Opening a grading review detail returns the
  script and is always an `admin.read` row with the owner as target. The
  read is refused with 403 unless the review is `requested` or `in_review`,
  and in `in_review` only the claimant may read it.
- **Excluded data.** Audit rows never hold script text, feedback, report or
  staff notes, question content, marks, totals, emails or tokens. Marks are
  personal data under retention, and audit rows are kept forever.
  `questions_changed` is a count.
- **Kept forever, neither exported nor purged**, as `audit_log` is today.
  Actor and target are bare UUIDs with no foreign key.

### Domain history

The audit log proves who did what and when. The domain tables keep what
changed, for as long as the data itself lives:

- Content: `review_events` from the parent design, append-only, kept with
  the content, staff text only.
- Reports: the row's state, `fix_revision_id`, resolution and resolver.
- Grading: `grading_overrides`, one row per changed question with marks
  before and after. A trigger refuses UPDATE. Rows go only when their
  evaluation goes, through retention or erasure.

## Data model

One additive migration after CON-1's. States, kinds and codes are `text`
with a CHECK over the closed lists above. Staff columns reference
`accounts` with `ON DELETE SET NULL`.

| Table | Key columns | Notes |
| --- | --- | --- |
| `content_reports` | `id`, `kind`, `account_id`, `question_id`, `revision_id`, `paper_id`, `worksheet_set_id`, `reason`, `note`, `state`, `fix_revision_id`, `resolution`, `resolution_note`, `resolved_by`, `resolved_at`, `created_at` | `account_id` cascades on account deletion and is null only for `dependency`. Partial unique index on `(account_id, question_id)` where `kind = 'user'` and the state is `open` or `triaged` |
| `evaluation_results` | `job_id` primary key, `schema`, `max_total`, `model_total`, `total`, `updated_at` | Cascades from `jobs` |
| `evaluation_questions` | `job_id`, `question_no`, `label`, `max_marks`, `min_marks`, `model_marks`, `marks`, `verdict`, `flag_reason` | Primary key `(job_id, question_no)`. CHECK `min_marks <= marks <= max_marks` and quarter steps |
| `grading_reviews` | `id`, `job_id` unique, `account_id`, `state`, `flag_reason`, `request_reason`, `request_note`, `consented_at`, `claimed_by`, `claimed_at`, `decided_by`, `decided_at`, `decision_note`, `created_at`, `updated_at` | Cascades from `jobs`. `consented_at` is not null in every state except `flagged` |
| `grading_overrides` | `id`, `review_id`, `job_id`, `question_no`, `marks_before`, `marks_after`, `actor_id`, `created_at` | Cascades from `grading_reviews`. No UPDATE |

Indexes serve the queue: `(state, created_at, id)` on `content_reports` and
on `grading_reviews`. Request reasons are a closed list:
`marks_too_low`, `marks_too_high`, `wrong_question_match`, `unreadable` and
`other`. `request_note`, `note` and the staff notes are plain text of at
most 1,000 characters for students and 2,000 for staff.

## API

Staff routes use `requireAdmin` and the internal ingress path in
[RUNBOOK.md](../RUNBOOK.md#admin-read-access), under the `admin` tag. Refusals
use 403 `UNAUTHORIZED`, the code `requireAdmin` returns today, until ADM-1
adds a `FORBIDDEN` code through the oasdiff gate.

| Operation | Route | Notes |
| --- | --- | --- |
| Review queue | `GET /v1/admin/review-queue` | Filters and paging as in [Review queue](#review-queue) |
| Report list and detail | `GET /v1/admin/content/reports`, `GET /v1/admin/content/reports/{id}` | Detail includes the reporter's note, never their email |
| Report transition | `POST /v1/admin/content/reports/{id}/transitions` | `{action, expected_state, revision_id, resolution, note}` |
| Grading review detail | `GET /v1/admin/grading-reviews/{id}` | Script, per-question marks, model marks and override history |
| Grading review transition | `POST /v1/admin/grading-reviews/{id}/transitions` | `{action, expected_state, note, marks}` |

Revision routes are the parent design's.

Student routes:

| Operation | Route | Notes |
| --- | --- | --- |
| Report a question | `POST /v1/questions/{id}/reports` | 201, then 409 `CONFLICT` while an open report exists, 429 `CONFLICT` over the daily limit, as other limits do today |
| Own reports | `GET /v1/me/content-reports` | State and resolution code |
| Request a review | `POST /v1/evaluations/{id}/review` | `{reason, note, consent: true}`. 404 `NOT_FOUND` for another account's evaluation |
| Cancel a request | `DELETE /v1/evaluations/{id}/review` | Only in `requested` |
| Evaluation with review | `GET /v1/evaluations/{id}` | The additive fields above |

None of these routes creates a job, so none takes an `Idempotency-Key`. A
repeated request is safe: the unique keys turn it into 409 `CONFLICT` with
the current state. Bad bodies return 400 `BAD_REQUEST`.

## Security

- Script text reaches staff only through the grading review detail, only
  with recorded consent, and only through the internal ingress path.
- Notes are plain text, stored as written and escaped on display, never
  rendered as HTML or KaTeX.
- Logs carry IDs, states and codes, never notes, scripts or marks.
- A claim does not survive a role change: every action re-reads the role.

## Retention, export and deletion

- `grading_reviews`, `grading_overrides`, `evaluation_results` and
  `evaluation_questions` are derived from the script, so they go with their
  evaluation after `RETENTION_DAYS`. The retention job deletes them in its
  own CTEs before `jobs`, so `retention_audit` counts `grading_review` and
  `evaluation_question` rows instead of hiding them in a cascade.
- `content_reports` belong to the reporter. They are deleted
  `RETENTION_DAYS` after they are resolved or dismissed, as the parent
  design says, and cascade on account deletion. `dependency` reports have no
  owner and are kept with the content.
- The account export includes the account's reports and, for each
  evaluation, its review state, notes and override history. Reviewer
  account IDs are left out of the export.
- `src/erasure.ts` deletes the new owned tables explicitly, and its tests
  check they are empty after a purge.
- Audit rows stay, as above.

## Observability

- `review_queue_items` gauge by `kind` and `state`, and
  `review_queue_oldest_seconds` by `kind`, computed from the queue index at
  scrape time like the job queue depth.
- `review_transitions_total` counter by `kind`, `action` and `outcome`.
- An alert when `grading_review` items in `requested` are older than 72
  hours, added to `deploy/observability` with promtool cases.

## Delivery plan

Each step is one commit on main with its tests.

1. **Audit in the transaction.** The transaction variant in `src/audit.ts`,
   the new events in the CHECK and the contract. Tests: a failed audit insert
   rolls back the change, every new event validates against the contract,
   details reject unknown fields.
2. **Reports.** After CON-1's migration and review routes: the
   `content_reports` table, report routes, transitions, the hooks in
   `publish`, `reject` and `withdraw`, export and retention. Tests: rate
   limit, one open report per account and question, every row in
   [Report transitions](#report-transitions) and a refusal for each guard,
   reject reopens, publish resolves linked reports only, withdraw resolves
   all, one audit row per action, export includes reports, purge removes
   them.
3. **Structured grading results.** After llm_orchestration ships
   `grading-result.v2`: the contract test, `evaluation_results` and
   `evaluation_questions`, the additive public fields and `flag`. Tests:
   out-of-bounds marks are refused, the stored total is the sum, oasdiff
   is clean, the platform smoke evaluation still passes.
4. **Grading reviews.** Tables, routes, transitions, the stale-claim release
   and the queue. Tests: every row in
   [Grading review transitions](#grading-review-transitions), the owner
   cannot claim, only the claimant decides, two concurrent claims give one
   200 and one 409, staff cannot read a `flagged` script, the worked example
   re-totals to 11, each read and change writes one audit row, retention and
   erasure remove the rows.
5. **Queue metrics and alert.**

## Owner decisions

1. **Staff access to flagged scripts.** This design lets staff read a script
   only after the student asks. Letting staff fix flagged grades unasked
   needs new copy under the stored-data rule in
   [privacy-decisions.md](../privacy-decisions.md#2-age-18-only).
2. **Second person on overrides.** Version one lets one reviewer decide. The
   owner may require a second admin when the total moves by more than a set
   amount.
3. **Appeals.** Whether a student may ask again after `confirmed` or
   `overridden`.
4. **Review times.** Whether the product promises a response time. The
   72-hour alert is an operational default, not a promise.
5. **Who reviews grades.** Whether content staff and grading staff are the
   same people, or `admin` is split into narrower roles, which widens the
   published `role` enum.

## Sources

Checked on 29 December 2026. Source text is paraphrased.

- OWASP, [Logging Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Logging_Cheat_Sheet.html) (which event attributes to record, and data to exclude)
