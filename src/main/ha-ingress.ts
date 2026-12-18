import { createServer, request, type IncomingMessage, type ServerResponse, type OutgoingHttpHeaders } from "node:http";
import { stopApi } from "./api";

/** Headers alone cannot authenticate ingress: only Supervisor's documented gateway may connect. */
export function isSupervisor(req: Pick<IncomingMessage, "socket">) {
  return ["172.30.32.2", "::ffff:172.30.32.2"].includes(req.socket.remoteAddress ?? "");
}

export function ingressHandler(farmPort: number, token: string) {
  return (req: IncomingMessage, res: ServerResponse) => {
    if (!isSupervisor(req)) { res.writeHead(403); res.end("Open OPF through Home Assistant."); return; }
    const url = new URL(req.url ?? "/", "http://localhost");
    // These controls belong to the desktop computer, and network info contains its access code.
    if (["/api/v1/ui/network", "/api/v1/ui/restart", "/api/v1/ui/farm-transfer", "/api/v1/ui/farm-transfer/file"].includes(url.pathname)) {
      res.writeHead(403); res.end("Configure the server in Home Assistant's app settings."); return;
    }
    url.searchParams.delete("token");
    const headers: OutgoingHttpHeaders = { ...req.headers, host: `127.0.0.1:${farmPort}`, authorization: `Bearer ${token}` };
    delete headers.cookie;
    delete headers["x-api-key"];
    delete headers["x-opf-forwarded"];
    const upstream = request({ host: "127.0.0.1", port: farmPort, path: url.pathname + url.search, method: req.method, headers }, incoming => {
      res.writeHead(incoming.statusCode ?? 502, { ...incoming.headers, "Cache-Control": "no-store" });
      incoming.pipe(res);
    });
    upstream.on("error", () => { if (!res.headersSent) res.writeHead(502); res.end("OPF is starting. Please try again."); });
    res.on("close", () => upstream.destroy());
    req.pipe(upstream);
  };
}

/** `bind` is the app's address Supervisor connects to: on the host network, its gateway side, not the LAN. */
export function startIngress(port: number, farmPort: number, token: string, bind = "0.0.0.0") {
  const server = createServer(ingressHandler(farmPort, token));
  server.on("error", e => console.error("Home Assistant ingress:", e.message));
  server.listen(port, bind);
  return () => stopApi(server);
}
