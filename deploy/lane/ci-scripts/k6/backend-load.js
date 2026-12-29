// k6 load profile for website_backend: tutor chat, question search, job submit.
// Paths and payloads follow contracts/openapi.yaml (v2.0.0-draft.1).
//
//   k6 run -e TOKEN="$JWT" scripts/k6/backend-load.js                 # smoke (default)
//   k6 run -e PROFILE=load -e BASE_URL=https://staging-api.jeeprep.example/v1 \
//          -e TOKENS="$JWT1,$JWT2,..." scripts/k6/backend-load.js
//
// Environment (tokens are passed at run time, never committed):
//   BASE_URL        API base including /v1           default http://localhost:8080/v1
//   TOKEN / TOKENS  Supabase access token(s) for dedicated load-test users. With TOKENS
//                   each VU picks one, which spreads per-user quotas.
//   PROFILE         smoke | load | stress             default smoke
//   SEARCH_TERMS    comma-separated queries           default: a JEE topic list
//   PDF_SOURCE_TYPE, PDF_SOURCE_ID  resource to export; default: first question hit
//   JOB_POLL_S      seconds to poll a submitted job   default 60 (0 disables polling)
//
// Load-test users need raised quotas (tutor_messages_daily, pdf_exports_daily) or the
// run turns red with 429s, counted in `rate_limited`. Point llm_orchestration at a
// stub model provider before PROFILE=load or stress: chat traffic spends real tokens.
import http from "k6/http";
import { check, fail, sleep } from "k6";
import { Counter, Trend } from "k6/metrics";

const BASE_URL = (__ENV.BASE_URL || "http://localhost:8080/v1").replace(/\/$/, "");
const TOKENS = (__ENV.TOKENS || __ENV.TOKEN || "").split(",").map((t) => t.trim()).filter(Boolean);
const PROFILE = __ENV.PROFILE || "smoke";
const JOB_POLL_S = Number(__ENV.JOB_POLL_S ?? 60);
const SEARCH_TERMS = (__ENV.SEARCH_TERMS ||
  "projectile motion,rotational dynamics,electrostatics,thermodynamics,chemical equilibrium," +
  "organic reaction mechanism,coordination compounds,definite integrals,complex numbers," +
  "probability,matrices determinants,conic sections,wave optics,semiconductors").split(",");

// Arrival rates are per second. Chat is VU-based because each VU holds a session and
// waits for full LLM replies; its throughput is bounded by reply latency.
const PROFILES = {
  smoke: { search: [{ target: 2, duration: "30s" }], chatVus: [{ target: 1, duration: "30s" }], jobs: 0.2, duration: "30s" },
  load: {
    search: [{ target: 50, duration: "2m" }, { target: 50, duration: "8m" }, { target: 0, duration: "1m" }],
    chatVus: [{ target: 30, duration: "2m" }, { target: 30, duration: "8m" }, { target: 0, duration: "1m" }],
    jobs: 2,
    duration: "10m",
  },
  stress: {
    search: [{ target: 100, duration: "3m" }, { target: 300, duration: "5m" }, { target: 0, duration: "2m" }],
    chatVus: [{ target: 100, duration: "3m" }, { target: 200, duration: "5m" }, { target: 0, duration: "2m" }],
    jobs: 10,
    duration: "10m",
  },
};
const P = PROFILES[PROFILE];
if (!P) throw new Error(`unknown PROFILE ${PROFILE}; use one of ${Object.keys(PROFILES).join(", ")}`);

export const options = {
  scenarios: {
    question_search: {
      executor: "ramping-arrival-rate",
      exec: "questionSearch",
      startRate: 1,
      timeUnit: "1s",
      preAllocatedVUs: 10,
      maxVUs: 400,
      stages: P.search,
    },
    chat: {
      executor: "ramping-vus",
      exec: "chat",
      startVUs: 1,
      stages: P.chatVus,
      gracefulRampDown: "60s",
    },
    job_submit: {
      executor: "constant-arrival-rate",
      exec: "jobSubmit",
      rate: Math.max(1, Math.round(P.jobs * 60)),
      timeUnit: "1m",
      duration: P.duration,
      preAllocatedVUs: 5,
      maxVUs: 200,
    },
  },
  // A red threshold makes `k6 run` exit non-zero (exit code 99).
  thresholds: {
    checks: ["rate>0.99"],
    "http_req_failed{scenario:question_search}": ["rate<0.01"],
    "http_req_duration{scenario:question_search}": ["p(95)<300", "p(99)<800"],
    "http_req_failed{scenario:chat}": ["rate<0.02"],
    // Full non-streamed reply; streaming first-token latency is the tutor socket's concern.
    "http_req_duration{endpoint:tutor_message}": ["p(95)<15000"],
    "http_req_failed{scenario:job_submit}": ["rate<0.01"],
    "http_req_duration{endpoint:job_submit}": ["p(95)<500"],
    job_time_to_terminal_ms: ["p(95)<45000"],
    rate_limited: ["count<1"],
  },
  summaryTrendStats: ["avg", "med", "p(90)", "p(95)", "p(99)", "max"],
};

