# Tutor WebSocket protocol v2

Status: draft, part of API contract `2.0.0-draft.1`.
The machine-readable frame schemas are in `openapi.yaml` under
`components.schemas.TutorClientFrame` and `components.schemas.TutorServerFrame`
(one `Ws*` schema per frame). If this document and the schemas disagree, the
schemas win and this document gets fixed.

## 1. Endpoint and transport

| Item | Value |
|---|---|
| URL | `wss://api.jeeprep.example/v1/tutor/ws` (discover with `GET /v1/tutor/connection`) |
| Subprotocol | `Sec-WebSocket-Protocol: jee-tutor.v2` (required; the server rejects the handshake without it) |
| Encoding | UTF-8 JSON, one object per **text** frame. Binary frames are a protocol error. |
| Max frame | 256 KiB (`max_frame_bytes`). Larger frames close the socket with 1009. |
| Heartbeat | 20 s (`heartbeat_interval_ms = 20000`) |
| Auth timeout | 5 s from handshake to the `auth` frame (`auth_timeout_ms`) |
| Resume window | 10 min after disconnect (`resume_window_ms`) |

The access token is never put in the URL or the query string, because those end
up in proxy and CDN logs. Browsers send `Origin`; the server only accepts the
platform's web origins.

## 2. Frame shapes

All frames are JSON objects with a string `type`. The sets of client and server
types below are closed for v2.

```ts
type UUID = string;

// ---------- client -> server ----------
type ClientFrame =
  | Auth | Text | ImageWithText | AudioUtterance | VoiceMode | Interrupt
  | StartTest | SubmitAnswer | PracticeRequest | HintRequest | NewChat
  | Ping | Pong;

interface Auth            { type: "auth"; token: string; protocol_version: 2;
                            session_id?: UUID; last_event_id?: number;
                            client: { platform: "web" | "android" | "ios"; app_version: string } }
interface Text            { type: "text"; client_message_id: UUID; text: string }
interface ImageWithText   { type: "image_with_text"; client_message_id: UUID;
                            media_ids: UUID[] /* 1..4 completed tutor_image uploads */; text?: string }
interface AudioUtterance  { type: "audio_utterance"; client_message_id: UUID; utterance_id: UUID;
                            seq: number; final: boolean; codec: "opus_ogg" | "pcm16_16k";
                            audio_b64?: string /* <= 64 KiB decoded */; media_id?: UUID }
interface VoiceMode       { type: "voice_mode"; client_message_id: UUID; enabled: boolean;
                            voice?: string; barge_in?: boolean /* default true */ }
interface Interrupt       { type: "interrupt"; client_message_id: UUID; target_message_id?: UUID }
interface StartTest       { type: "start_test"; client_message_id: UUID;
                            assessment_id?: UUID; spec?: AssessmentSpec }
interface SubmitAnswer    { type: "submit_answer"; client_message_id: UUID; attempt_id: UUID;
                            question_id: UUID; response: AnswerResponse; time_spent_ms?: number }
interface PracticeRequest { type: "practice_request"; client_message_id: UUID;
                            topic_id?: UUID; count?: number /* 1..20, default 5 */; difficulty?: 1|2|3|4|5 }
interface HintRequest     { type: "hint_request"; client_message_id: UUID; question_id: UUID;
                            level?: 1 | 2 | 3 }
interface NewChat         { type: "new_chat"; client_message_id: UUID;
                            mode?: TutorMode; subject?: Subject; topic_id?: UUID }
interface Ping            { type: "ping"; nonce: string }
interface Pong            { type: "pong"; nonce: string }

// ---------- server -> client ----------
type ServerFrame =
  | AuthOk | Ack | ResumeComplete | WsError | Ping | Pong          // control frames, no event_id
  | MessageStart | MessageDelta | MessageEnd | AudioChunk | Transcript
  | VoiceState | Interrupted | TestStarted | AnswerResult | PracticeSet
  | Hint | ChatCreated;                                            // event frames, carry event_id

interface AuthOk          { type: "auth_ok"; connection_id: UUID; session_id: UUID; user_id: UUID;
                            heartbeat_interval_ms: 20000; last_event_id: number; resumed: boolean;
                            voice_mode?: boolean }
interface Ack             { type: "ack"; client_message_id: UUID; status: "accepted" | "duplicate";
                            event_id?: number }
interface ResumeComplete  { type: "resume_complete"; replayed: number; last_event_id: number }
interface WsError         { type: "error"; in_reply_to?: UUID; fatal: boolean;
                            ws_code?: WsErrorCode; error: ApiError /* {code,message,details,request_id} */ }

interface MessageStart    { type: "message_start"; event_id: number; message_id: UUID; in_reply_to: UUID }
interface MessageDelta    { type: "message_delta"; event_id: number; message_id: UUID; delta: string }
interface MessageEnd      { type: "message_end"; event_id: number; message: TutorMessage }
interface AudioChunk      { type: "audio_chunk"; event_id: number; message_id: UUID; seq: number;
                            final: boolean; codec: "opus_ogg" | "pcm16_24k"; audio_b64: string }
interface Transcript      { type: "transcript"; event_id: number; utterance_id: UUID; text: string; final: boolean }
interface VoiceState      { type: "voice_state"; event_id: number; enabled: boolean;
                            state: "idle" | "listening" | "thinking" | "speaking" }
interface Interrupted     { type: "interrupted"; event_id: number; message_id: UUID; in_reply_to?: UUID }
interface TestStarted     { type: "test_started"; event_id: number; in_reply_to: UUID;
                            attempt: Attempt; first_question?: Question }
interface AnswerResult    { type: "answer_result"; event_id: number; in_reply_to: UUID; question_id: UUID;
                            verdict: Verdict; marks?: number; next_question?: Question;
                            test_complete?: boolean; evaluation_job_id?: UUID }
interface PracticeSet     { type: "practice_set"; event_id: number; in_reply_to: UUID; questions: Question[] }
interface Hint            { type: "hint"; event_id: number; in_reply_to: UUID; question_id: UUID;
                            level: 1 | 2 | 3; hint: RichText }
interface ChatCreated     { type: "chat_created"; event_id: 1; in_reply_to: UUID; session: TutorSession }

type WsErrorCode = "auth_required" | "auth_timeout" | "unsupported_version" | "malformed_frame"
  | "unknown_type" | "frame_too_large" | "resume_unavailable" | "heartbeat_timeout"
  | "session_busy" | "replaced";
```

