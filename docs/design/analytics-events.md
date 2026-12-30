# Product analytics events and retention (ANA-2)

Status: proposed, 29 December 2026. Only the server-side events in
`analytics_events` (migration 011) and their list route are implemented.
Backlog item: [ANA-2](../IMPROVEMENTS.md#ana-2-first-party-product-events-with-retention).
The aggregate funnel in [ANA-1](../IMPROVEMENTS.md#ana-1-activation-funnel-from-existing-tables)
needs none of this and can ship first.

This document fixes the event catalogue, the ingest contract that web
(website_frontend) and Android (5thbrain-android) build against, consent,
and how long each piece of analytics data is kept. It is engineering input,
not legal advice. The owner confirms [Owner decisions](#owner-decisions)
with counsel and records the result in
[privacy-decisions.md](../privacy-decisions.md) before any client sends an
event.

## Summary

- Two kinds of event share one table. **Server events** (six names, live
  today) are written by the backend in the same transaction as the action
  they describe. **Client events** (nine names, proposed) are sent by the
  apps to `POST /v1/analytics/events` in batches.
- The catalogue is **closed**. Every name and every property is listed
  below and published as an enum in OpenAPI. A property is an enum, a
  bounded integer or a boolean. There are no free-text fields, so no
  question text, chat text, search query, URL, email or device identifier
  can be sent.
- Client events need **opt-in consent**, off by default, given and
  withdrawn in the app. Withdrawal deletes the account's client events in
  the same transaction. Section 6(1) of the DPDP Act limits consent to data
  necessary for the purpose, and analytics is not needed to run the
  service, so this design does not bundle it with registration.
- **Retention.** Raw events, server and client, expire after
  `RETENTION_DAYS` (90) counted from when the server stored them, are in
  the account export and cascade on purge. A nightly rollup keeps daily
  counts with no account ID, with any cell under 10 accounts merged into
  `other`, for 25 months.
- **No third-party SDK** in web or Android. Events go only to our API, with
  the same bearer token as every other call.

## Scope

In scope: the event catalogue, the ingest route, consent, client buffering
rules, storage, retention, export and deletion, and the daily rollup.
Out of scope:

- Dashboards and query tooling. Staff read the rollup through one admin
  route (ADM-1 pattern). Ad hoc analysis runs read-only on a replica.
- Signed-out traffic. There is no event route without a bearer token and
  no anonymous identifier. Landing-page and registration-form drop-off are
  not measured. ANA-1 measures activation from registration onwards.
- Crash and performance reporting. Those are diagnostics, a separate
  purpose with its own Play Data safety category.
- Experiments and feature flags.
- Plan changes. PAY-1 adds the server event `plan.changed` when
  subscriptions exist, written with the entitlement change.

## Event model

Every row in `analytics_events` has these fields. Client-only fields are
null on server rows.

| Field | Server events | Client events |
| --- | --- | --- |
| `id` | Generated | Generated |
| `account_id` | From the action | From the bearer token, never from the body |
| `name` | Closed list | Closed list |
| `source` | `server` | `web` or `android`, from the batch `surface` |
| `subject_id` | Job or tutor session ID | Null |
| `outcome` | `succeeded` or `failed` on `*.finished` | Null |
| `props` | `{}` | Closed per-name object, see [Properties](#properties) |
| `client_event_id` | Null | Client-generated UUID, unique per account |
| `app_session_id` | Null | Random UUID per app session |
| `seq` | Null | Order within the app session, from 0 |
| `occurred_at` | Null | Client clock, used for ordering only |
| `app_version` | Null | `major.minor.patch` from the batch |
| `created_at` | Insert time | Receipt time. Retention counts from this. |

Retention never uses `occurred_at`, so a wrong or hostile client clock
cannot keep a row longer. An app session starts when the app opens or comes
back after more than 30 minutes in the background, and gets a new random
`app_session_id`. It is not stored on the device after the session ends,
and it is never reused across accounts.

## Server events

Implemented in migration 011 and `src/analytics.ts`. They are written in
the transaction that changes the domain state, so replays, quota
rejections, stale completions and PDF jobs write nothing.

| Event | Written when | Subject |
| --- | --- | --- |
| `tutor.turn` | A text turn is admitted against the daily quota (`reserve`) | Tutor session |
| `voice.turn` | A voice turn, including a REST recorded turn, is admitted | Tutor session |
| `worksheet.requested` | A worksheet job is created, not on an Idempotency-Key replay | Job |
| `worksheet.finished` | The lease-guarded `finish` ends a worksheet job, with `outcome` | Job |
| `grading.requested` | An evaluation job is created, not on a replay | Job |
| `grading.finished` | The lease-guarded `finish` ends an evaluation job, with `outcome` | Job |

Server events are kept for every account, with or without analytics
consent. They come from the quota and job records the service already
needs, they are shown to the user by `GET /v1/analytics/events` and they
hold no content. Whether they should also follow the consent switch is the
first [owner decision](#owner-decisions).

## Client events

| Event | Sent when | Properties | Question it answers |
| --- | --- | --- | --- |
| `app.opened` | An app session starts | None | Weekly active accounts per surface, session counts |
| `screen.viewed` | A top-level screen becomes visible | `screen`, `from_screen` | Navigation paths, which screens precede an upgrade |
| `upgrade.prompt_shown` | An upgrade prompt or the pricing screen is shown | `screen`, `trigger` | Which prompts and screens lead to an upgrade |
| `upgrade.prompt_dismissed` | The user closes an upgrade prompt | `screen`, `trigger` | Prompt fatigue per trigger |
| `upgrade.checkout_started` | The user starts checkout from a prompt | `screen`, `trigger` | Prompt-to-checkout conversion. PAY-1's `plan.changed` closes the funnel. |
| `voice.session_started` | The voice tutor opens the microphone | `screen` | Where voice is started from |
| `voice.session_ended` | A voice session closes for any reason | `end_reason`, `duration_s`, `turns` | Where and why voice sessions are abandoned |
| `flashcards.session_ended` | The user leaves a flashcard review | `cards_reviewed`, `duration_s` | Review depth per session |
| `question.search_performed` | A question bank search returns | `screen`, `results` | Searches with no results, without the query |

A voice session that ends with `turns` equal to 0 is the abandonment case
the backlog asks about. `end_reason` separates leaving from failures. The
server's `voice.turn` count for the same day is the cross-check.

## Properties

| Property | Type | Values |
| --- | --- | --- |
| `screen` | enum | `home`, `tutor`, `voice`, `question_bank`, `pyq`, `evaluation`, `lessons`, `roadmap`, `mastery`, `flashcards`, `worksheets`, `pricing`, `account` |
| `from_screen` | enum | `none`, `home`, `tutor`, `voice`, `question_bank`, `pyq`, `evaluation`, `lessons`, `roadmap`, `mastery`, `flashcards`, `worksheets`, `pricing`, `account` |
| `trigger` | enum | `quota_reached`, `pro_feature`, `pricing_opened`, `banner` |
| `end_reason` | enum | `user_ended`, `left_screen`, `app_backgrounded`, `network_lost`, `mic_denied`, `quota_reached`, `server_error` |
| `duration_s` | integer | 0 to 14400 |
| `turns` | integer | 0 to 1000 |
| `cards_reviewed` | integer | 0 to 1000 |
| `results` | integer | 0 to 100 |

Every property listed for an event is required, and no other property is
allowed (`additionalProperties: false`). Integers outside their range fail
validation; clients clamp `duration_s` before sending. Screens are named by
product area, never by route, because routes carry IDs.

### Changing the catalogue

- Adding a name, a property or an enum value is one backend commit that
  updates the migration CHECK, the OpenAPI enum and this table, followed by
  client releases. Clients send only names in the contract they were built
  with.
- A name or value is never removed from the request schema. It is marked
  deprecated in OpenAPI, the server drops it on receipt (counted in
  `dropped`), and old app versions keep working.
- A property never changes meaning. A new meaning gets a new name.

## Ingest API

`POST /v1/analytics/events` (`recordAnalyticsEvents`), bearer token,
`Content-Type: application/json`, body limit 32 KiB. The backlog named the
path `/v1/events`. This design puts it next to the existing
`GET /v1/analytics/events` so one tag and one module own both directions.

```json
{
  "surface": "android",
  "app_version": "1.4.0",
  "events": [
    {
      "client_event_id": "5b0e3f0c-5d0e-4a3b-9a57-8f3f1c9e2a10",
      "name": "screen.viewed",
      "occurred_at": "2026-12-29T10:15:02.120Z",
      "app_session_id": "0d6c8a4e-2f4b-4f5e-8f9a-3b1c2d4e5f60",
      "seq": 3,
      "props": { "screen": "pricing", "from_screen": "tutor" }
    },
    {
      "client_event_id": "a3c1e2d4-7b8f-4c6d-9e0a-1b2c3d4e5f61",
      "name": "voice.session_ended",
      "occurred_at": "2026-12-29T10:21:40.004Z",
      "app_session_id": "0d6c8a4e-2f4b-4f5e-8f9a-3b1c2d4e5f60",
      "seq": 4,
      "props": { "end_reason": "network_lost", "duration_s": 95, "turns": 0 }
    }
  ]
}
```

- `surface` is `web` or `android`. `app_version` matches
  `^\d{1,3}\.\d{1,3}\.\d{1,3}$`. `events` holds 1 to 50 items. `seq` is 0 to
  100000. `props` is validated by a `oneOf` keyed on `name`.
- The response is `200` with `{accepted, duplicates, dropped}`. The write is
  synchronous, so there is no job and no Idempotency-Key. Each event's
  `client_event_id` is the idempotency key: a retried batch inserts with
  `ON CONFLICT (account_id, client_event_id) DO NOTHING` and counts the
  conflicts as `duplicates`. A repeated ID inside one batch counts the same
  way.
- An event is **dropped** (stored nowhere, counted, no error) when the
  account has not granted consent, the name is deprecated, `occurred_at` is
  more than 72 hours before or 5 minutes after receipt, or the account has
  already stored 2,000 client events this UTC day. Clients treat a dropped
  event as delivered, so these cases cannot cause retry loops.
- The whole batch is **rejected** with `400 BAD_REQUEST` when any event
  fails the schema (unknown name or property, wrong type, out of range,
  more than 50 events). `details` names the failing index and keyword,
  never the value. Nothing in a rejected batch is stored.
- Other errors use the closed envelope: `401 UNAUTHORIZED` (including
  accounts pending deletion, whose sessions are revoked),
  `413 PAYLOAD_TOO_LARGE`, `415 UNSUPPORTED_MEDIA_TYPE`, and `429` with
  `Retry-After` above 30 requests per minute per account. The 429 uses the
  `CONFLICT` code, as sign-in, jobs and `/v1/status` do today.
- The request log keeps its usual fields (route, status, account, duration)
  and never the body.

### Consent routes

| Route | Body and effect |
| --- | --- |
| `GET /v1/analytics/consent` | Returns `{granted, notice_version, updated_at}`. Accounts that never chose get `granted: false` and null fields. |
| `PUT /v1/analytics/consent` | Body `{granted, notice_version, source}`, `source` is `web` or `android`, `notice_version` matches `^\d{4}-\d{2}-\d{2}$`. A change writes one ledger row and updates `accounts.analytics_consent`. A withdrawal also deletes the account's client events in the same transaction and returns the count as `deleted`. A repeat of the current state writes nothing. |

`GET /v1/auth/me` gains `analytics_consent` so clients learn the state at
sign-in without an extra call.

### Reading events

`GET /v1/analytics/events` keeps its shape and paging and gains the
optional item fields `source`, `props`, `app_session_id`, `seq` and
`occurred_at`, plus a `source` filter. Its description stops saying that
clients cannot write events. Adding names to the response enum is reported
by oasdiff as `response-property-enum-value-added`. The ingest step runs
`deploy/contract.sh`, and if v1.46.0 rates it an error, the step stops and
records the result in docs/plan.md before changing the enum.

## Client behaviour

Both clients follow the same rules.

- Send nothing until consent is granted, and clear the buffer on
  withdrawal, on sign-out and on account switch.
- Batch up to 20 events or 30 seconds, whichever comes first, with at most
  one request in flight. Retry `5xx`, `429` and network errors with
  exponential backoff from 5 seconds to 10 minutes. Discard a batch on
  `400`, which means a client bug, and report it in the client's own logs.
- Never put content, IDs from the domain, or text the user typed into an
  event. The closed schema rejects it anyway.

**Web.** Keep the buffer in memory. Keep `app_session_id` in
`sessionStorage`, so it ends with the tab. Flush on `visibilitychange` to
`hidden`, the last event a page can reliably observe, with
`fetch(..., {keepalive: true})`. `navigator.sendBeacon` cannot send the
`Authorization` header, and keepalive bodies are limited to 64 KiB, which
the 32 KiB route limit stays under. No cookies and no `localStorage` keys
are used for analytics.

**Android.** Keep the buffer in a Room table of at most 500 events and
drop the oldest past that. Delete events older than 72 hours before
sending, since the server would drop them. Upload with a unique WorkManager
job with a network constraint, so a killed process resumes the upload. The
Play Data safety form declares App activity, App interactions, collected,
not shared, optional, for Analytics. In-app search history is not
collected because the query is never sent.

## Data model

One migration (proposed `019_analytics_client.sql`) changes
`analytics_events` and adds one table. Migration 011's indexes stay.

| Table | Change |
| --- | --- |
| `analytics_events` | Add `source` (`server`, `web`, `android`, default `server`), `props jsonb NOT NULL DEFAULT '{}'` with `jsonb_typeof(props) = 'object'` and at most 512 bytes, and nullable `client_event_id`, `app_session_id`, `seq`, `occurred_at`, `app_version`. `subject_id` becomes nullable with a CHECK that it is set exactly when `source = 'server'`. Widen the name CHECK with the client names. Partial unique index on `(account_id, client_event_id)` where it is not null. |
| `analytics_consents` | Append-only ledger: `id`, `account_id` (cascade), `granted`, `notice_version`, `source`, `request_id`, `created_at`. A trigger rejects `UPDATE`. Same columns as `consent_events` in [notifications.md](notifications.md#data-model), so the two can merge if that ledger lands first. |
| `accounts` | Add `analytics_consent boolean NOT NULL DEFAULT false`, written in the same transaction as the ledger row. |
| `analytics_daily` | Rollup: `day`, `name`, `source`, `plan`, `dimension`, `value`, `events`, `accounts`. Primary key on the first six columns. No account ID and no foreign key. |

The ingest checks consent and the daily cap in the insert's transaction,
after locking the account row `FOR SHARE`, so a withdrawal that commits
first wins and nothing is stored after it.

## Retention, export and deletion

| Data | Kept for | Removed by |
| --- | --- | --- |
| `analytics_events`, `source = 'server'` | `RETENTION_DAYS` from `created_at` | The daily retention worker (live today), counted as `analytics_event` in `retention_audit` |
| `analytics_events`, client sources | `RETENTION_DAYS` from `created_at`, or until consent is withdrawn | The same retention worker, the consent withdrawal, and the account purge |
| `analytics_consents` | Life of the account | Cascade on the 30-day account purge |
| `analytics_daily` | 25 months from `day` | The rollup worker, after each run |
| Android buffer | At most 72 hours and 500 events | The client |
| Web buffer | The page lifetime | The browser |

- **Export.** The account export already lists `analytics`. It gains the
  new event fields, `analytics_consent` and the consent ledger.
- **Deletion.** A deletion request revokes sessions, so ingest returns 401
  at once. The 30-day purge removes events and the ledger by cascade, and
  the purge audit counts them. The erasure replay after a restore removes
  them again with the account.
- **Rollup.** At 02:00 UTC a leased worker aggregates the previous UTC day
  from raw rows: per event name, source and the account's plan, one
  dimension per enum or boolean property (`screen`, `trigger`,
  `end_reason`, and `none` for events without one). Any cell with fewer
  than 10 distinct accounts is added to the `other` value of its dimension,
  the same threshold ANA-1 uses. Each day is written once with
  `ON CONFLICT DO NOTHING`, so a rerun changes nothing. Integer properties
  are not rolled up, so their detail lasts `RETENTION_DAYS`. Because the
  rollup holds no account ID and merges small cells, purging an account
  leaves it unchanged; whether that counts as anonymised is an owner
  decision.
- **Backups.** Nightly dumps hold raw events for up to 29 more days
  ([backup-restore.md](../backup-restore.md#retention)). The erasure ledger
  removes purged accounts on restore. Withdrawn consent is not replayed, so
  a restore from before a withdrawal brings back client events until the
  retention worker or a new withdrawal removes them. Re-running withdrawals
  after a restore is listed under [Owner decisions](#owner-decisions).

Rule 8(3) of the DPDP Rules, in force from 13 May 2027, asks for logs of
processing to be kept for at least one year. That conflicts with the
90-day window here, as it does for the notification and audit tables. It is
the same owner decision recorded in [notifications.md](notifications.md#retention-export-and-deletion).

## Security

- `account_id` comes only from the verified access token. A body field
  with that name fails the schema.
- The closed schema with `additionalProperties: false` at every level is
  the content filter. No server code trims or scans strings, because no
  free string is accepted.
- The per-minute limit, the 2,000-event daily cap and the 32 KiB body limit
  bound storage at about 2,000 rows of at most 512 bytes of `props` per
  account per day.
- Responses send `Cache-Control: private, no-store`, like the list route.
- Staff routes expose only the rollup. No admin route returns raw rows,
  and the admin rollup read writes an `admin.read` audit line like the
  other admin routes.

## Delivery plan

Each step is one commit on main with its tests, in order.

1. **Consent.** `analytics_consents`, `accounts.analytics_consent`, the two
   consent routes and the `/v1/auth/me` field. Tests: default off, one
   ledger row per change and none for a repeat, the `UPDATE` trigger,
   withdrawal deleting only client rows, owner isolation, export, cascade,
   contract and oasdiff.
2. **Ingest.** The `analytics_events` columns, `POST /v1/analytics/events`,
   the list changes. Tests: every catalogue entry accepted and a mutation of
   each rejected with 400 and no rows; the 50-event and 32 KiB limits;
   duplicates within and across batches, including eight concurrent
   retries; each drop reason; the daily cap at the UTC boundary; consent
   withdrawn while a batch is in flight; 401 for pending deletion; 429 with
   `Retry-After`; retention by `created_at` with an old `occurred_at`; the
   name CHECK against the OpenAPI enum; contract and oasdiff.
3. **Rollup and admin read.** `analytics_daily`, the worker and
   `GET /v1/admin/analytics/daily` under `requireAdmin`. Tests: exact counts
   from fixtures, the merge of cells under 10 accounts, rerun safety, the
   25-month prune, no account ID in any response.
4. **Web client** in website_frontend, after the owner records the
   decision and the notice copy.
5. **Android client** in 5thbrain-android, with the Play Data safety update
   shipped in the same release.

Run `deploy/platform/run.sh` at every backend step that changes the image.

## Owner decisions

| Decision | Default in this design |
| --- | --- |
| Server events without consent | Kept for every account as service records, listed in `privacy-decisions.md` and the registration copy |
| Legal basis for client events | Consent, opt-in, off by default, separate from registration |
| Notice and consent copy | Owner and counsel write it. The two catalogue tables are the itemised list. |
| Raw event retention | `RETENTION_DAYS` (90), the same window as other derived data |
| Rollup retention and anonymity | 25 months, no account ID, cells under 10 accounts merged into `other` |
| Rule 8(3) one-year log retention | Decide before 13 May 2027, together with the notification and audit tables |
| Withdrawals after a restore | Not replayed in version one. The alternative is a hashed withdrawal list like the erasure ledger. |
| Error code for 429 | Keep `CONFLICT`. A `RATE_LIMITED` code changes the closed enum and goes through oasdiff. |
| Signed-out funnel | Not measured |

## Sources

Checked on 29 December 2026. Source text is paraphrased.

- MeitY, [Digital Personal Data Protection Act, 2023](https://www.meity.gov.in/static/uploads/2024/06/2bf1f0e9f04e6fb4f8fef35e82c42aa5.pdf) (sections 5, 6(1), 6(4), 6(6) and 8(7))
- [DPDP Rules, 2025, G.S.R. 846(E)](https://naavi.org/uploads_wp/2025/dpdpa_rules_english_2.pdf) (rules 1, 3 and 8(3); a copy of the Gazette text hosted by naavi.org)
- PIB, [Government notifies DPDP Rules](https://www.pib.gov.in/PressReleasePage.aspx?PRID=2190014)
- Google, [Play Console: provide information for the Data safety section](https://support.google.com/googleplay/android-developer/answer/10787469) (App activity data types)
- MDN, [RequestInit: keepalive](https://developer.mozilla.org/en-US/docs/Web/API/RequestInit) (64 KiB body limit)
- MDN, [Document: visibilitychange event](https://developer.mozilla.org/en-US/docs/Web/API/Document/visibilitychange_event)
- Android, [Persistent work with WorkManager](https://developer.android.com/develop/background-work/background-tasks/persistent)
- PostgreSQL, [INSERT and ON CONFLICT](https://www.postgresql.org/docs/current/sql-insert.html)
- IETF, [RFC 9562: Universally Unique IDentifiers](https://www.rfc-editor.org/rfc/rfc9562)
- oasdiff, [Change messages](https://raw.githubusercontent.com/oasdiff/oasdiff/main/checker/localizations_src/en/messages.yaml) (`response-property-enum-value-added`)
