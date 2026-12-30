# Internal request authentication

This contract matches `llm_orchestration` revision `9ffdb3e`, file
`app/internal.py`. Use TLS in production. Never send an Authorization
header to orchestration, even an empty one.

Send exactly one of each header on every grading POST, grading GET and
tutor WebSocket upgrade.

| Header | Value |
| --- | --- |
| `x-user-id` | Canonical lowercase account UUID from the verified tutor session or the leased job's account_id. Never copy a public header. |
| `x-timestamp` | Unix seconds in ASCII decimal, at most 12 digits and within 60 seconds of the receiver's clock. |
| `x-nonce` | Fresh canonical lowercase UUID for each request, including retries and polls. Redis reserves it for 121 seconds. |
| `x-signature` | Lowercase hex HMAC-SHA256 using the UTF-8 bytes of LLM_HMAC_SECRET as the key. |

Construct the signed bytes as follows. Each `\n` represents one LF byte.

```text
METHOD\nPATH\nTIMESTAMP\nNONCE\nUSER_ID\n
```

Append the exact transmitted body bytes without another separator or
trailing newline. Use the uppercase method and route path without the
query string. The empty GET body leaves the final LF in place.

- POST `/internal/v1/grading` sends JSON with a script and uses the backend
  job UUID as Idempotency-Key. Poll GET `/internal/v1/grading/{id}` with the
  same owner and a new signature.
- GET `/internal/v2/tutor` authenticates the upgrade. The first upstream
  frame contains only `type` ("auth"), `version` (2) and `conversation_id`.
  The public socket still requires the user's access token in its auth frame.

The backend echoes and logs a canonical lowercase UUID in `x-request-id`.
It generates one for missing or invalid IDs and forwards it separately
from the signature. It also sends W3C `traceparent`, and `tracestate`
when the inbound request had one, on the same calls. Neither header is part
of the HMAC input: they are correlation data, so a receiver may use them to
parent its spans and label logs but must not base any decision on them. A
tampered value can only misattribute a trace. The PDF gateway uses its own PDF_HMAC_SECRET, omits
the user ID line entirely and requires the renderer's bearer credential.

### Grading recovery

llm_orchestration commits each of locate, hunt, grade and verify in its
own store. The signed status endpoint exposes the verified result only.
The backend saves the remote UUID in job_queue before its first poll.
A replacement worker takes the expired lease and signs GET for that same
UUID as the original owner. If a crash precedes the checkpoint, the same
backend job UUID and script recover the submission via Idempotency-Key.
Long-running jobs yield after ten pending responses. Completion removes
the handle with the lease, and deletion cascades from the account.
