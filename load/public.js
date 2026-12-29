import http from "k6/http";
import ws from "k6/ws";
import { check, fail } from "k6";
import { Trend } from "k6/metrics";
const base = __ENV.BASE || "http://127.0.0.1:39101/v1";
const ready = new Trend("socket_ready", true);
const thresholds = {
	iterations: ["count==40"],
	checks: ["rate==1"],
	socket_ready: ["p(95)<150"],
};
for (const name of [
	"health",
	"register",
	"login",
	"refresh",
	"me",
	"logout",
	"jobs",
	"evaluations",
	"pdfs",
	"jobs_read",
	"evaluations_read",
	"pdfs_read",
])
	thresholds["http_req_duration{name:" + name + "}"] = [
		"p(95)<" + (["login", "register"].includes(name) ? 750 : 150),
	];
export const options = {
	scenarios: {
		study: { executor: "per-vu-iterations", vus: 4, iterations: 10 },
	},
	thresholds,
};
export default function () {
	const uuid = crypto.randomUUID();
	const credentials = {
		email: uuid + "@example.org",
		password: crypto.randomUUID(),
	};
	let token;
	function call(name, path, status, body) {
		const headers = { "Idempotency-Key": crypto.randomUUID() };
		if (body) headers["Content-Type"] = "application/json";
		if (token) headers.Authorization = "Bearer " + token;
		const res = http.request(
			body || name === "logout" ? "POST" : "GET",
			base + "/" + path,
			body ? JSON.stringify(body) : null,
			{ headers, tags: { name } },
		);
		if (!check(res, { [name]: (r) => r.status === status })) fail(name);
		if (status !== 204) return res.json();
	}
	call("health", "health", 200);
	call("register", "auth/register", 201, { ...credentials, age_attested: true, client_surface: "web" });
	const login = call("login", "auth/login", 200, credentials);
	token = call("refresh", "auth/refresh", 200, {
		refresh_token: login.refresh_token,
	}).access_token;
	call("me", "auth/me", 200);
	for (const [name, body] of Object.entries({
		jobs: { kind: "worksheet", question_count: 5, topic: "Optics" },
		evaluations: { script: "x=2" },
		pdfs: { html: "<p>Optics</p>" },
	})) {
		const row = call(name, name, 202, body);
		call(name + "_read", name + "/" + row.id, 200);
	}
	const start = Date.now();
	let ok = false;
	ws.connect(base.replace(/^http/, "ws") + "/tutor", {}, (socket) => {
		socket.on("open", () =>
			socket.send(
				JSON.stringify({
					type: "auth",
					conversation_id: uuid,
					access_token: token,
				}),
			),
		);
		socket.on("message", (data) => {
			const frame = JSON.parse(data);
			ok = frame.type === "ready" && frame.conversation_id === uuid;
			if (ok) ready.add(Date.now() - start);
			socket.close();
		});
		socket.setTimeout(() => socket.close(), 3000);
	});
	check(ok, { ready: (value) => value });
	call("logout", "auth/logout", 204);
}
