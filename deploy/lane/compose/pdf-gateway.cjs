// The renderer is on a private network shared only with this verifier.
const { createServer, request } = require("node:http");
const { createHmac, timingSafeEqual } = require("node:crypto");
function gateway(secret, hostname = "pdf_katex", port = 3001) {
	if (!secret) throw Error("PDF_HMAC_SECRET required");
	const used = new Map();

	function valid(req, body) {
		const {
			"x-timestamp": ts,
			"x-nonce": nonce,
			"x-signature": sig,
		} = req.headers;
		const now = Math.floor(Date.now() / 1000);
		if (
			!/^\d{10}$/.test(ts) ||
			Math.abs(now - Number(ts)) > 60 ||
			!/^[a-f0-9-]{36}$/.test(nonce) ||
			!/^[a-f0-9]{64}$/.test(sig)
		)
			return false;
		const mac = createHmac("sha256", secret)
			.update([req.method, req.url, ts, nonce, ""].join("\n"))
			.update(body)
			.digest();
		if (!timingSafeEqual(mac, Buffer.from(sig, "hex"))) return false;
		for (const [key, expiry] of used) if (expiry < now) used.delete(key);
		if (used.has(nonce) || used.size >= 10000) return false;
		used.set(nonce, Number(ts) + 60);
		return true;
	}

	return createServer(async (req, res) => {
		const chunks = [];
		let size = 0;
		try {
			for await (const chunk of req) {
				size += chunk.length;
				if (size > 204800) return res.writeHead(413).end();
				chunks.push(chunk);
			}
		} catch {
			return res.destroy();
		}
		const body = Buffer.concat(chunks);
		if (!valid(req, body)) return res.writeHead(401).end();
		const headers = { "content-length": body.length };
		for (const name of [
			"authorization",
			"content-type",
			"accept",
			"idempotency-key",
			"x-request-id",
		])
			if (req.headers[name]) headers[name] = req.headers[name];
		const upstream = request(
			{ hostname, port, method: req.method, path: req.url, headers },
			(response) => {
				res.writeHead(response.statusCode, response.headers);
				response.on("error", () => res.destroy()).pipe(res);
			},
		);
		upstream.on("error", () => res.writeHead(502).end());
		res.on("close", () => upstream.destroy());
		upstream.end(body);
	});
}
module.exports = gateway;
if (require.main === module) gateway(process.env.PDF_HMAC_SECRET).listen(3001);
