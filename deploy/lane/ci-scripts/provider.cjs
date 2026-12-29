const https = require("node:https");
const fs = require("node:fs");
https.createServer({
  key: fs.readFileSync("/key.pem"),
  cert: fs.readFileSync("/cert.pem"),
}, async (req, res) => {
  let body = "";
  for await (const chunk of req) body += chunk;
  const input = JSON.parse(body);
  if (!input.stream || !input.messages[0].content.includes("2 + 2")) {
    res.writeHead(400).end();
    return;
  }
  res.writeHead(200, {"content-type": "text/event-stream"});
  for (const content of ["Answer ", "4"]) {
    res.write("data: " + JSON.stringify({choices: [{delta: {content}}]}) + "\n\n");
  }
  res.end('data: {"choices":[],"usage":{"prompt_tokens":12,"completion_tokens":3}}\n\ndata: [DONE]\n\n');
}).listen(8443);