`AssessmentSpec`, `AnswerResponse`, `Attempt`, `Question`, `Verdict`, `RichText`,
`TutorMessage`, `TutorSession`, `TutorMode`, `Subject` and `ApiError` (`Error` in
the spec) are the same schemas the REST API uses.

## 3. Connection lifecycle

```
client                                   server
  | -- WS handshake (jee-tutor.v2) -------> |
  | -- auth {token, session_id?, ...} ----> |   frame 1, within 5 s
  | <------------------ auth_ok {...} ----- |
  | <------- replayed events (if resume) -- |
  | <------------ resume_complete --------- |   only when auth_ok.resumed = true
  | -- text {client_message_id} ----------> |
  | <------------------------ ack --------- |
  | <------------ message_start ----------- |
  | <------------ message_delta ... ------- |
  | <------------ message_end ------------- |
```

### 3.1 Authentication: `auth` is frame 1

* The first frame the client sends **must** be `auth`. If any other frame comes
  first, the server sends `error{ws_code:"auth_required", fatal:true}` and closes
  with 4401. If no frame arrives within 5 s: `auth_timeout`, close 4401.
* `token` is the Supabase access token. The server checks it the same way the REST
  API does (JWKS signature, `aud=authenticated`, expiry, revocation).
* `protocol_version` must be `2`. Any other value: `unsupported_version`, close 4406.
* `session_id` attaches to an existing session the user owns. If it is omitted,
  the server creates a session (`mode` defaults to `chat`). An unknown or foreign
  id fails with `error.code = not_found`, close 4404.
* The server answers with `auth_ok`. Until `auth_ok` arrives the client must not
  send anything else.
* **Token refresh.** Access tokens expire (Supabase default 1 h). About 60 s before
  expiry the server sends `error{error.code:"token_expired", fatal:false}`. The
  client then sends another `auth` frame on the same socket with a fresh token and
  the same `session_id`. The server replies with `auth_ok{resumed:false}` and the
  stream continues uninterrupted. If no new token arrives by the time the token
  expires, the server closes with 4401. Re-auth is the only case where an `auth`
  frame is valid after frame 1.
* Revocation (`POST /auth/session/revoke`, account deletion, plan abuse lockout)
  closes every open socket of the user with 4401.

### 3.2 One connection per session

A session has at most one live connection. When a second connection
authenticates for the same `session_id`, the server sends the older one
`error{ws_code:"replaced", fatal:true}` and closes it with 4409. Clients should
not auto-reconnect after 4409; another device or tab took over.

## 4. Event ids and ordering

* Every **event frame** (see the union above) has an `event_id`: an int64 that is
  monotonic per session, shared with the REST history (`TutorMessage.event_id`,
  `TutorSession.last_event_id`) and the SSE stream of
  `POST /tutor/sessions/{id}/messages`.
