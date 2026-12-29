# Notifications design: email, push and WhatsApp

Status: proposed, 29 December 2026. Only the event outbox it builds on
(`notification_outbox`, migration 012) is implemented.
Backlog items: NOT-1 and NOT-2 in [IMPROVEMENTS.md](../IMPROVEMENTS.md#notifications).
WhatsApp has no backlog item yet.

This document specifies which messages website_backend sends outside the
app, on which channel, under what consent, quiet hours and caps, and how
each provider is integrated. It is engineering input, not legal advice.
The owner confirms [Owner decisions](#owner-decisions) with counsel.

## Summary

- Five closed **categories** (`security`, `account`, `job_results`,
  `reminders`, `updates`) over three **channels** (email, FCM push for
  Android and web, WhatsApp Cloud API templates). Consent, quiet hours and
  caps are set per category.
- `security` and `account` mail is a legitimate use under section 7(a) of
  the DPDP Act. Every other category is **opt-in per category and
  channel**, off by default, and as easy to withdraw as to grant.
- Consent is an **append-only ledger** with the notice version shown,
  because section 6(10) of the Act puts the burden of proof on us.
- **Quiet hours** default to 22:00 to 07:00 in the account's time zone
  (`Asia/Kolkata`). Messages are deferred or, if they expire first,
  dropped. `updates` also stays inside 10:00 to 21:00.
- Events come from the existing `notification_outbox`. A router in the
  backend turns them into per-channel deliveries, and a leased worker
  checks consent, quiet hours and caps again at send time.
- Push and WhatsApp bodies carry **no user content**. Accounts pending
  deletion receive **nothing** outside the app, as
  [privacy-decisions.md](../privacy-decisions.md) section 3 requires.

## Scope

In scope: categories, consent, quiet hours, caps, the delivery queue, the three
channel adapters and their webhooks, export and deletion. Out of scope:

- SMS and phone OTP. TRAI requires DLT registration of the sender, header
  and every template first
  ([IMPROVEMENTS.md](../IMPROVEMENTS.md#notification-providers)).
- iOS. There is no iOS client. FCM would reach it through APNs later.
- An in-app inbox, and campaign tooling. `updates` go to everyone with
  consent through an ADM-1 admin action.
- Consent Managers under rule 4 of the DPDP Rules. The ledger has a
  `source` column so a later integration can write to it.
- The verification and reset flows. NOT-1 owns them. This design carries
  their messages.

## Categories and kinds

| Category | Kinds in version one | Basis | Channels | Default | Quiet hours | Cap |
| --- | --- | --- | --- | --- | --- | --- |
| `security` | `email_verification`, `password_reset`, `password_changed` | Legitimate use, s. 7(a) | Email | Always on | Ignored | None |
| `account` | `receipt`, `subscription_ending` (both after PAY-1) | Legitimate use, s. 7(a) | Email | Always on | Applied | None |
| `job_results` | `grading_finished`, `pdf_finished`, `worksheet_finished` | Consent | Push, email, WhatsApp | Off | Applied, with the user-action exception | One per job per channel |
| `reminders` | `daily_study` at a time the user picks | Consent | Push, email, WhatsApp | Off | Applied | One per channel per local day |
| `updates` | `announcement` (new features, exam dates) | Consent | Email, push, WhatsApp | Off | Applied, plus 10:00 to 21:00 | One per channel per 7 days |

Rules that follow from the table:

- A kind never mixes categories. A receipt that also advertises a plan is
  `updates`. WhatsApp treats mixed content as marketing
  ([template categorization](https://developers.facebook.com/documentation/business-messaging/whatsapp/templates/template-categorization)),
  and TRAI treats it as promotional for SMS
  ([TCCCPR second amendment](https://trai.gov.in/sites/default/files/2025-02/Regulation_12022025.pdf)),
  so we keep the same line on every channel.
- `security` cannot be turned off while the account exists. `account`
  covers requested receipts, which is the Act's own illustration for
  section 7(a). `subscription_ending` states the end date and must not ask
  the user to renew, or it becomes `updates`.
- Spaced repetition reminders stay local on Android, as NOT-2 prefers.
  Each channel the user picks for a category gets the message.

## Consent

### What the law asks

Section 6(1) of the [DPDP Act](https://www.meity.gov.in/static/uploads/2024/06/2bf1f0e9f04e6fb4f8fef35e82c42aa5.pdf)
requires consent to be free, specific, informed, unconditional and
unambiguous, given by a clear affirmative action and limited to the data
needed. Section 6(4) requires withdrawal to be as easy as giving consent.
Section 6(10) makes us prove, in a dispute, that notice was given and
consent obtained. Sections 5(3) and 6(3) require the option to read the
notice in English or any language in the Eighth Schedule.

Rule 3 of the DPDP Rules ([G.S.R. 846(E)](https://naavi.org/uploads_wp/2025/dpdpa_rules_english_2.pdf))
requires the notice to stand on its own, list the personal data item by
item, state each purpose and the service it enables, and say how to
withdraw, exercise rights and complain to the Board. Rule 1(4) brings rule
3 into force eighteen months after publication. Publication was on 13
November 2025, which by our count gives 13 May 2027
([PIB explainer](https://static.pib.gov.in/WriteReadData/specificdocs/documents/2025/nov/doc20251117695301.pdf)).
We build to it now.

WhatsApp allows messages only to people who gave us their number or username and opted
in to messages from our named business, requires every opt-out to be
honoured, and recommends opt-in per message category
([Business Messaging Policy](https://whatsappbusiness.com/policy/),
[Get opt-in](https://developers.facebook.com/docs/whatsapp/overview/getting-opt-in)).

### Notice

One standalone notice per channel, shown where the user turns the channel
on, with a version string (`push-2027-01`) sent with every consent change.
The backend lists valid versions in code and rejects others with 400.

| Notice | Personal data, itemised | Purposes |
| --- | --- | --- |
| Email | Email address (already held), time zone, quiet hours, delivery records | The categories the user ticks |
| Push | Firebase Installation ID, platform, app version, notification permission state, time zone, quiet hours, delivery records | The categories the user ticks |
| WhatsApp | Mobile number, WhatsApp business-scoped user ID, time zone, quiet hours, delivery records, the link message the user sends | The categories the user ticks, sent through Meta as a processor |

Each notice names the business and links to withdrawal (preferences),
rights (export and deletion), the Board's complaint route and the rule 9
contact. The owner writes the copy.

### Giving consent

- Every toggle starts off, and no feature is gated on a notification
  consent, because consent must be unconditional.
- The app asks in context: "Tell me when it's ready" after a first
  grading submission, the reminder when the user sets a study time.
- On Android 13 and later the app asks for the `POST_NOTIFICATIONS`
  runtime permission
  ([permission guide](https://developer.android.com/develop/ui/compose/notifications/notification-permission))
  only after the user turns on a push category. A denied permission is
  reported to the backend, which then skips push for that device without
  touching the consent.
- A channel must be usable before consent for it can be granted: a verified
  email (NOT-1), a registered push device, or a linked WhatsApp number.
  Otherwise the API returns 409 `CONFLICT` with `details.reason`.

### Withdrawing consent

Each path writes a `consent_events` row with its own `source`:

| Path | Source | Effect |
| --- | --- | --- |
| Toggle in web or Android settings | `web`, `android` | That category and channel |
| One-click unsubscribe in an email ([RFC 8058](https://www.rfc-editor.org/rfc/rfc8058)) | `email_one_click` | The category of that email, email channel |
| Spam complaint reported by the email provider | `email_complaint` | Every consent-based category on email |
| `STOP` sent on WhatsApp | `whatsapp_stop` | Every category on WhatsApp |
| WhatsApp "stop offers" control (`user_preferences` webhook) | `whatsapp_marketing_stop` | `updates` on WhatsApp |
| Unlinking WhatsApp or the last push device | `unlink` | Every category on that channel |
| Account deletion request | Not written | Sessions end and the purge removes the ledger |

Withdrawal applies before the next send (`no_consent`). Yahoo allows two
days ([sender requirements](https://senders.yahooinc.com/best-practices/)).

## Quiet hours and caps

### Settings

`notification_settings` holds, per account: `time_zone` (an IANA name,
validated against `Intl.supportedValuesOf("timeZone")`, default
`Asia/Kolkata`), `quiet_start` and `quiet_end` (local times, default 22:00
and 07:00) and `daily_reminder_at` (local time or null). Equal start and
end means no quiet hours. JEE students often study late, so the user can
move the window, but the defaults favour sleep.

### Scheduling

A pure function decides when a delivery may go out:

```
schedule(now, settings, category, kind, caused_by_user_at, expires_at)
  -> { send_at } | { suppress: reason }
```

1. `security`: `send_at = now`.
2. If `now` is inside the quiet window and the category applies quiet
   hours, `send_at` is the next local `quiet_end`. Exception: when
   `caused_by_user_at` falls inside the same quiet period (for example, a
   grading job submitted at 23:10 finishes at 23:25), `send_at = now`. The
   user has shown they are awake.
3. For `updates`, `send_at` is moved forward again to the next 10:00 if it
   falls outside 10:00 to 21:00 local.
4. If `send_at` is after `expires_at`, suppress with reason `expired`.
5. Caps are counted at send time over `sent` deliveries in the account's
   local day or the trailing seven days. A capped delivery is suppressed
   with reason `capped`. It is not deferred, because a late reminder is
   worse than none.

Local times are converted with PostgreSQL `AT TIME ZONE`. Windows that
cross midnight are the normal case. A local time that does not exist (a DST
gap outside India) maps to the next valid instant. The worker runs
`schedule` again at send time, so changed settings apply to queued
messages.

Expiry by kind: job results 7 days, `daily_study` 6 hours after its local
time, `announcement` set per message by the admin (at most 14 days),
`security` 1 hour, `account` 30 days.

## Data model

One migration adds these tables. All reference `accounts(id) ON DELETE
CASCADE` unless noted. Category, channel, kind, status, reason and source
are closed `CHECK` lists, like `analytics_events.name`.

| Table | Purpose and key constraints |
| --- | --- |
| `notification_settings` | One row per account, created on first read with defaults. Columns as in [Settings](#settings). |
| `consent_events` | Append-only ledger: `account_id`, `category`, `channel`, `granted`, `source`, `notice_version` (null for provider-originated withdrawals), `request_id`, `created_at`. A trigger rejects `UPDATE`. |
| `consents` | Current state, primary key `(account_id, category, channel)`, `granted`, `event_id`, `updated_at`. Written in the same transaction as the event. |
| `push_devices` | Primary key `fid`. `account_id`, `session_id REFERENCES sessions(id) ON DELETE CASCADE`, `platform` (`android`, `web`), `permission_granted`, `app_version`, `last_registered_at`, `created_at`. |
| `whatsapp_contacts` | Primary key `account_id`. `phone_e164` (unique, nullable when the user hides it behind a username), `bsuid` (unique, nullable), `verified_at`, `last_inbound_at`. |
| `whatsapp_link_codes` | Primary key `account_id`. `code_hash`, `expires_at`. Single use, deleted on success. |
| `email_suppressions` | `account_id`, `email`, `reason` (`hard_bounce`, `complaint`), `created_at`. Primary key `(account_id, email)`, so a changed address is not suppressed. |
| `notifications` | One row per logical message: `id`, `account_id`, `kind`, `category`, `subject_id` (job or announcement ID), `dedupe_key`, `caused_by_user_at`, `expires_at`, `created_at`. Unique `(account_id, dedupe_key)`. |
| `notification_deliveries` | One row per channel: `notification_id` (cascade), `channel`, `status` (`queued`, `sending`, `sent`, `delivered`, `failed`, `suppressed`), `reason`, `available_at`, `lease_id`, `attempts`, `provider_message_id`, `updated_at`. Unique `(channel, provider_message_id)`. Partial index on `(available_at)` where `status = 'queued'`. |
| `provider_events` | Webhook dedupe: primary key `(provider, event_id)`, `received_at`. No account link, no payload. Rows older than 30 days are deleted daily. |

`notification_outbox` (migration 012) stays the record of what happened.
`notifications` records what we decided to tell the user, keyed by
`dedupe_key` (`grading_finished:<job_id>`, `daily_study:<local date>`).
Neither uses `jobs`, which are user-visible, count against job limits and
need an Idempotency-Key. NOT-1's intent, that a provider outage never
fails the request, holds because both queues are written in or after the
originating transaction and drained by leased workers.

`push_devices.session_id` makes logout, refresh-race revocation and the
sign-out on a deletion request remove the device at once. The sender also
requires `sessions.expires_at > now()`.

## Delivery pipeline

1. **Route.** The lease-guarded `finish` in `src/queue.ts` and the
   account routes already write `notification_outbox` rows, so replays and
   stale completions emit nothing. A router leases outbox rows like
   `src/workers/notify.ts` and, in one transaction, inserts into
   `notifications` with `ON CONFLICT (account_id, dedupe_key) DO NOTHING`,
   adds one delivery per channel that the category allows and the user
   consented to, and deletes the outbox row. `job.succeeded` and
   `job.failed` map to the job kind's `*_finished` kind with the outcome.
   `caused_by_user_at` is the job's `created_at`. `account.registered`
   maps to `email_verification` once NOT-1 ships. The deletion events map
   to nothing. `daily_study` rows come from a scheduler that runs every
   five minutes for accounts whose local reminder time is due.
2. **Claim.** The sender claims due deliveries with `FOR UPDATE SKIP
   LOCKED`, sets `sending` and a lease. Expired leases return to `queued`.
3. **Check.** In order: account not pending deletion (`suppressed:
   pending_deletion`), consent where the category needs it
   (`no_consent`), channel usable
   (`no_address`, `unverified`, `suppressed_address`, `no_device`,
   `permission_denied`), then `schedule` (`expired`, `capped`, or a new
   `available_at` and back to `queued`).
4. **Render.** Templates are TypeScript functions per kind and channel,
   rendered at send time from IDs and counts only.
5. **Send.** Call the provider adapter. On success store
   `provider_message_id` and set `sent`. Transient errors (timeouts, 429,
   5xx) back off exponentially from 30 seconds, up to 5 attempts, then
   `failed`. Permanent errors (invalid address, unregistered device)
   update the channel state and set `failed`.
6. **Status.** Provider webhooks move `sent` to `delivered` or `failed`
   by `provider_message_id`. Read receipts are not stored.

No provider here offers an idempotency key on send, so delivery is at
least once: a crash between provider acceptance and storing `sent` can send
twice. The push collapse key and the attempt cap bound the effect.

Metrics on `/metrics`: sent, suppressed and failed counters by channel
with category or reason, and the age of the oldest queued delivery.

## Email

Provider: Amazon SES in Asia Pacific (Mumbai)
([SES endpoints](https://docs.aws.amazon.com/general/latest/gr/ses.html)),
behind a replaceable adapter in `src/clients/email.ts`.

Requirements from Gmail and Yahoo
([Gmail sender guidelines](https://support.google.com/mail/answer/81126),
[Yahoo sender requirements](https://senders.yahooinc.com/best-practices/)):

- SPF and DKIM for the sending domain, DMARC with at least `p=none` and a
  `rua` address, From aligned with SPF or DKIM, a 2048-bit DKIM key, TLS,
  valid forward and reverse DNS, and a spam rate below 0.3%. We alert at
  0.1%. These DNS checks join the runbook's release checks, as
  IMPROVEMENTS.md already asks.
- Two sending subdomains: one for `security`, `account`, `job_results` and
  `reminders`, one for `updates`. Yahoo recommends separating mail types by
  IP or DKIM domain, so a marketing complaint spike does not delay password
  resets.
- Only a verified address (NOT-1) receives mail, except the verification
  message itself.
- Every consent-based email carries `List-Unsubscribe` with one HTTPS URI
  and `List-Unsubscribe-Post: List-Unsubscribe=One-Click`, both covered by
  the DKIM signature, and a visible unsubscribe link in the body.
  `security` and `account` mail carries neither, because it is not
  subscribed mail.

One-click unsubscribe (RFC 8058):

- URI: `https://<api host>/v1/notifications/unsubscribe/<token>`. The token
  is `v1.<account_id>.<category>.<mac>`, where `mac` is a truncated
  HMAC-SHA256 under `NOTIFY_UNSUBSCRIBE_KEY`. It contains no email address.
  A previous key is accepted during rotation.
- The POST needs no cookie or authorization, returns 200 with no redirect,
  and is idempotent. An unknown account returns 200 as well, so the route
  does not reveal whether an account exists.
- The visible body link goes to the web preferences page with the same
  token, which calls the same route.

Bounces and complaints: SES event publishing to an SNS topic, delivered to
`POST /v1/webhooks/email/ses`
([SES sending activity](https://docs.aws.amazon.com/ses/latest/dg/monitor-sending-activity.html)).
The route accepts only `SignatureVersion` 2 (SHA256), fetches the signing
certificate only from an `sns.<region>.amazonaws.com` HTTPS URL, checks the
topic ARN against configuration
([verify SNS signatures](https://docs.aws.amazon.com/sns/latest/dg/sns-verify-signature-of-message.html)),
and deduplicates on the SNS `MessageId` in `provider_events`. A permanent
bounce inserts `email_suppressions(hard_bounce)`. A complaint inserts
`email_suppressions(complaint)` for non-security mail and withdraws every
consent-based email category. A suppressed address still receives
`security` mail, because a complaint about a newsletter must not lock a
user out of password reset. A hard bounce stops all mail to that address.

## Push

Provider: Firebase Cloud Messaging HTTP v1 through the Node Admin SDK
14.1.0 or later, targeting Firebase Installation IDs (`fid`), for Android
and for the web app through the Firebase JS SDK 12.14.0 or later. FCM
deprecates registration tokens on all platforms
([tokens to FIDs](https://firebase.google.com/docs/cloud-messaging/migrate/tokens-to-fids)).
Credentials come from `FCM_SERVICE_ACCOUNT_JSON` in the environment.

Registration, following
[Best practices for FCM registration management](https://firebase.google.com/docs/cloud-messaging/manage-tokens):

- The app's registration callback calls
  `PUT /v1/notifications/push-devices/{fid}` on every invocation, including
  repeats of the same FID. The route upserts the row, moves it to the
  current account and session if another account held it (a shared
  device), and sets `last_registered_at = now()`.
- A send that returns `UNREGISTERED` or `INVALID_ARGUMENT` for a valid
  payload deletes the row.
- A daily job deletes rows with `last_registered_at` older than 270 days,
  the age at which FCM expires Android registrations.

Message shape:

- Fixed, content-free title and body per kind ("Your evaluation is
  ready") and `data: {kind, subject_id}`, resolved by the app after
  sign-in.
- `android.notification.channel_id` set to the category. The Android app
  creates one notification channel per consent-based category, so users can
  also silence a category in system settings
  ([notification channels](https://developer.android.com/develop/ui/views/notifications/channels)).
- `android.ttl` and the web push `TTL` header set to the time left before
  `expires_at`. FCM otherwise keeps undelivered messages for four weeks
  ([message lifespan](https://firebase.google.com/docs/cloud-messaging/customize-messages/setting-message-lifespan)).
- `android.collapse_key` set to the notification ID, so a duplicate send
  replaces the waiting message instead of adding one.
- Normal priority. Nothing here needs to wake a dozing device. Devices
  that report `permission_granted: false` are skipped.

## WhatsApp

Provider: WhatsApp Business Platform Cloud API, direct integration, with
`WHATSAPP_ACCESS_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_APP_SECRET`
and `WHATSAPP_VERIFY_TOKEN` in the environment. WhatsApp ships last and
only after NOT-1 and NOT-2 show demand, as IMPROVEMENTS.md recommends,
because every business-initiated message is charged.

### Linking a number

The user proves possession by messaging us first, so we never store an
unverified number or pay for an authentication template:

1. `POST /v1/notifications/whatsapp/link` stores a hashed, single-use
   8-character code valid for 15 minutes and returns a `wa.me` link with a
   prefilled message `LINK <code>`. Prefilled messages are limited to 140
   characters ([QR codes and short links](https://developers.facebook.com/documentation/business-messaging/whatsapp/qr-codes)).
2. The user sends the message. The inbound webhook carries the sender's
   business-scoped user ID and, unless the user has adopted a username,
   the number. On a matching code we upsert
   `whatsapp_contacts` with `verified_at` and `last_inbound_at`, and reply
   inside the 24-hour customer service window with a fixed confirmation.
3. The app then shows the WhatsApp notice and category toggles. Linking
   alone grants no category.

A number already linked to another account is moved to the new account
only after that new link succeeds, and the old account's WhatsApp consents
are withdrawn with source `unlink`. Store the BSUID next to the number.
Meta began sending BSUIDs in April 2026 and requires businesses to support
them, because users who adopt usernames may not expose a number
([business-scoped user IDs](https://developers.facebook.com/documentation/business-messaging/whatsapp/business-scoped-user-ids)).
Inbound messages are matched by BSUID first, then by number.

### Templates and categories

Outside the 24-hour window, which opens with each user message, only
approved templates may be sent
([pricing](https://developers.facebook.com/documentation/business-messaging/whatsapp/pricing)).
Meta assigns each template a category (marketing, utility or
authentication) and may recategorise it in production.

| Our category | Template category requested | Expected category |
| --- | --- | --- |
| `job_results` | Utility ("Your evaluation {{1}} is ready") | Utility: specific to the user's request, no promotion |
| `reminders` | Utility | Possibly marketing. Meta lists prompts to users who used an app as retargeting. Budget at marketing rates. |
| `updates` | Marketing | Marketing |

Template names and languages are constants in code. A template whose
approved category differs from the expected one blocks that kind on
WhatsApp until the mapping is updated, so costs never change silently.

### Opt-out and limits

- An inbound `STOP` (case-insensitive, also `UNSUBSCRIBE`) withdraws every
  WhatsApp consent and gets one fixed confirmation reply inside the window.
  Other inbound text is not stored. It gets a fixed reply with the support
  email, since the policy requires a human escalation path.
- The `user_preferences` webhook reports when a user stops or resumes
  marketing from us in WhatsApp. Stop withdraws `updates` on WhatsApp.
  Resume grants nothing, because consent comes from our own screen. A
  failed status with code 131050 (the user stopped marketing) has the same
  effect
  ([marketing templates](https://developers.facebook.com/documentation/business-messaging/whatsapp/templates/marketing-templates)).
- Code 131049 means WhatsApp's per-user marketing limit applied. The
  delivery is `failed` with reason `provider_limit` and is not retried,
  because Meta asks for at least 24 hours before a retry
  ([per-user limits](https://developers.facebook.com/documentation/business-messaging/whatsapp/templates/marketing-templates/per-user-limits)).
- `WHATSAPP_DAILY_MAX` caps business-initiated sends per UTC day across all
  accounts. Deliveries over the cap are `suppressed: budget`, and a metric
  and alert follow.

### Webhook

`GET /v1/webhooks/whatsapp` answers Meta's verification request: when
`hub.verify_token` matches it returns `hub.challenge` with 200, and
otherwise 403. `POST /v1/webhooks/whatsapp` reads the raw body (limit
3 MiB, Meta's maximum payload), verifies `X-Hub-Signature-256` as
HMAC-SHA256 of the raw body under the app secret with a timing-safe compare,
and returns 401 `UNAUTHORIZED` on mismatch
([create a webhook endpoint](https://developers.facebook.com/documentation/business-messaging/whatsapp/webhooks/create-webhook-endpoint)).
Meta retries for up to 7 days, may send duplicates and does not guarantee
order ([webhooks overview](https://developers.facebook.com/documentation/business-messaging/whatsapp/webhooks/overview)).
Inbound messages are deduplicated by message ID in `provider_events`, and
status updates only move forward, so a late `sent` cannot undo
`delivered`. The route makes no provider calls inline.

## API

All routes are under `/v1`, use the existing error envelope and are added
to the generated OpenAPI contract. Paths and shapes are the proposal that
the contract task will pin down. None creates a job, so none takes an
Idempotency-Key. PUT and DELETE are idempotent by definition.

| Operation | Auth | Notes |
| --- | --- | --- |
| `GET /v1/notifications/preferences` | User | Settings, current consents per category and channel, and channel state: email verified or suppressed, WhatsApp number masked to the last 4 digits, push device count. |
| `PUT /v1/notifications/preferences` | User | Body `{time_zone?, quiet_hours?: {start, end}, daily_reminder_at?, consents?: [{category, channel, granted}], notice_version?}`. `notice_version` is required when any consent is granted. Each changed consent writes one ledger row. Unchanged values write nothing. |
| `PUT /v1/notifications/push-devices/{fid}` | User | Body `{platform, permission_granted, app_version}`. Upsert as in [Push](#push). |
| `DELETE /v1/notifications/push-devices/{fid}` | User | Deletes the caller's row and writes `unlink` withdrawals if it was the last device. Another account's FID returns 404. |
| `POST /v1/notifications/whatsapp/link` | User | Returns `{url, expires_at}`. A new call replaces the previous code. |
| `DELETE /v1/notifications/whatsapp` | User | Unlinks and withdraws every WhatsApp consent. |
| `POST /v1/notifications/unsubscribe/{token}` | Token | RFC 8058 one-click. Always 200. |
| `GET`, `POST /v1/webhooks/whatsapp` | Signature | See [Webhook](#webhook). |
| `POST /v1/webhooks/email/ses` | SNS signature | See [Email](#email). |
| `POST /v1/admin/notifications/announcements` | Admin (ADM-1) | Body `{title, body_by_channel, expires_at}`. Writes an audit row. Enqueues one notification per consenting account in batches. |

Error codes stay inside the closed enum. Validation errors, an unknown
time zone or notice version, and malformed times return 400 `BAD_REQUEST`
with `details.field`. Granting consent on an unusable channel returns 409
`CONFLICT` with `details.reason` (`email_unverified`, `no_device`,
`whatsapp_not_linked`). A link request while a code was issued in the last
60 seconds returns 429 with `CONFLICT`, the same status and code that the
job limits use today. No new error code is needed.

## Security

- Secrets only from the environment: `NOTIFY_UNSUBSCRIBE_KEY` (and
  `_PREVIOUS`), AWS credentials or an instance role, `SES_SNS_TOPIC_ARN`,
  `FCM_SERVICE_ACCOUNT_JSON` and the `WHATSAPP_*` values, listed empty in
  `.env.example`. Tests generate keys per run and use fake SES, SNS, FCM
  and Graph servers in the test process.
- Logs carry notification and delivery IDs, kind, channel, status and
  reason. They never carry email addresses, phone numbers, BSUIDs, FIDs,
  tokens, message bodies or webhook payloads.
- Webhook routes have their own body and rate limits, skip body logging
  and verify signatures before parsing JSON. The unsubscribe route
  rate-limits by IP.
- Link codes (stored hashed) and unsubscribe MACs are compared in constant
  time.
- Message bodies contain no user content, so a lock screen, a shared phone
  or a provider breach exposes only that a kind of event happened.
- Meta is a processor for WhatsApp messages and Google for push. The
  privacy notice must name them. Neither receives anything beyond the
  rendered template parameters and the target ID.

## Retention, export and deletion

- **Export.** The account export adds notification settings, current
  consents, the full consent ledger, push devices (platform, app version,
  registration dates), the linked WhatsApp number and verification date,
  email suppressions, and notifications with their deliveries (kind,
  channel, status, reason, timestamps).
- **Retention.** `notifications` and their deliveries expire with
  `RETENTION_DAYS`, like `analytics_events`, and the purge audit counts
  them. The consent ledger and current consents live as long as the
  account, because they are the proof section 6(10) asks for.
  `provider_events` keeps 30 days of IDs for webhook dedupe.
- **Deletion.** A deletion request ends all sessions, which removes push
  devices by cascade. Every worker check rejects accounts pending deletion.
  The 30-day purge removes every table above by cascade.

Rule 8(3) of the DPDP Rules, in force from 13 May 2027, requires logs of
processing to be kept for at least one year, even after an account is
deleted. That conflicts with the 30-day purge and `RETENTION_DAYS` for
every table, so it is an owner decision for `privacy-decisions.md`. Until
then the current decision (cascade on purge) applies.

## Delivery plan

Each step is one commit on main with its tests, in order.

1. **Preferences and consent ledger.** Migration for settings, ledger,
   consents and the delivery tables. `GET` and `PUT
   /v1/notifications/preferences`. Tests: defaults, time zone and notice
   validation, one ledger row per change and none for a no-op, an `UPDATE`
   rejected by the trigger, 409 on an unusable channel, owner isolation,
   export, cascade on purge, contract and oasdiff.
2. **Scheduler and worker with a fake channel.** `schedule()` unit tests:
   windows crossing midnight, start equal to end, `Asia/Kolkata` and
   `America/New_York` across a DST change, the user-action exception, the
   `updates` daytime window, expiry, daily and weekly caps in local time.
   Integration tests: routing each outbox event once (two routers, a
   killed router), deletion events producing nothing, dedupe, consent withdrawn
   after enqueue, pending deletion, lease recovery after a killed worker,
   bounded retries.
3. **Email** after NOT-1. SES adapter against a fake server, headers and
   DKIM coverage list, one-click unsubscribe (valid, forged, rotated key,
   unknown account, repeated), SNS signature and topic checks, bounce and
   complaint effects, `security` still sent to a complained address.
4. **Push** (NOT-2). Device routes, session cascade, account move on a
   shared device, `UNREGISTERED` cleanup, 270-day cleanup, TTL and collapse
   key, permission denied, no content in the payload.
5. **WhatsApp.** Link flow with expiry, reuse and a number moved between
   accounts, signature and verify-token checks, duplicate and reordered
   webhooks, STOP, `user_preferences`, codes 131050 and 131049, category
   mismatch blocking a kind, daily budget.
6. **Daily study reminder.** Scheduler window selection across time zones,
   one per local day, quiet hours applied.

Run `deploy/platform/run.sh` at every step that changes the image. Live
provider checks run in staging.

## Owner decisions

| Decision | Default in this design |
| --- | --- |
| Email provider | Amazon SES, Mumbai region |
| Sending domains | Two subdomains: transactional and `updates` |
| Default quiet hours | 22:00 to 07:00, `Asia/Kolkata` |
| Marketing (`updates`) at all | Allowed with opt-in, 10:00 to 21:00 local, one per channel per 7 days |
| WhatsApp | After NOT-1 and NOT-2 show demand, with `WHATSAPP_DAILY_MAX` set from the budget |
| WhatsApp for free accounts | Same as pro. Cost is controlled by the daily cap. |
| Notice languages | English and Hindi at launch |
| Notice and consent copy | Owner and counsel write it. Engineering supplies the itemised data lists above. |
| Reset mail to an account pending deletion | Not sent, per `privacy-decisions.md` section 3. NOT-1 asks the same question. |
| Breach notices by email | Allowed as `security`, to be recorded in `privacy-decisions.md` |
| Rule 8(3) one-year log retention | Decide before 13 May 2027. Until then, cascade on purge. |
| Server-side spaced repetition reminders | No. Local Android reminders, as NOT-2 prefers. |
| Consent Manager integration | Not in version one |
| Where channel delivery runs | In website_backend, which holds the addresses, consents and settings. The router replaces the `NOTIFY_URL` receiver as the outbox consumer, since each row is consumed once. |

## Sources

Checked on 29 December 2026. Source text is paraphrased.

- MeitY, [Digital Personal Data Protection Act, 2023](https://www.meity.gov.in/static/uploads/2024/06/2bf1f0e9f04e6fb4f8fef35e82c42aa5.pdf) (sections 5, 6 and 7)
- PIB, [Government notifies DPDP Rules](https://www.pib.gov.in/PressReleasePage.aspx?PRID=2190014)
- PIB, [DPDP Rules, 2025 explainer](https://static.pib.gov.in/WriteReadData/specificdocs/documents/2025/nov/doc20251117695301.pdf) (18-month phased timeline)
- [DPDP Rules, 2025, G.S.R. 846(E)](https://naavi.org/uploads_wp/2025/dpdpa_rules_english_2.pdf) (rules 1, 3, 8 and 9; a copy of the Gazette text hosted by naavi.org, because the MeitY page did not list a direct link)
- TRAI, [TCCCPR (Second Amendment) Regulations, 2025](https://trai.gov.in/sites/default/files/2025-02/Regulation_12022025.pdf)
- WhatsApp, [Business Messaging Policy](https://whatsappbusiness.com/policy/)
- Meta, [Get opt-in for WhatsApp](https://developers.facebook.com/docs/whatsapp/overview/getting-opt-in)
- Meta, [Pricing on the WhatsApp Business Platform](https://developers.facebook.com/documentation/business-messaging/whatsapp/pricing)
- Meta, [Template categorization](https://developers.facebook.com/documentation/business-messaging/whatsapp/templates/template-categorization)
- Meta, [Marketing templates](https://developers.facebook.com/documentation/business-messaging/whatsapp/templates/marketing-templates) (user preferences, code 131050)
- Meta, [Per-user marketing template limits](https://developers.facebook.com/documentation/business-messaging/whatsapp/templates/marketing-templates/per-user-limits) (code 131049)
- Meta, [Business-scoped user IDs](https://developers.facebook.com/documentation/business-messaging/whatsapp/business-scoped-user-ids)
- Meta, [QR codes and short links](https://developers.facebook.com/documentation/business-messaging/whatsapp/qr-codes)
- Meta, [Create a webhook endpoint](https://developers.facebook.com/documentation/business-messaging/whatsapp/webhooks/create-webhook-endpoint)
- Meta, [Webhooks overview](https://developers.facebook.com/documentation/business-messaging/whatsapp/webhooks/overview)
- Google, [Email sender guidelines](https://support.google.com/mail/answer/81126)
- Yahoo, [Sender requirements and recommendations](https://senders.yahooinc.com/best-practices/)
- IETF, [RFC 8058: One-Click Unsubscribe](https://www.rfc-editor.org/rfc/rfc8058)
- AWS, [Amazon SES endpoints](https://docs.aws.amazon.com/general/latest/gr/ses.html)
- AWS, [Monitoring SES sending activity](https://docs.aws.amazon.com/ses/latest/dg/monitor-sending-activity.html)
- AWS, [Verifying Amazon SNS message signatures](https://docs.aws.amazon.com/sns/latest/dg/sns-verify-signature-of-message.html)
- Firebase, [Migrate from registration tokens to FIDs](https://firebase.google.com/docs/cloud-messaging/migrate/tokens-to-fids)
- Firebase, [Best practices for FCM registration management](https://firebase.google.com/docs/cloud-messaging/manage-tokens)
- Firebase, [Setting the lifespan of a message](https://firebase.google.com/docs/cloud-messaging/customize-messages/setting-message-lifespan)
- Android, [Notification runtime permission](https://developer.android.com/develop/ui/compose/notifications/notification-permission)
- Android, [Create and manage notification channels](https://developer.android.com/develop/ui/views/notifications/channels)
