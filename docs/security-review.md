# Authentication and session security review (OWASP ASVS 5.0.0, Level 2)

Reviewed on 30 December 2026 against main at `b5012c7`. This review covers
the authentication and session model the backend serves: registration,
sign-in, tokens, refresh, logout, password change and reset, email change,
the credential routes for accounts pending deletion, the admin role check
and the tutor sockets. It checks every Level 1 and Level 2 requirement in
ASVS 5.0.0 chapters V6 (Authentication), V7 (Session Management) and V9
(Self-contained Tokens), plus the related requirements in V4.4 (WebSocket),
V11 (password storage and keys) and V16 (logging). Level 3 requirements are
out of scope.

Not covered: the website_frontend cookie that holds the tokens (ASVS V3.3),
TLS termination and the secret store on the host, and the other services.
Rows marked `Not assessed` name the part that owns the control.

[test/security-review.test.ts](../test/security-review.test.ts) checks that
every requirement in scope has one row, that every gap row links to a gap
below, and that the facts this review relies on still hold in the code.
Update the review when that test fails.

## How authentication works today

- **Passwords.** Registration takes an email, a password of 12 to 128
  characters, `age_attested` and `client_surface`. There is no other
  password rule. Passwords are hashed with scrypt (N=32768, r=8, p=3,
  64-byte output, 16-byte random salt) in src/auth.ts. Registration returns
  201 for new and existing addresses.
- **Sign-in.** POST /v1/auth/login checks the password (an unknown email
  still runs scrypt with a random salt) and inserts a `sessions` row. Every
  sign-in creates a new row. The row has a UUID `id`, a UUID `refresh_id`
  and `expires_at` 30 days after sign-in (migrations/001_auth.sql). There is
  no limit on the number of rows per account.
- **Tokens.** Both tokens are HS256 JWTs signed with `JWT_SECRET` (at least
  32 bytes), issuer `website_backend`, subject the account ID and claim
  `sid` the session ID. The access token has audience `access` and expires
  after 15 minutes. The refresh token has audience `refresh`, `jti` equal to
  `refresh_id`, and expires with the session row. Verification allows only
  HS256 and requires `exp`, `sub` and `sid`.
- **Requests.** Every bearer request looks up the session row and the
  account, so logout and revocation take effect on the next request. Role
  and plan come from the `accounts` row, never from a claim (`requireAdmin`
  in src/auth.ts).
- **Refresh.** POST /v1/auth/refresh swaps `refresh_id` with a
  compare-and-swap. Reusing a rotated refresh token deletes the session.
  Refresh never extends `expires_at`.
- **Termination.** POST /v1/auth/logout deletes the current session. A
  password change deletes every other session, a password reset and DELETE
  /v1/account delete all of them, and the 30-day purge cascades.
- **Tutor sockets.** Both sockets take the access token in the first frame.
  /v1/tutor checks it again on every frame. /v1/tutor/ws checks it on each
  20-second heartbeat, closes at token expiry and checks `Origin` against
  `TUTOR_ORIGINS`.
- **Attempt limits.** src/admission.ts `passwordBudget` is a fixed one-minute
  window held in process memory with at most 10,000 keys. App-wide, each
  `req.ip` gets 100 POSTs a minute across login, registration, account
  export and restore, the password reset request and the three email token
  confirm routes. Login, registration, export and restore also share 10 a
  minute per normalized email.
  Reset requests get 10 a minute per email, and password checks on signed-in
  routes get 10 a minute per account.

## Results

`Pass` meets the requirement. `Partial` meets part of it. `Gap` does not
meet it. `N/A` covers a feature the backend does not have. `Not assessed`
covers a control owned outside this repository.

### V6 Authentication