* Ids only grow, but there can be gaps (see 6.3), so clients must not treat a gap
  as data loss.
* **Control frames** (`auth_ok`, `ack`, `resume_complete`, `error`, `ping`, `pong`)
  have no `event_id` and are never replayed.
* The server handles client frames from one connection in the order received.
  Within a session it emits event frames in `event_id` order.
* The client keeps `last_event_id` = the highest `event_id` it has fully
  processed, and persists it if it wants resume to survive an app restart.

## 5. Idempotency with `client_message_id`

Every client frame except `auth`, `ping` and `pong` carries a `client_message_id`
(UUIDv4, generated by the client, unique per logical action).

* The server remembers ids per session for 24 h. The REST
  `POST /tutor/sessions/{id}/messages` shares the same id space, so a message sent
  over REST and retried over WebSocket is processed once.
* First receipt: the server sends `ack{status:"accepted", event_id}` (the `event_id`
  of the stored user turn, if it creates one) and processes the frame.
* Repeat receipt: `ack{status:"duplicate", event_id}`. Nothing is reprocessed and
  nothing new is emitted. If the client missed the reply, it gets it through resume
  (section 6) or REST history.
* The same id with a different `type` or body: `error{error.code:"idempotency_key_reused", fatal:false}`.
* The client keeps every frame it sent that has not been acked in an outbox. After
  reconnecting and receiving `resume_complete` (or `auth_ok{resumed:false}`), it
  resends the outbox in its original order with the **same** ids. If no ack arrives
  within 10 s on a healthy socket, the client may resend once.
* `audio_utterance`: all chunks of one utterance share `client_message_id` and
  `utterance_id`. Chunks are deduplicated on `(utterance_id, seq)`, and the
  utterance is acked once, when the `final:true` chunk arrives.

## 6. Resume with `last_event_id`

### 6.1 Reconnect

When the connection drops (network change, app backgrounded, server deploy with
close 1001 or 4503), the client reconnects using the backoff in section 10 and
sends:

```json
{"type":"auth","token":"<fresh token>","protocol_version":2,
 "session_id":"<same session>","last_event_id":1287,
 "client":{"platform":"android","app_version":"3.4.0"}}
```

### 6.2 Server behaviour

* If the session's event buffer still covers every event after `last_event_id`
  (buffer kept for 10 min after the last connection closes, max 2,000 events), the
  server sends `auth_ok{resumed:true}`. It then replays every event frame with
  `event_id > last_event_id`, in order and unchanged, followed by
  `resume_complete{replayed, last_event_id}`. After that, live events continue.
* An assistant reply that was streaming when the socket dropped keeps generating
  on the server for the resume window. Its deltas are buffered and replayed, so the
  client sees one continuous message.
* If the buffer does not cover the gap, the server sends `auth_ok{resumed:false}`
  followed by `error{ws_code:"resume_unavailable", fatal:false}`. The client
  backfills with `GET /v1/tutor/sessions/{id}/messages?after_event_id=<last_event_id>`
  and then carries on with live events. In-flight replies are then visible only
  once they finish, through `message_end` or history.
* `last_event_id` greater than the session's current id is a client bug:
  `error{error.code:"bad_request", fatal:false}`, treated as resume_unavailable.
* `last_event_id` omitted: no replay (`resumed:false`), live events only.

### 6.3 Audio and replay

`audio_chunk` events are replayed only for a message that is still streaming.
For completed messages they are skipped (this is where `event_id` gaps come from),
and the client plays the audio from the `audio` part of `message_end.message`
(`media_id`) instead.

## 7. Heartbeat (every 20 s)

* The server sends `ping{nonce}` every 20 s. The client must answer
  `pong{nonce}` with the same nonce within 10 s.
* If the client has received no frame at all for 20 s, it sends `ping{nonce}`.
  The server answers with `pong`.
* Either side that receives nothing for **45 s** (two intervals plus 5 s grace)
  treats the connection as dead. The server sends
  `error{ws_code:"heartbeat_timeout", fatal:true}` (best effort) and closes with
  4408. The client closes and reconnects with resume.
* WebSocket control-frame pings (RFC 6455 opcode 0x9) may also be used, but they
  do not count toward these timers, because browsers cannot send them or observe
  them.
* Mobile clients that are suspended in the background simply time out and resume
  when they return, within the 10 min resume window.

## 8. Frame semantics

### 8.1 Chat turns: `text`, `image_with_text`

