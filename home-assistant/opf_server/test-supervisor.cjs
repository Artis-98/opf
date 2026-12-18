// CI-only stand-in for Supervisor's gateway and Core API. Never included in the image.
const http = require("node:http");
const states = {}, notifications = [];
http.createServer(async (req, res) => {
  if (req.url.startsWith("/core/api/")) {
    if (req.headers.authorization !== "Bearer ci-supervisor-token") { res.writeHead(401); res.end(); return; }
    let body = ""; for await (const chunk of req) body += chunk;
    if (req.url.startsWith("/core/api/states/")) states[req.url] = JSON.parse(body || "null");
    if (req.url.startsWith("/core/api/services/")) notifications.push({ path: req.url, body: JSON.parse(body) });
    res.setHeader("Content-Type", "application/json"); res.end("[]"); return;
  }
  if (req.url === "/info") { res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify({ result: "ok", data: { timezone: "Europe/Riga" } })); return; }
  if (req.url === "/summary") { res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify({ states, notifications })); return; }
  const prefix = "/api/hassio_ingress/ci-test";
  if (!req.url.startsWith(prefix + "/")) { res.writeHead(404); res.end(); return; }
  const upstream = http.request({ host: "opf", port: 8099, path: req.url.slice(prefix.length), method: req.method,
    headers: { ...req.headers, "x-ingress-path": prefix } }, incoming => { res.writeHead(incoming.statusCode, incoming.headers); incoming.pipe(res); });
  upstream.on("error", () => { res.writeHead(502); res.end(); }); req.pipe(upstream);
}).listen(80, "0.0.0.0");