const rateLimited = new Counter("rate_limited");
const jobTerminal = new Trend("job_time_to_terminal_ms", true);
const jobFailed = new Counter("job_failed");

function headers(extra = {}) {
  const token = TOKENS[(__VU || 0) % TOKENS.length];
  return {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
    Accept: "application/json",
    "X-Request-Id": crypto.randomUUID(),
    ...extra,
  };
}

function track429(res) {
  if (res.status === 429) rateLimited.add(1);
  return res;
}

export function setup() {
  if (!TOKENS.length) fail("set TOKEN or TOKENS to a Supabase access token for a load-test user");
  const health = http.get(`${BASE_URL}/healthz`, { tags: { endpoint: "healthz" } });
  if (health.status !== 200) fail(`GET /healthz returned ${health.status}; is BASE_URL right?`);

  let source = null;
  if (__ENV.PDF_SOURCE_TYPE && __ENV.PDF_SOURCE_ID) {
    source = { type: __ENV.PDF_SOURCE_TYPE, id: __ENV.PDF_SOURCE_ID };
  } else {
    const res = http.get(`${BASE_URL}/content/search?q=${encodeURIComponent(SEARCH_TERMS[0])}&kinds=question&limit=1`, {
      headers: headers(),
      tags: { endpoint: "setup" },
    });
    const hit = res.status === 200 ? res.json("items.0") : null;
    if (hit && hit.id) source = { type: "question", id: hit.id };
  }
  if (!source) console.warn("no PDF export source (seed questions or set PDF_SOURCE_*); job_submit will fail");
  return { source };
}

export function questionSearch() {
  const q = SEARCH_TERMS[Math.floor(Math.random() * SEARCH_TERMS.length)];
  const res = track429(
    http.get(`${BASE_URL}/content/search?q=${encodeURIComponent(q)}&kinds=question&limit=20`, {
      headers: headers(),
      tags: { endpoint: "question_search", name: "GET /content/search" },
    }),
  );
  check(res, {
    "search 200": (r) => r.status === 200,
    "search has items[]": (r) => r.status === 200 && Array.isArray(r.json("items")),
  });
}

// One tutor session per VU, reused across iterations like a real study session.
let sessionId = null;

export function chat() {
  if (!sessionId) {
    const res = track429(
      http.post(`${BASE_URL}/tutor/sessions`, JSON.stringify({ title: `k6 vu ${__VU}`, mode: "chat", subject: "physics" }), {
        headers: headers(),
        tags: { endpoint: "tutor_session_create", name: "POST /tutor/sessions" },
      }),
    );
    if (!check(res, { "session 201": (r) => r.status === 201 })) {
      sleep(5);
      return;
    }
    sessionId = res.json("id");
  }

  const body = {
    client_message_id: crypto.randomUUID(),
    parts: [{ type: "text", text: "A ball is thrown at 20 m/s at 30 degrees. Find its maximum height. Take $g = 10\\,m/s^2$." }],
  };
  const res = track429(
    http.post(`${BASE_URL}/tutor/sessions/${sessionId}/messages`, JSON.stringify(body), {
      headers: headers(),
      timeout: "60s",
      tags: { endpoint: "tutor_message", name: "POST /tutor/sessions/{id}/messages" },
    }),
  );
  check(res, {
    "message 200": (r) => r.status === 200,
    "reply is assistant": (r) => r.status === 200 && r.json("role") === "assistant",
  });
  if (res.status === 404) sessionId = null; // session gone; start a new one next time
  sleep(3 + Math.random() * 5); // reading time
}

export function jobSubmit(data) {
  if (!data.source) fail("no PDF export source");
  const res = track429(
    http.post(`${BASE_URL}/pdf/exports`, JSON.stringify({ source: data.source, include_solutions: true, paper_size: "a4" }), {
      headers: headers({ "Idempotency-Key": crypto.randomUUID() }),
      tags: { endpoint: "job_submit", name: "POST /pdf/exports" },
    }),
  );
  const accepted = check(res, {
    "submit 202": (r) => r.status === 202,
    "submit has Location": (r) => r.status === 202 && /\/jobs\/[0-9a-f-]+$/.test(r.headers.Location || ""),
  });
  if (!accepted || JOB_POLL_S <= 0) return;

  const jobId = res.json("id");
  const started = Date.now();
  while (Date.now() - started < JOB_POLL_S * 1000) {
    sleep(2);
    const poll = http.get(`${BASE_URL}/jobs/${jobId}`, {
      headers: headers(),
      tags: { endpoint: "job_poll", name: "GET /jobs/{id}" },
    });
    const status = poll.status === 200 ? poll.json("status") : null;
    if (status === "succeeded" || status === "failed" || status === "canceled") {
      jobTerminal.add(Date.now() - started);
      if (status !== "succeeded") jobFailed.add(1);
      check(status, { "job succeeded": (s) => s === "succeeded" });
      return;
    }
  }
  jobTerminal.add(Date.now() - started);
  check(null, { "job finished within JOB_POLL_S": () => false });
}