Each creates a user turn and produces `ack`, then `message_start`,
`message_delta`*, `message_end`. `message_end.message` is the authoritative final
`TutorMessage`; the concatenated deltas are only a preview. Images must first be
uploaded as `tutor_image` media (`POST /media/uploads`, then the signed PUT, then
`POST /media/{id}/complete`), because inline images are not allowed.
Quota: `tutor_messages_daily`, charged per accepted user turn.

### 8.2 Voice: `voice_mode`, `audio_utterance`

* `voice_mode{enabled:true}` switches the session to spoken replies. The server
  replies `voice_state{enabled:true, state:"listening"}`. The free plan does not
  have the `tutor_voice` feature, so the server answers
  `error{error.code:"plan_required", fatal:false}` and voice stays off.
* The client streams microphone audio as `audio_utterance` chunks (`seq` from 0,
  each at most 64 KiB decoded, at most 50 chunks/s) and ends the utterance with
  `final:true`. Alternatively it can send one frame with `final:true` and the
  `media_id` of an uploaded `tutor_audio` file.
* The server emits `transcript` partials (`final:false`) and one `final:true`
  transcript per utterance, then the reply as `message_*` text frames interleaved
  with `audio_chunk` frames. `voice_state` tracks `listening`, `thinking`,
  `speaking` and `idle`.
* **Barge-in.** With `barge_in` on (the default), a new utterance that starts while
  the tutor is speaking interrupts the reply, as if `interrupt` had been sent.
* Quota: `tutor_voice_minutes_daily`, charged on received audio duration.

### 8.3 `interrupt`

Stops the current (or the `target_message_id`) assistant reply. The server stops
generation and audio and emits `interrupted{message_id, in_reply_to}`, then
`message_end` with `message.status = "interrupted"` and the partial text. The
client must stop audio playback when it receives `interrupted`. Interrupting when
nothing is streaming still gets an `ack` and has no other effect.

A new user turn (8.1, 8.2, 8.4, 8.5) that arrives while a reply is streaming
interrupts that reply implicitly.

### 8.4 Tests: `start_test`, `submit_answer`

* `start_test` with `assessment_id` starts an attempt on an existing assessment.
  With `spec`, the tutor builds one (quota `assessments_generated_daily`). The
  server replies `test_started{attempt, first_question}`. The attempt is the same
  object as `POST /assessments/{id}/attempts` creates, with `attempt.tutor_session_id`
  set. If an attempt is already in progress in this session, the server replies
  `error{ws_code:"session_busy", error.code:"invalid_state", details:{attempt_id}}`.
* `submit_answer` stores the answer, as `PUT /attempts/{a}/answers/{q}` would, and
  returns `answer_result` with the verdict and the next question. Tutor tests give
  feedback per question. On the last question `test_complete:true` and
  `evaluation_job_id` point to the `evaluation.attempt` job (follow it with
  `GET /jobs/{id}/events`). Answers after `deadline_at` get
  `error{error.code:"invalid_state"}`.

### 8.5 `practice_request`, `hint_request`

* `practice_request` returns `practice_set{questions}` (answer keys never
  included). Without `topic_id` the server picks the user's weakest topics from
  mastery.
* `hint_request` returns `hint{level, hint}`. Level 1 is a nudge, level 3 is close
  to the full solution. Requests default to one level above the last hint given
  for that question. Hints for a question in an in-progress *non-tutor* attempt are
  refused with `invalid_state`.

### 8.6 `new_chat`

Closes the current session for this connection and creates a new one. The server
replies `ack`, then `chat_created{session}`, which is the first event of the new
session with `event_id: 1`. From then on the connection is attached to the new
session: the client resets `last_event_id` to 1 and uses the new `session_id` for
resume. The old session stays available over REST.

## 9. Errors and close codes

The `error` frame wraps the REST error envelope
`{code, message, details, request_id}` with its closed `ErrorCode` enum.
`ws_code` adds the protocol-level reason when there is one. `fatal:true` means the
server closes the socket right after the frame, with the close code below.

| Close code | Meaning | Client action |
|---|---|---|
| 1000 | Normal close (client or server initiated) | none |
| 1001 | Server going away (deploy, drain) | reconnect with resume immediately (jittered 0 to 2 s) |
| 1009 | Frame larger than 256 KiB | fix client; do not retry the same frame |
| 4400 | Malformed JSON, binary frame, or schema violation (`malformed_frame`) | report bug; reconnect with resume |
| 4401 | Auth required, timed out, invalid, expired or revoked | refresh token via Supabase, then reconnect; if refresh fails, sign out |
| 4403 | Forbidden (account disabled) | do not reconnect |
| 4404 | Session not found | start without `session_id` |
| 4406 | Unsupported protocol version | do not reconnect; prompt app update |
| 4408 | Heartbeat timeout | reconnect with resume |
| 4409 | Replaced by a newer connection to the session | do not auto-reconnect |
| 4429 | Rate limited (more than 10 non-audio frames/s sustained) | reconnect after `details.retry_after_s` |
| 4500 | Internal error | reconnect with backoff |
| 4503 | Service unavailable / overloaded | reconnect with backoff |

