const { channel } = require("node:diagnostics_channel");
channel("http.server.response.finish").subscribe(({ request, response }) => {
  const request_id = request.headers["x-request-id"];
  if (request.method === "POST" && request.originalUrl === "/v1/renders" &&
      response.statusCode === 202 && /^[a-f0-9-]{36}$/.test(request_id)) {
    console.info(JSON.stringify({ request_id, event: "render.accepted" }));
  }
});