| Requirement | Level | Result | Evidence |
| --- | --- | --- | --- |
| `6.1.1` | 1 | Gap | README.md and docs/hardening.md document the limits, but the controls allow malicious lockout. See [SEC-2](#sec-2-attempt-limits-allow-lockout-and-share-one-budget-for-web-sign-ins). |
| `6.1.2` | 2 | Gap | No list of context-specific words exists. See [SEC-3](#sec-3-no-password-blocklist). |
| `6.1.3` | 2 | Gap | The password pathways are not documented together. See [SEC-10](#sec-10-authentication-pathways-are-not-documented-together). |
| `6.2.1` | 1 | Pass | Minimum 12 characters (`credentials` schema in src/auth.ts). |
| `6.2.2` | 1 | Pass | POST /v1/auth/password (`changePassword`). |
| `6.2.3` | 1 | Pass | `changePassword` requires `current_password` and `new_password`. |
| `6.2.4` | 1 | Gap | No check against common passwords. See [SEC-3](#sec-3-no-password-blocklist). |
| `6.2.5` | 1 | Pass | Only length is checked. |
| `6.2.6` | 1 | Not assessed | Input masking is a website_frontend control. |
| `6.2.7` | 1 | Not assessed | Paste and password manager support are website_frontend controls. |
| `6.2.8` | 1 | Pass | The password goes to scrypt unchanged. Only the email is lowercased. |
| `6.2.9` | 2 | Pass | Maximum 128 characters. |
| `6.2.10` | 2 | Pass | No password expiry. |
| `6.2.11` | 2 | Gap | No context-specific word check. See [SEC-3](#sec-3-no-password-blocklist). |
| `6.2.12` | 2 | Gap | No breached-password check. See [SEC-3](#sec-3-no-password-blocklist). |
| `6.3.1` | 1 | Partial | Limits are implemented as documented but keyed on the wrong address for web sign-ins and kept per process. See [SEC-2](#sec-2-attempt-limits-allow-lockout-and-share-one-budget-for-web-sign-ins). |
| `6.3.2` | 1 | Pass | No migration seeds an account. Admins are ordinary accounts with `role='admin'`. |
| `6.3.3` | 2 | Gap | Password is the only factor, for students and admins. See [SEC-1](#sec-1-no-second-factor). |
| `6.3.4` | 2 | Pass | Login, account export with credentials and restore all use `checkPassword` and the same limits. Reset and email-change confirmation issue no tokens. |
| `6.4.1` | 1 | N/A | The system never generates passwords or activation codes. |
| `6.4.2` | 1 | Pass | No hints or security questions. |
| `6.4.3` | 2 | Pass | Reset tokens have 256 random bits, are stored as SHA-256, work once, expire in 1 hour and travel in the link fragment. Confirming revokes every session. There is no second factor to bypass yet; [SEC-1](#sec-1-no-second-factor) must keep it that way. |
| `6.4.4` | 2 | N/A | No second factor exists. |
| `6.5.1` | 2 | N/A | No lookup secrets, out-of-band codes or TOTP. |
| `6.5.2` | 2 | N/A | No lookup secrets. |
| `6.5.3` | 2 | N/A | No lookup secrets, out-of-band codes or TOTP. |
| `6.5.4` | 2 | N/A | No lookup secrets or out-of-band codes. |
| `6.5.5` | 2 | N/A | No out-of-band authentication or TOTP. Email links are recovery, not a factor. |
| `6.6.1` | 2 | N/A | No phone or SMS codes. |
| `6.6.2` | 2 | N/A | No out-of-band authentication. |
| `6.6.3` | 2 | N/A | No out-of-band authentication. |
| `6.8.1` | 2 | N/A | No identity provider. |
| `6.8.2` | 2 | N/A | No identity provider. |
| `6.8.3` | 2 | N/A | No SAML. |
| `6.8.4` | 2 | N/A | No identity provider. |

### V7 Session Management

| Requirement | Level | Result | Evidence |
| --- | --- | --- | --- |
| `7.1.1` | 2 | Gap | The 15-minute access and 30-day session lifetimes are not documented with a justification, and there is no inactivity timeout. See [SEC-4](#sec-4-session-lifetimes-are-undocumented-and-there-is-no-inactivity-timeout). |
| `7.1.2` | 2 | Gap | Concurrent sessions are unlimited and the limit is not documented. See [SEC-4](#sec-4-session-lifetimes-are-undocumented-and-there-is-no-inactivity-timeout). |
| `7.1.3` | 2 | N/A | No federated identity. |
| `7.2.1` | 1 | Pass | Tokens are verified in the backend and checked against `sessions` on every request. |
| `7.2.2` | 1 | Pass | Tokens are issued per sign-in. No static keys. |
| `7.2.3` | 1 | N/A | Clients hold self-contained JWTs, not reference tokens. The session and refresh UUIDs inside them (122 random bits) are only accepted inside an HS256 MAC. |
| `7.2.4` | 1 | Pass | Each sign-in creates a new session row and new tokens. |
| `7.3.1` | 2 | Gap | A refresh token works at any time within 30 days, however long the account was idle. See [SEC-4](#sec-4-session-lifetimes-are-undocumented-and-there-is-no-inactivity-timeout). |
| `7.3.2` | 2 | Partial | `expires_at` is a 30-day absolute limit that refresh does not extend, but no risk analysis sets the value. See [SEC-4](#sec-4-session-lifetimes-are-undocumented-and-there-is-no-inactivity-timeout). |
| `7.4.1` | 1 | Pass | Logout deletes the row. The next access check fails, /v1/tutor rechecks every frame and /v1/tutor/ws within one heartbeat. |
| `7.4.2` | 1 | Pass | DELETE /v1/account deletes every session in the same transaction. There is no account disable feature. |
| `7.4.3` | 2 | Pass | A password change revokes every other session. A reset revokes all of them. |
| `7.4.4` | 2 | Not assessed | Logout placement is a website_frontend control. |
| `7.4.5` | 2 | Gap | Admins can count active sessions but cannot end them. See [SEC-6](#sec-6-admins-cannot-terminate-sessions). |
| `7.5.1` | 2 | Pass | Email change needs the current password and a link sent to the new address. Password change needs the current password. |
| `7.5.2` | 2 | Gap | Users cannot list or end their other sessions. See [SEC-5](#sec-5-users-cannot-view-or-end-their-other-sessions). |
| `7.6.1` | 2 | N/A | No identity provider. |
| `7.6.2` | 2 | N/A | Sessions are only created by an explicit sign-in. |

### V9 Self-contained Tokens

| Requirement | Level | Result | Evidence |
| --- | --- | --- | --- |
| `9.1.1` | 1 | Pass | `jwtVerify` checks the HMAC before any claim is used. |
| `9.1.2` | 1 | Pass | `algorithms: ["HS256"]` on verification. `none` is rejected. |
| `9.1.3` | 1 | Pass | The key is the configured `JWT_SECRET`. Header `jku`, `x5u` and `jwk` are ignored. |
| `9.2.1` | 1 | Pass | `exp` is required and checked. jose checks `nbf` when present. |
| `9.2.2` | 2 | Pass | Audience `access` or `refresh` sets the token type, and a refresh token also needs `jti`. Neither is accepted in place of the other. |
| `9.2.3` | 2 | Pass | `JWT_SECRET` is held only by this service, which checks issuer and audience. |
| `9.2.4` | 2 | Pass | The key signs tokens for this service only. |

### Related requirements

| Requirement | Level | Result | Evidence |
| --- | --- | --- | --- |
| `4.4.1` | 1 | Not assessed | TLS terminates in front of the backend (README.md sets `TUTOR_PUBLIC_URL` to an HTTPS origin). |
| `4.4.2` | 2 | Partial | /v1/tutor/ws checks `Origin`. /v1/tutor does not. See [SEC-8](#sec-8-the-v1-tutor-socket-does-not-check-origin). |
| `4.4.3` | 2 | Pass | Both sockets use the standard access token and the same session check. |
| `4.4.4` | 2 | Pass | The socket token is the access token from the HTTPS sign-in. |
| `11.1.1` | 2 | Gap | No key lifecycle for `JWT_SECRET`. See [SEC-9](#sec-9-no-key-lifecycle-for-jwt_secret-or-the-password-hash). |
| `11.2.2` | 2 | Partial | Neither the JWT key nor the scrypt parameters can change without signing everyone out or a migration. See [SEC-9](#sec-9-no-key-lifecycle-for-jwt_secret-or-the-password-hash). |
| `11.4.2` | 2 | Pass | scrypt N=2^15, r=8, p=3 is one of the OWASP Password Storage Cheat Sheet settings. |
| `13.3.1` | 2 | Not assessed | Secrets come from the environment. The host's secret store is a deployment control. |
| `16.2.5` | 2 | Pass | Request logs carry route, status and account ID, never headers, bodies or tokens. |
| `16.3.1` | 2 | Gap | No sign-in, refresh, logout, password or email change event is audited. See [SEC-7](#sec-7-authentication-events-are-not-audited). |

## Gaps

Severity reflects the risk to this product: student accounts hold tutor
history, uploaded answer scripts and paid plans, and admin accounts can read
every account and the audit log.

### SEC-1 No second factor

- **Requirements:** `6.3.3`
- **Severity:** High
- **Finding:** A password is the only factor for every account, including
  `role='admin'` accounts that can call the admin endpoints. The credential
  routes for accounts pending deletion (POST /v1/account/export and POST
  /v1/account/restore) return the full export or undo the deletion with
  the password alone. ASVS Level 2 requires multi-factor authentication or
  a documented rationale with mitigating controls. Neither exists.
- **Remediation:** Add TOTP (RFC 6238) with single-use recovery codes,
  required for admin accounts and offered to students, and add the
  `amr` of the sign-in to the session row so routes can require it. Email
  links do not count as a factor. If students stay on passwords only,
  record the rationale (product risk, the 18+ attestation audience) and the
  mitigations from SEC-2, SEC-3 and SEC-5 here. Recovery must not bypass a
  second factor once one exists (`6.4.3`).

### SEC-2 Attempt limits allow lockout and share one budget for web sign-ins

- **Requirements:** `6.1.1`, `6.3.1`
- **Severity:** High
- **Finding:** `passwordBudget` in src/admission.ts has four weaknesses.
  First, website_frontend calls POST /v1/auth/login and POST
  /v1/auth/register from a server action (`app/auth/actions.ts`) without
  forwarding the client address, and the backend does not set Fastify
  `trustProxy`. Every web sign-in and registration therefore shares one
  `req.ip` budget of 100 a minute per API process. One client sending 100
  requests a minute through the website blocks sign-in for every web user.
  Second, the 10-a-minute per-email limit counts attempts before the
  password is checked, so anyone who knows an address can keep its owner
  from signing in by sending 10 wrong passwords (or 10 registrations) a
  minute. Third, a bucket map that already holds 10,000 keys in the current
  minute refuses every new key, so 10,000 distinct emails in a minute block
  every other sign-in. Fourth, the window is per process and resets on
  restart, so N processes allow N times the documented budget and there is
  no limit on consecutive failures per account (NIST SP 800-63B-4 allows at
  most 100).
- **Remediation:** Forward the client address from the frontend in a
  header only the frontend can set, and configure `trustProxy` for that
  hop alone. Count only failed password checks per account, and in
  PostgreSQL so every process shares them. Slow an account down after
  repeated failures instead of refusing correct passwords, and disable
  password sign-in after 100 consecutive failures until a reset. When a
  map is full, refuse new keys only for that key class instead of for
  everyone. Document the result in README.md, as `6.1.1` requires.

### SEC-3 No password blocklist

- **Requirements:** `6.1.2`, `6.2.4`, `6.2.11`, `6.2.12`
- **Severity:** Medium
- **Finding:** Registration, password change and reset accept any password
  of 12 to 128 characters, including `passwordpassword`, `123456789012` or
  the product name repeated. `6.2.4` is a Level 1 requirement.
- **Remediation:** Check new passwords against a bundled list of at least
  the 3,000 most common passwords of 12 or more characters, plus a
  documented list of context words (the product name, JEE, NTA, subject
  names and the account's email local part). For breached passwords, use
  the Have I Been Pwned range API (k-anonymity, only a 5-character SHA-1
  prefix leaves the service) with a short timeout that fails open, or a
  bundled breached-password filter if no outbound call is allowed. Return
  a `BAD_REQUEST` error without echoing the password.

### SEC-4 Session lifetimes are undocumented and there is no inactivity timeout

- **Requirements:** `7.1.1`, `7.1.2`, `7.3.1`, `7.3.2`
- **Severity:** Medium
- **Finding:** The 15-minute access token and 30-day session appear only
  in code, without a risk analysis. A refresh token stolen from a device
  keeps working for up to 30 days even if the account was idle for weeks,
  because nothing records the last refresh. Thirty days is the NIST SP
  800-63B-4 ceiling for AAL1. ASVS Level 2 expects multi-factor (AAL2)
  sessions, where NIST suggests 24 hours overall and 1 hour of inactivity.
  Each sign-in adds a session row with no cap, and expired rows are never
  deleted.
- **Remediation:** Add `last_used_at` to `sessions`, update it on refresh,
  and reject a refresh after an idle period chosen by the owner (for
  example 7 days for students). Write a session policy section in README.md
  with the access, idle and absolute lifetimes, the reason they exceed the
  NIST AAL2 values for a study app, and a cap on sessions per account (for
  example 10, ending the oldest on sign-in). Delete expired rows in the
  daily retention run.

### SEC-5 Users cannot view or end their other sessions

- **Requirements:** `7.5.2`
- **Severity:** Medium
- **Finding:** The only session operations are logout of the current
  session and the side effects of a password change, reset or account
  deletion. GET /v1/account/export lists session IDs and expiry, but a
  user cannot end a lost device's session without changing the password.
- **Remediation:** Add signed-in operations to list the account's sessions
  (creation time, last use from SEC-4, the client that signed in) and to end one or
  all other sessions after the current password is entered again. Publish
  them in openapi.json.

### SEC-6 Admins cannot terminate sessions

- **Requirements:** `7.4.5`
- **Severity:** Low
- **Finding:** The admin endpoints are read-only. They show
  `active_sessions` for an account but cannot end them, and there is no
  way to sign out every user short of rotating `JWT_SECRET` (see SEC-9) or
  editing the database.
- **Remediation:** Add an admin operation that deletes one account's
  sessions and one that deletes all sessions, both requiring `requireAdmin`
  and an `audit_log` row. Add the events to contracts/audit/event.json.

### SEC-7 Authentication events are not audited

- **Requirements:** `16.3.1`
- **Severity:** Medium
- **Finding:** `auditEvents` in src/audit.ts covers export, deletion,
  restore, purge and admin reads. Sign-in success and failure, refresh,
  refresh-token reuse (a likely theft signal that today looks the same as
  an expired token), logout, password change, reset and email change leave
  only the generic request log line with route and status. Failed sign-ins
  carry no account ID, so per-account attack patterns cannot be found.
- **Remediation:** Add these events to contracts/audit/event.json, the
  `audit_log` CHECK and src/audit.ts, with the outcome and, for failures,
  a keyed hash of the normalized email instead of the address. Log refresh
  reuse as its own outcome so an alert can fire on it.

### SEC-8 The v1 tutor socket does not check Origin

- **Requirements:** `4.4.2`
- **Severity:** Low
- **Finding:** src/tutor/transport.ts accepts an upgrade to /v1/tutor from
  any `Origin`. The risk is limited because the socket authenticates with a
  token in the first frame, not a cookie, so a foreign page cannot act as
  the user without the token.
- **Remediation:** Apply the /v1/tutor/ws rule (`TUTOR_ORIGINS`, or the
  HTTPS origin of the host when unset, and no `Origin` for native clients)
  to /v1/tutor, or retire /v1/tutor once the frontend uses only jee-tutor.v2.

### SEC-9 No key lifecycle for JWT_SECRET or the password hash

- **Requirements:** `11.1.1`, `11.2.2`
- **Severity:** Low
- **Finding:** Tokens are signed with one `JWT_SECRET` and carry no `kid`,
  so rotating the key, routinely or after a leak, invalidates every refresh
  token and signs out every user at once. No document says who holds the
  key or when it rotates. The scrypt parameters are constants in
  src/auth.ts and are not stored with each hash, so raising them needs a
  migration and a rehash on sign-in.
- **Remediation:** Accept a list of keys with a `kid` header, sign with the
  newest and verify with any listed key until the 30-day session lifetime
  passes. Document generation, storage, rotation interval and leak
  response for `JWT_SECRET` in docs/RUNBOOK.md. Store the scrypt
  parameters (or a version) per account and rehash on successful sign-in
  when they are out of date.

### SEC-10 Authentication pathways are not documented together

- **Requirements:** `6.1.3`
- **Severity:** Low
- **Finding:** Five routes check a password (login, account export with
  credentials, restore, password change and email change) and three accept
  an email token (reset, verification and email-change confirmation). The
  README describes them in separate sections, and nothing states which
  limits and checks apply to each.
- **Remediation:** Add one table to README.md listing each pathway, what it
  grants, its limits and the shared `checkPassword` or `consumeToken` path.
  This review's "How authentication works today" section can be the
  starting point.

## Sources

- [OWASP ASVS 5.0.0, V6 Authentication](https://github.com/OWASP/ASVS/blob/master/5.0/en/0x15-V6-Authentication.md)
- [OWASP ASVS 5.0.0, V7 Session Management](https://github.com/OWASP/ASVS/blob/master/5.0/en/0x16-V7-Session-Management.md)
- [OWASP ASVS 5.0.0, V9 Self-contained Tokens](https://github.com/OWASP/ASVS/blob/master/5.0/en/0x18-V9-Self-contained-Tokens.md)
- [OWASP ASVS 5.0.0, V4 API and Web Service](https://github.com/OWASP/ASVS/blob/master/5.0/en/0x13-V4-API-and-Web-Service.md)
- [OWASP ASVS 5.0.0, V11 Cryptography](https://github.com/OWASP/ASVS/blob/master/5.0/en/0x20-V11-Cryptography.md)
- [OWASP ASVS 5.0.0, V16 Security Logging and Error Handling](https://github.com/OWASP/ASVS/blob/master/5.0/en/0x25-V16-Security-Logging-and-Error-Handling.md)
- [NIST SP 800-63B-4](https://pages.nist.gov/800-63-4/sp800-63b.html)
- [OWASP Password Storage Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html)
- [Have I Been Pwned range API](https://haveibeenpwned.com/API/v3#PwnedPasswords)