Close reason: the `ws_code` (or the cause, such as `idle_timeout`). Once the
access token has been accepted, every close except 4401 adds the plan quota as
RFC 9651 parameters, `<cause>;plan=<free|pro>;limit=<n>;remaining=<n>;reset=<unix s>`,
with the values of the `X-Quota-*` REST headers (`remaining` never below 0,
`reset` the next midnight UTC). Clients read the cause up to the first `;`. A
reason that would exceed 123 bytes, or a failed quota read, sends the cause only.

Non-fatal errors leave the socket open:

* An unknown `type` from the client: `ws_code:"unknown_type"`, ignored.
* A schema violation in a known frame type: `validation_failed`, with
  `in_reply_to` set when the id was readable.
* A quota hit: `quota_exceeded` with `details = {metric, limit, used, resets_at, upgrade_to}`.
* A plan gate: `plan_required`.

## 10. Client reconnect policy

* Backoff: exponential from 0.5 s, capped at 30 s, with full jitter. Reset it after
  the connection stays authenticated for 60 s.
* Always reconnect with `session_id` and `last_event_id`.
* Get a fresh token before reconnecting if the old one expires within 2 minutes.
* Do not reconnect on 4403, 4406 or 4409.

## 11. Versioning

* v2 is closed: frame types, fields and enum values only change with a new
  `protocol_version`, negotiated in `auth` and in the subprotocol
  (`jee-tutor.v3`). This matches the REST rule that a closed enum only grows in
  a major version.
* The server supports the current and the previous protocol version for at least
  6 months after a new one ships.
* CI checks the frame schemas with oasdiff as part of `openapi.yaml` (see gates.md).

## 12. Client codegen notes

* **TypeScript** (`gen-ts.sh`): `TutorClientFrame` and `TutorServerFrame` come out
  as discriminated unions on `type`, with `...FromJSON` helpers that switch on
  `type`.
* **Kotlin** (`gen-kotlin.sh`): openapi-generator 7.17 cannot produce a usable
  `oneOf` + discriminator for Kotlin, because the variant classes do not implement
  the generated interface. The script therefore skips the two union files. Every
  `Ws*` variant is generated as a Moshi data class. Decode by registering a
  polymorphic adapter:

  ```kotlin
  // Hand-written in the Android app, next to the generated client.
  val serverFrameAdapter = Moshi.Builder()
      .add(
          PolymorphicJsonAdapterFactory.of(Any::class.java, "type")
              .withSubtype(WsAuthOk::class.java, "auth_ok")
              .withSubtype(WsMessageDelta::class.java, "message_delta")
              // ... one line per entry of TutorServerFrame.discriminator.mapping
      )
      .build()
      .adapter(Any::class.java)
  ```

  Keep that list in sync with `TutorServerFrame.discriminator.mapping` in
  `openapi.yaml`. An automated check for this is listed under "next" in STATUS.md.

## 13. Example session

```
C: {"type":"auth","token":"<jwt>","protocol_version":2,"client":{"platform":"web","app_version":"1.0.0"}}
S: {"type":"auth_ok","connection_id":"c1…","session_id":"s1…","user_id":"u1…","heartbeat_interval_ms":20000,"last_event_id":0,"resumed":false}
C: {"type":"text","client_message_id":"m1…","text":"Why is the torque zero about the hinge here?"}
S: {"type":"ack","client_message_id":"m1…","status":"accepted","event_id":1}
S: {"type":"message_start","event_id":2,"message_id":"a1…","in_reply_to":"m1…"}
S: {"type":"message_delta","event_id":3,"message_id":"a1…","delta":"The hinge force acts "}
        … socket drops …
C: {"type":"auth","token":"<jwt>","protocol_version":2,"session_id":"s1…","last_event_id":3,"client":{…}}
S: {"type":"auth_ok",…,"last_event_id":7,"resumed":true}
S: {"type":"message_delta","event_id":4,…}  …  {"type":"message_end","event_id":7,…}
S: {"type":"resume_complete","replayed":4,"last_event_id":7}
S: {"type":"ping","nonce":"k9"}
C: {"type":"pong","nonce":"k9"}
```
