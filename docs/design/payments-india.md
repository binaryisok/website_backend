# Payments design for India

Status: proposed, 29 December 2026. Nothing here is implemented.
Backlog items: PAY-1 and PAY-2 in [IMPROVEMENTS.md](../IMPROVEMENTS.md#payments).

This document specifies how website_backend sells the `pro` plan to students
in India: provider choice, subscriptions, one-time terms, GST tax invoices,
refunds, credit notes, disputes and reconciliation. It is engineering input,
not legal or tax advice. The owner confirms the items under
[Owner decisions](#owner-decisions) with a chartered accountant and counsel
before any of it ships.

## Summary

- Use **Razorpay** for web checkout. Keep a provider adapter so Cashfree can
  be added behind the same tables and routes.
- Sell two products: a **monthly subscription** on a recurring mandate (UPI
  Autopay or card) and a **prepaid term** (for example three months or "until
  the exam") paid once with no mandate.
- `accounts.plan` stays the only plan the API reads. It becomes a cache
  derived from `entitlement_periods` in the same transaction that changes
  them. No client value, checkout callback or provider note sets it.
- Webhooks go into a `payment_events` inbox keyed by the provider event ID.
  A worker processes each event by fetching the current subscription,
  payment or refund from the provider API, so delivery order does not matter.
- We issue our **own GST tax invoices and credit notes** from immutable rows
  with one consecutive number series per financial year. Provider invoices
  are stored only as references. This replaces the PAY-2 scope of "provider
  invoices first", because invoices for online services must carry the
  buyer's state and our numbering must cover subscriptions and one-time
  payments alike.
- Prices are GST-inclusive in paise. Tax is split into CGST and SGST or IGST
  by the buyer's state, which we collect before checkout.
- Refunds are an admin action with an audit row, sent with an idempotency
  key. A processed refund issues a credit note and, if full, ends access.
- The 30-day account purge conflicts with the 72-month GST record retention.
  Implementation of deletion for billing rows is blocked until the owner
  records a decision in [privacy-decisions.md](../privacy-decisions.md).

## Scope

In scope: web checkout for Indian buyers paying in INR, recurring and prepaid
pro access, cancellation, tax invoices, refunds with credit notes, disputes,
nightly settlement reconciliation, account export and deletion of billing
data.

Out of scope for this design:

- Google Play billing. If the Android app sells pro, the Play policy findings
  in [IMPROVEMENTS.md](../IMPROVEMENTS.md#payment-gateways-in-india) apply,
  and Play purchases would write `entitlement_periods` under a
  `google_play` source. The owner decides whether the app sells at all.
- B2B invoices with a buyer GSTIN, which would bring e-invoicing through the
  invoice registration portal. Version one sells to consumers only and does
  not collect a GSTIN.
- Foreign currencies and buyers outside India.
- Coupons, trials, family or school plans and plan upgrades mid-cycle.
- Filing GST returns. We export the figures. The owner's accountant files.

## Provider choice

| | Razorpay | Cashfree | Stripe India |
| --- | --- | --- | --- |
| Recurring methods | UPI Autopay, cards ([subscriptions](https://razorpay.com/docs/payments/subscriptions/states/)) | UPI Autopay, cards, eNACH and physical NACH ([subscriptions](https://www.cashfree.com/docs/payments/subscription/introduction)) | Not evaluated |
| Webhook signature | Hex HMAC-SHA256 of raw body ([docs](https://razorpay.com/docs/webhooks/validate-test/)) | Base64 HMAC-SHA256 of timestamp and raw body ([docs](https://www.cashfree.com/docs/api-reference/webhooks/payloads-and-signatures)) | Not evaluated |
| Idempotent refunds | `X-Refund-Idempotency` header, key of at least 10 letters, digits, `-` or `_` ([docs](https://razorpay.com/docs/api/refunds/normal-refunds-idempotent)) | `x-idempotency-key` header, a UUID ([docs](https://www.cashfree.com/docs/api-reference/payments/latest/refunds/create-refund)) | Not evaluated |
| Settlement report API | `GET /v1/settlements/recon/combined`, up to 1,000 lines a page with `count` and `skip` ([docs](https://razorpay.com/docs/api/settlements/fetch-recon)) | `POST /settlement/recon`, up to 1,000 rows a page by cursor ([docs](https://www.cashfree.com/docs/api-reference/payments/latest/settlement-reconciliation/settlement-reconciliation)) | Not evaluated |
| Onboarding | Self-serve | Self-serve | Invite-only in India ([Stripe](https://support.stripe.com/questions/stripe-accounts-are-invite-only-in-india)) |
| One-time payment fee | 2% on UPI, Indian cards, netbanking and wallets; 2.15% on corporate cards ([pricing](https://razorpay.com/pricing/)) | 1.95% standard platform fee ([charges](https://www.cashfree.com/payment-gateway-charges/)) | 2% on Indian cards ([pricing](https://stripe.com/in/pricing)) |
| Recurring fee on top | Cards 0.9%. UPI Autopay, NACH and e-mandate on request | Per presentation: card ₹7.50, NACH ₹7.50, UPI ₹5 below ₹1,000 and ₹15 from ₹1,000. Mandate creation ₹7.50 | Subscriptions 0.7% |
| Setup, annual and refund fees | None | No setup fee | No setup fee, no refund fee on cards |

Razorpay is the default because every capability this design needs is
documented on one provider: subscription states and webhooks, idempotent
refunds, refund and dispute webhooks, and a settlement report per day.
Cashfree is the fallback if Razorpay's commercial terms or onboarding fail.
Stripe is excluded because new Indian businesses cannot sign up.

### Fees

Every fee above is charged on the gross amount and attracts 18% GST, and
UPI's zero MDR does not remove the providers' platform fee. Cost per ₹499
charge, assuming GST applies to every listed fee:

| Charge | Razorpay | Cashfree | Stripe |
| --- | --- | --- | --- |
| Prepaid term or one-time UPI payment | ₹11.78 (2.36%) | ₹11.48 (2.30%) | Not listed |
| Card renewal | ₹17.08 (3.42%) | ₹20.33 (4.07%) | ₹15.90 (3.19%) |
| UPI Autopay renewal | ₹11.78 plus the quoted fee | ₹17.38 (3.48%), plus ₹8.85 once per mandate | Not listed |

Razorpay offers custom rates above ₹5 lakh a month. Cashfree waives the
platform fee on the first ₹20 lakh for merchants signing up from 21 July 2026
to 31 March 2027, but the offer excludes e-mandate subscriptions and still
charges GST on 1.95%, so it does not decide the choice. Before step 2 of the [delivery plan](#delivery-plan)
the owner gets Razorpay's UPI Autopay rate in writing. Razorpay stays the
default unless that rate makes a ₹499 UPI renewal cost more than ₹17.38.
Cashfree documents idempotent refunds and a settlement report, so neither
blocks a switch. Claiming GST on fees as input tax credit is for the accountant.

The adapter boundary lives in `src/billing/providers/`. Each provider
implements: verify a webhook, parse an event to `{event_id, type,
object_kind, object_id}`, fetch a subscription, payment or refund by ID,
create a subscription or order, cancel a subscription, create a refund with
an idempotency key, and list settlement lines for a day. Domain code never
reads provider payloads directly.

## Products and prices

A `prices` row is immutable. Changing a price adds a row and deactivates the
old one, so existing invoices and subscriptions keep their terms.

| Column | Meaning |
| --- | --- |
| `id` | Stable text ID, for example `pro_monthly_2027_01` |
| `plan` | `pro` (the only paid plan in `accounts.plan`) |
| `kind` | `recurring` or `prepaid` |
| `interval_months` | Billing cycle for `recurring`, term length for `prepaid` |
| `amount_paise` | GST-inclusive price as `bigint` paise, never a float |
| `gst_rate_bp` | Tax rate in basis points, 1800 for 18% |
| `sac` | Service accounting code printed on the invoice |
| `provider_plan_id` | Razorpay plan ID for `recurring` prices |
| `active` | Whether checkout offers it |

Rules:

- Show one GST-inclusive total with the tax shown as a breakup. The
  [Consumer Protection (E-Commerce) Rules, 2020](https://static.investindia.gov.in/s3fs-public/2020-07/220661_7.pdf)
  require a total price in a single figure with the applicable tax broken
  out (rule 7 for entities selling their own services). Consent to buy must
  be an explicit action, not a pre-ticked box (rule 4(9)).
- Keep every recurring charge at or below ₹15,000. Above that, the
  [RBI e-mandate framework](https://www.rbi.org.in/Scripts/BS_ViewMasDirections.aspx?id=13374)
  needs an additional factor of authentication on each charge, and
  Razorpay documents ₹15,000 as the default UPI Autopay
  [mandate limit](https://razorpay.com/docs/payments/subscriptions/supported-banks-apps)
  for our category. A check constraint rejects recurring prices above
  1,500,000 paise.
- Prepaid terms use a one-time Razorpay order. They need no mandate and suit
  students without UPI Autopay. Every price, recurring or prepaid, stays
  below ₹50,000, so consumer invoices never need the buyer's name and
  address (see [rule 46](#invoice-contents-and-numbering)). A second check
  constraint rejects any price of 5,000,000 paise or more.

## Data model

All money is `bigint` paise. All timestamps are `timestamptz`. Financial
years and invoice dates are computed in `Asia/Kolkata`. One migration adds
these tables. Owned rows reference `accounts(id)`. The delete behaviour is
listed in [Retention, export and deletion](#retention-export-and-deletion).

| Table | Purpose and key constraints |
| --- | --- |
| `billing_profiles` | One row per account: `state_code` (two-digit GST state code, required before checkout) and optional `name` printed on invoices. |
| `prices` | As above. |
| `checkouts` | One row per `POST /v1/billing/checkout`: account, Idempotency-Key, request hash, price, provider object ID (subscription or order), state snapshot, `expires_at`. Unique on `(account_id, idempotency_key)`. |
| `subscriptions` | Account, provider, `provider_subscription_id` (unique), price, our `status`, `current_period_end`, `cancel_at_period_end`, `provider_synced_at`. A partial unique index allows one non-terminal subscription per account. |
| `payments` | Provider payment ID (unique), account, subscription or checkout, amount, method, `captured_at`, `amount_refunded`. |
| `entitlement_periods` | Account, `source` (`subscription`, `prepaid`, `admin`, later `google_play`), `source_ref` (provider payment ID or admin audit ID), `starts_at`, `ends_at`, `ended_early_at`. Unique on `(source, source_ref)`, so a replayed event cannot add a second period. |
| `payment_events` | Inbox. Primary key `(provider, event_id)`. Event type, `received_at`, `attempts`, `lease_until`, `processed_at`, `last_error`, and the raw payload until processing succeeds. |
| `invoices` | Tax invoice, see [GST](#gst-invoices-and-credit-notes). Unique on `payment_id` and on `(series, number)`. No update path. |
| `credit_notes` | Credit note for a refund, referencing an invoice. Unique on `refund_id` and on `(series, number)`. No update path. |
| `document_counters` | `(series, financial_year)` primary key and `next_number`. |
| `refunds` | Our refund ID (also the provider idempotency key), payment, amount, reason, `requested_by`, provider refund ID, `status`. |
| `disputes` | Provider dispute ID (unique), payment, amount, phase, status, `respond_by`. |
| `reconciliation_runs` | Settlement date, counts and amounts on each side, mismatches as JSON of IDs and amounts with no personal data. |

### Deriving the plan

`accounts.plan` is `pro` when a period covers now:

```sql
EXISTS (SELECT 1 FROM entitlement_periods
        WHERE account_id = $1
          AND starts_at <= now()
          AND coalesce(ended_early_at, ends_at) + grace > now())
```

`grace` is `BILLING_GRACE` for `subscription` periods and zero otherwise.
Every transaction that inserts or ends a period runs this check under the
account row lock (the lock admission already takes) and writes
`accounts.plan` if it changed. Authenticated requests keep reading
`accounts.plan` from PostgreSQL as they do today. A worker that runs every
15 minutes recomputes accounts whose latest period ended since its last run,
so access lapses without a webhook. Admin grants from ADM-1 are periods with
`source = 'admin'`, which replaces hand-edited SQL.

Periods come from money, not from subscription status. Each captured
subscription payment adds a period from its Razorpay invoice's
`billing_start` to `billing_end`. The adapter reads them from
[the subscription's invoices](https://razorpay.com/docs/api/payments/subscriptions/fetch-subscription-invoices.md)
by `payment_id`, not from the subscription's `current_start` and
`current_end`, which may already point at a later cycle when an event is
processed late. A `pending` or `halted` subscription adds nothing, so access
ends at the last paid `billing_end` plus grace. This matches two facts the
earlier audit found: the customer can skip a renewal under the RBI framework,
and Razorpay does not re-attempt older charges when a halted subscription
returns to `active` ([states](https://razorpay.com/docs/payments/subscriptions/states/)).
A captured prepaid order adds one period from the later of capture time and
the end of the account's latest period, for `interval_months`, so buying a
term while subscribed extends access instead of overlapping it.

## Subscription lifecycle

Our `subscriptions.status` mirrors the provider status fetched from the API.
It drives the UI and cancellation. It never grants access by itself.

| Razorpay status | Our status | Effect |
| --- | --- | --- |
| `created` | `incomplete` | Checkout open. No access. |
| `authenticated` | `incomplete` | Mandate registered, first charge not yet made. No access. |
| `active` | `active` | Access from paid periods. |
| `pending` | `past_due` | Charge failed, provider retrying. Access until the last paid `billing_end` plus grace. Show "update payment method". |
| `halted` | `past_due` | Retries exhausted. Same access rule. The customer can authenticate a new method to resume. |
| `paused` | `paused` | Not offered in version one. Handled for safety, no new periods. |
| `cancelled` | `cancelled` | Terminal. Paid periods still run to their end. |
| `completed`, `expired` | `ended` | Terminal. |

Cancellation from the user calls Razorpay cancel with
`cancel_at_cycle_end = true` and sets `cancel_at_period_end`. Razorpay
rejects that before the first charge and in the final cycle, so there we
cancel immediately, which ends no paid period. Access runs to the end of the
paid period with no cancellation charge (rule 4(8) of the e-commerce rules).
A cancelled subscription cannot restart, so resubscribing is a new checkout.

The customer can also revoke the mandate at their bank or UPI app. That
arrives as `subscription.cancelled` and follows the same path.

## Webhook processing

`POST /v1/billing/webhooks/razorpay` is the only unauthenticated billing
route.

1. Read the raw body with a 64 KiB limit before JSON parsing. Verify
   `X-Razorpay-Signature` with a timing-safe compare against
   `RAZORPAY_WEBHOOK_SECRET`, then `RAZORPAY_WEBHOOK_SECRET_PREVIOUS` if set.
   Razorpay signs retries after a rotation with the old secret
   ([validate and test](https://razorpay.com/docs/webhooks/validate-test/)).
   A bad signature returns 401 `UNAUTHORIZED` and stores nothing.
2. Insert into `payment_events` with `ON CONFLICT DO NOTHING` on
   `(provider, x-razorpay-event-id)`. Return 200 for new and duplicate
   events alike. Razorpay sends duplicates with the same event ID and does
   not guarantee order.
3. A worker claims unprocessed rows with `FOR UPDATE SKIP LOCKED` and a
   lease, the same pattern as `job_queue`. For each event it fetches the
   referenced object from the Razorpay API and applies the result in one
   transaction: upsert the subscription status, insert the payment, insert
   the entitlement period, issue the invoice, update refunds or disputes,
   recompute the plan, and set `processed_at`.
4. Failures increment `attempts` with backoff. After 10 attempts the row
   stays unprocessed, a metric counts it and the runbook covers manual
   replay. A worker crash after the provider fetch is safe because every
   write is keyed by a provider ID.

Fetching the current object makes processing independent of event order. A
late `subscription.pending` after a newer `subscription.charged` reads the
subscription as `active` and changes nothing. Period inserts keyed by payment
ID make duplicates harmless.

The account comes from our own `checkouts` row matched on the provider
subscription or order ID. We set `notes.account_id` when creating the
provider object for support lookups, but we never route by notes or email.
An event for an unknown subscription is marked processed with a warning
metric.

Events to subscribe: `subscription.*`, `payment.captured`, `payment.failed`,
`refund.processed`, `refund.failed`, `payment.dispute.*`. The provider lists
them on its [subscription](https://razorpay.com/docs/webhooks/subscriptions/),
[refund](https://razorpay.com/docs/payments/refunds/subscribe-to-webhooks.md)
and [dispute](https://razorpay.com/docs/payments/disputes/subscribe-to-webhooks)
pages.

A daily sync also fetches every non-terminal subscription from the API and
applies it the same way. This catches events Razorpay gave up delivering.

## API

All routes are under `/v1`, use the existing error envelope and are added to
the generated OpenAPI contract. Paths and shapes below are the proposal that
the contract task will pin down.

| Operation | Auth | Notes |
| --- | --- | --- |
| `GET /v1/billing/prices` | None | Active prices with total, taxable value and tax breakup for display. |
| `GET /v1/billing/profile`, `PUT /v1/billing/profile` | User | `state_code` and optional `name`. Changing the state affects future invoices only. |
| `POST /v1/billing/checkout` | User | Requires an Idempotency-Key and a billing profile. Body `{price_id}`. Returns `{checkout_id, provider: "razorpay", key_id, subscription_id or order_id, amount_paise, expires_at}`. A replay returns the same provider object. Different body with the same key returns 409. |
| `POST /v1/billing/checkout/{checkout_id}/confirm` | User | Body is the Checkout handler result. Verifies `razorpay_signature` with the key secret over `payment_id` and our stored subscription or order ID, then runs the same fetch-and-apply step as the webhook worker. Returns the subscription and plan. The client may skip it, because the webhook path grants access too. |
| `GET /v1/billing/subscription` | User | Current status, `current_period_end`, `cancel_at_period_end`, access end. |
| `POST /v1/billing/subscription/cancel` | User | Cancels at cycle end. Repeating it returns the same result. |
| `GET /v1/billing/invoices` | User | Invoices and credit notes, newest first, using the keyset cursor from `src/pagination.ts`. |
| `GET /v1/billing/invoices/{id}` | User | JSON by default and a PDF when the client asks for `application/pdf`. Owner only. Other accounts get 404. |
| `POST /v1/billing/webhooks/razorpay` | Signature | See above. Excluded from the public request log body. |
| `POST /v1/admin/billing/refunds` | Admin (ADM-1) | Requires an Idempotency-Key. Body `{payment_id, amount_paise, reason}`. |
| `GET /v1/admin/billing/reconciliation` | Admin (ADM-1) | Latest runs and mismatches. |

Error codes stay inside the closed enum. Validation and a missing billing
profile return 400 `BAD_REQUEST` with `details.field`. A recurring checkout
while the account has a non-terminal subscription or a running prepaid term
returns 409 `CONFLICT`. A prepaid checkout is always allowed and extends
access. A bad webhook signature returns 401 `UNAUTHORIZED`. One new
code is proposed: `UPSTREAM_UNAVAILABLE` with status 503 for provider
timeouts during checkout, confirm, cancel and refund. Adding it changes the
published enum, so that task runs oasdiff and updates the frontend's
exhaustive handling in the same release.

Checkout creates the provider object inside the idempotent request. If the
provider call times out, the `checkouts` row stays without a provider ID and
the same key retries the create. For prepaid orders, `receipt` is our
checkout ID. Razorpay treats `receipt` as an idempotency key and rejects a
second order with the same value
([create an order](https://razorpay.com/docs/api/orders/create.md)), so the
retry fetches the existing order instead. The
[create subscription](https://razorpay.com/docs/api/payments/subscriptions/create-subscription.md)
page documents no idempotency key, so a timeout followed by a retry can
leave an orphan subscription in `created`. Orphans expire unpaid and never
reach our tables, because routing only uses IDs stored on our `checkouts`
row.

## GST invoices and credit notes

### Tax treatment to confirm

- Online JEE coaching is very likely taxable at 18%. The GST Council's
  [education services flyer](https://gstcouncil.gov.in/sites/default/files/e-version-gst-flyers/GST_Education_Services.pdf)
  exempts core education by educational institutions and taxes other
  education services at the standard 18% rate. A private test-prep product
  is not an educational institution in that sense. SAC 999293 (commercial
  training and coaching) is the likely code. Rate and SAC are columns on
  `prices`, not constants, so the accountant's answer needs no code change.
- The supplier's GSTIN, legal name, address and state code come from
  configuration (`GST_SUPPLIER_GSTIN`, `GST_SUPPLIER_STATE_CODE` and
  related settings). They are public identifiers, not secrets. Checkout is
  disabled while they are unset.

### Place of supply

[Circular 242/36/2024-GST](https://gstcouncil.gov.in/sites/default/files/2025-01/circular-no-242-2024.pdf)
of 31 December 2024 says that a registered supplier of online services to
unregistered recipients must record the recipient's state on every invoice,
whatever the value, and declare that state as the place of supply. The
proviso in [rule 46 of the CGST Rules](https://taxinformation.cbic.gov.in/content/html/tax_repository/gst/rules/cgst_rules/active/chapter6/rule46_v1.00.html)
treats that state name as the recipient's address on record.

So the billing profile asks for the state before checkout and does not
infer it from IP address, card BIN or UPI handle. The invoice copies the
state at payment time. If the place of supply equals the supplier's state,
tax splits into CGST and SGST. Otherwise it is IGST. Union territories
without a legislature use UTGST in place of SGST. The state list carries
that flag.

### Amounts

Prices include tax. For a total `T` paise and rate `r` basis points:

- `taxable = round_half_up(T * 10000 / (10000 + r))`
- `tax = T - taxable`
- intra-state: `cgst = floor(tax / 2)`, `sgst = tax - cgst`
- inter-state: `igst = tax`

The invoice total always equals the amount charged. For ₹499 at 18% this
gives taxable value ₹422.88 and tax ₹76.12, split ₹38.06 and ₹38.06. The
domain module is pure and unit tested against a table of totals.

### Invoice contents and numbering

The invoice row holds what rule 46 lists for a consumer sale: supplier name,
address and GSTIN; a consecutive serial number of at most 16 characters,
unique for the financial year; issue date; recipient state name and code
(plus name and address if the value reaches ₹50,000, which the price
constraint prevents); SAC; description; taxable value; rate and amount of
each tax;
total; and place of supply.

- Series `INV/2627/000001` (15 characters) for financial year 2026-27.
  Credit notes use `CN/2627/000001`. The financial year runs from 1 April
  to 31 March in `Asia/Kolkata`.
- Numbers are allocated from `document_counters` with `SELECT ... FOR
  UPDATE` inside the same transaction that inserts the invoice, so a rolled
  back transaction does not leave a gap and concurrent payments never share
  a number.
- An invoice is issued when a payment is captured, which is the earliest
  point we know the sale. Recurring charges each get an invoice.
- The row is the record. The PDF is rendered on request from the row and is
  not stored, so it adds nothing to object storage retention. Rendering can
  use plain server-side HTML-to-PDF or the existing pdf_katex render path,
  decided in the invoice task.
- E-invoicing applies to B2B invoices, and the
  [dynamic QR code for B2C invoices](https://einvoice6.gst.gov.in/content/hindi/e-invoice-b2c-qr-code-applicability-penalty-contents-generation-exemption-list/)
  applies only above ₹500 crore turnover. Neither applies to version one.
- A monthly export (CSV) lists invoices and credit notes with totals grouped
  by place of supply and rate, for the accountant's GSTR-1.

### Credit notes

[Section 34 of the CGST Act](https://taxinformation.cbic.gov.in/content/html/tax_repository/gst/acts/2017_CGST_act/active/chapter7/section34_v1.00.html)
lets the supplier issue a credit note when the taxable value charged turns
out higher than due. It must be declared no later than 30 November after
the end of the financial year of the supply, or the annual return date if
earlier. A processed refund issues a credit note against the payment's
invoice for the refunded share of taxable value and tax, using the same
split and rounding. After the deadline the refund still goes ahead, but the
credit note row records `tax_adjustable = false` and the export lists it
separately for the accountant.

## Refunds

Policy is the owner's call. The proposed default:

- Full refund on request within 7 days of the first charge of a subscription
  or the purchase of a prepaid term. After that, no refund, and cancellation
  stops the next renewal.
- Refunds go back to the original method. Razorpay only does source refunds,
  and normal refunds fail for payments more than 6 months old
  ([refunds](https://razorpay.com/docs/payments/refunds/)). The admin route
  rejects older payments with 409 before calling the provider.
- The refund policy, cancellation steps and grievance officer contact are
  shown on the pricing page. The e-commerce rules require refund terms and
  the procedure to cancel recurring payments (rule 7(1)), and a grievance
  officer whose contact is displayed and who acknowledges a complaint in
  48 hours and resolves it within a month (rules 4(2), 4(4) and 4(5)).

Flow:

1. An admin calls the refund route with an Idempotency-Key. One transaction
   inserts the `refunds` row as `requested`, checks that the sum of
   non-failed refunds does not exceed the payment, and writes the ADM-1
   audit row.
2. A worker sends the refund to Razorpay with `X-Refund-Idempotency` set to
   our refund ID (a UUID), so a retry cannot refund twice. The key and body
   never change, and a 409 for an attempt still in progress is retried.
3. `refund.processed` sets `processed`, issues the credit note and, for a
   full refund, sets `ended_early_at` on the payment's entitlement period
   and recomputes the plan. A full refund of a subscription charge also
   cancels the subscription immediately. A partial refund keeps access.
4. `refund.failed` or a refusal (open dispute, short balance) sets `failed`
   for admin tooling. The admin decides whether to retry with a new request.

## Disputes

`payment.dispute.created` stores the dispute with `respond_by` and counts it
in a metric for the operator. Access is not changed while a dispute is open.
`payment.dispute.lost` ends the payment's entitlement period and cancels the
subscription. Whether a lost chargeback needs a credit note is a question for
the accountant. Until answered, the export lists lost disputes separately.

## Reconciliation

A nightly job at 06:00 IST pages through the previous day's settlement lines
from `GET /v1/settlements/recon/combined` and compares them with `payments`,
`refunds` and `disputes` by provider ID and amount. It records a
`reconciliation_runs` row with:

- provider lines with no local row (a missed webhook, which the job repairs
  by enqueueing a fetch for that object),
- local captured payments or processed refunds older than 3 days with no
  settlement line,
- amount mismatches.

The job never edits money rows. Mismatches raise a metric and appear in the
admin route. Fees and the GST on fees are summed for the accountant but not
attributed to accounts. Comparing revenue per plan with the llm_orchestration
cost ledger stays in PAY-2 as a later report.

## Security

- Secrets from the environment only: `RAZORPAY_KEY_ID`,
  `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET` and the optional
  `RAZORPAY_WEBHOOK_SECRET_PREVIOUS`. `.env.example` lists names with empty
  values. Test fixtures generate random secrets per run, as
  `test/run.sh` does for PostgreSQL.
- No card, UPI PIN or bank data reaches our servers. Checkout runs in
  Razorpay's page or SDK. We store method type and, for display, card
  network and last four digits only if the payment entity provides them.
- Logs carry provider IDs and amounts, never payloads, emails, phone numbers
  or UPI handles. Raw payloads in `payment_events` are cleared when an event
  is processed. Only the normalized columns remain.
- The webhook route has its own body limit and rate limit and is excluded
  from request body logging. Signature checks use `crypto.timingSafeEqual`.
- Plan and role still come only from our tables. Checkout success on the
  client, provider notes and webhook bodies are inputs to a fetch from the
  provider API, never a grant.
- Staging uses Razorpay test keys and a public HTTPS URL, because Razorpay
  rejects localhost and common tunnels as webhook targets.

## Retention, export and deletion

Account export adds billing profile, subscriptions, payments, entitlement
periods, invoices, credit notes and refunds. Export stays available until the
hard delete, as today.

The conflict:

- [Section 36 of the CGST Act](https://taxinformation.cbic.gov.in/content/html/tax_repository/gst/acts/2017_CGST_act/active/chapter8/section36_v1.00.html)
  requires records to be kept until 72 months after the due date of the
  annual return for the year.
- [privacy-decisions.md](../privacy-decisions.md) says the 30-day purge
  removes the account row and every owned row.
- Section 8(7) of the [Digital Personal Data Protection Act, 2023](https://www.meity.gov.in/static/uploads/2024/06/2bf1f0e9f04e6fb4f8fef35e82c42aa5.pdf)
  allows keeping personal data when another law requires it.

Proposal for the owner: on hard delete, cancel any live subscription at the
provider first, then keep `invoices`, `credit_notes`, `payments`, `refunds`
and `disputes` with `account_id` set to NULL. Delete `billing_profiles`,
`checkouts`, `subscriptions`, `entitlement_periods` and processed
`payment_events`. A consumer invoice below ₹50,000 holds only the state and
optional name. The proposal drops the name at purge as well, because the
invoice number, state and amounts are what the return needs. Tax rows are
deleted by a yearly job once their 72-month window ends. The deletion audit
row counts retained billing rows separately.

Until the owner records this or another decision in
`privacy-decisions.md`, the billing migration uses `ON DELETE RESTRICT` on
tax tables. An account with invoices then fails the purge loudly and the
retention tests catch it, rather than tax records being deleted silently.
The deletion request itself (before the purge) cancels any subscription at
period end, so a pending deletion does not renew.

## Delivery plan

Each step is one commit on main with its tests, in order.

1. **Billing schema and domain.** Migration, tax calculation, financial year
   and counter allocation. Unit tests for the amounts table (inclusive
   rounding, intra and inter-state, union territories), the financial year
   boundary at 31 March 23:59:59 IST, and integration tests for eight
   concurrent invoice allocations producing consecutive numbers with no gap
   after a rolled back transaction.
2. **Webhook inbox and Razorpay adapter.** Verifier, inbox, worker and
   fetch-and-apply against a fake Razorpay HTTP server in the test process.
   Tests: bad and rotated signatures, a body altered by one byte, duplicate
   and reversed event order, a worker killed after the fetch, unknown
   subscriptions, and plan derivation and lapse with a shifted clock.
3. **Checkout, confirm, subscription and cancel routes.** Contract tests
   against the generated OpenAPI, Idempotency-Key replay and conflict,
   provider timeout and retry, signature mismatch on confirm, owner
   isolation, and oasdiff.
4. **Invoices and credit notes.** Issue on capture, owner-only read, PDF
   negotiation, monthly export.
5. **Refunds and disputes** after ADM-1. Idempotent provider call across a
   transport error, over-refund rejection, 6-month rejection, full and
   partial refund effects on access, dispute lost.
6. **Reconciliation.** Fixture settlement days with a missed webhook, a
   missing settlement and an amount mismatch.
7. **Export and deletion** after the owner decision. Extend
   `test/retention.test.ts` and the export schema.

Run `deploy/platform/run.sh` at every step that changes the image. Live
Razorpay checks with test keys run in staging only and are a deployment
check, like live speech verification today.

## Owner decisions

| Decision | Default in this design |
| --- | --- |
| Provider | Razorpay, Cashfree as fallback, subject to the UPI Autopay quote under [Fees](#fees) |
| Prices and terms | Monthly recurring and one prepaid term, each at most ₹15,000 |
| GST registration, SAC and rate | Registered supplier, SAC 999293, 18%, confirmed by the accountant |
| Supplier state and address | Required configuration, no default |
| Grace after a failed renewal (`BILLING_GRACE`) | 3 days, covering the 24-hour pre-debit notice and provider retries |
| Refund policy | Full refund within 7 days of first charge or purchase, none after |
| Credit notes for lost disputes | Ask the accountant, list separately meanwhile |
| Billing rows at account purge | Keep tax rows without account link for 72 months, recorded in `privacy-decisions.md` |
| B2B invoices with GSTIN | Not in version one |
| Selling in the Android app | Not in version one |
| Verified email before checkout | Required once NOT-1 ships, so receipts reach a proven address |

## Sources

Checked on 29 December 2026. Razorpay and Cashfree pages re-checked on 30 December 2026. Source text is paraphrased.

- RBI, [Digital Payments – E-mandate Framework, 2026](https://www.rbi.org.in/Scripts/BS_ViewMasDirections.aspx?id=13374)
- Razorpay, [Subscription states](https://razorpay.com/docs/payments/subscriptions/states/)
- Razorpay, [Subscription webhook events](https://razorpay.com/docs/webhooks/subscriptions/)
- Razorpay, [Subscriptions integration guide](https://razorpay.com/docs/payments/subscriptions/integration-guide.md) (checkout signature over payment ID and subscription ID)
- Razorpay, [Cancel a subscription](https://razorpay.com/docs/api/payments/subscriptions/cancel-subscription.md)
- Razorpay, [Create a subscription](https://razorpay.com/docs/api/payments/subscriptions/create-subscription.md)
- Razorpay, [Fetch subscription invoices](https://razorpay.com/docs/api/payments/subscriptions/fetch-subscription-invoices.md)
- Razorpay, [Create an order](https://razorpay.com/docs/api/orders/create.md)
- Razorpay, [UPI Autopay amount limits](https://razorpay.com/docs/payments/subscriptions/supported-banks-apps)
- Razorpay, [Validate and test webhooks](https://razorpay.com/docs/webhooks/validate-test/)
- Razorpay, [About refunds](https://razorpay.com/docs/payments/refunds/)
- Razorpay, [Refund webhooks](https://razorpay.com/docs/payments/refunds/subscribe-to-webhooks.md)
- Razorpay, [Idempotent normal refunds](https://razorpay.com/docs/api/refunds/normal-refunds-idempotent)
- Razorpay, [Dispute webhooks](https://razorpay.com/docs/payments/disputes/subscribe-to-webhooks)
- Razorpay, [Settlement recon](https://razorpay.com/docs/api/settlements/fetch-recon)
- Razorpay, [Pricing for India](https://razorpay.com/pricing/) (platform, subscription and enterprise rates)
- Cashfree, [Payment gateway charges](https://www.cashfree.com/payment-gateway-charges/) (platform fee, mandate fees and new-merchant offer terms)
- Stripe, [Pricing for India](https://stripe.com/in/pricing)
- Cashfree, [Subscriptions overview](https://www.cashfree.com/docs/payments/subscription/introduction)
- Cashfree, [Webhook payloads and signatures](https://www.cashfree.com/docs/api-reference/webhooks/payloads-and-signatures), [Create refund](https://www.cashfree.com/docs/api-reference/payments/latest/refunds/create-refund) and [Settlement reconciliation](https://www.cashfree.com/docs/api-reference/payments/latest/settlement-reconciliation/settlement-reconciliation)
- Stripe, [Stripe accounts are invite-only in India](https://support.stripe.com/questions/stripe-accounts-are-invite-only-in-india)
- CBIC, [CGST Rules, rule 46](https://taxinformation.cbic.gov.in/content/html/tax_repository/gst/rules/cgst_rules/active/chapter6/rule46_v1.00.html)
- CBIC, [CGST Act, section 34](https://taxinformation.cbic.gov.in/content/html/tax_repository/gst/acts/2017_CGST_act/active/chapter7/section34_v1.00.html)
- CBIC, [CGST Act, section 36](https://taxinformation.cbic.gov.in/content/html/tax_repository/gst/acts/2017_CGST_act/active/chapter8/section36_v1.00.html)
- GST Council, [Circular 242/36/2024-GST](https://gstcouncil.gov.in/sites/default/files/2025-01/circular-no-242-2024.pdf)
- GST Council, [GST on education services](https://gstcouncil.gov.in/sites/default/files/e-version-gst-flyers/GST_Education_Services.pdf)
- GSTN e-invoice portal, [B2C QR code applicability](https://einvoice6.gst.gov.in/content/hindi/e-invoice-b2c-qr-code-applicability-penalty-contents-generation-exemption-list/)
- Department of Consumer Affairs, [Consumer Protection (E-Commerce) Rules, 2020](https://static.investindia.gov.in/s3fs-public/2020-07/220661_7.pdf)
- MeitY, [Digital Personal Data Protection Act, 2023](https://www.meity.gov.in/static/uploads/2024/06/2bf1f0e9f04e6fb4f8fef35e82c42aa5.pdf)
