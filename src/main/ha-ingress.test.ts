import { afterEach, describe, expect, it } from "vitest";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { Readable, Writable } from "node:stream";
import { ingressHandler, isSupervisor } from "./ha-ingress";
import { stopApi } from "./api";

let server: Server | null = null;
afterEach(() => stopApi(server));
function ingress(path: string, remote = "172.30.32.2", headers = {}) {
  return new Promise<{ status: number; body: string }>(resolve => {
    const req = Readable.from([]) as unknown as IncomingMessage;
    Object.assign(req, { url: path, method: "GET", headers, socket: { remoteAddress: remote } });
    let status = 0, body = "";
    const res = new Writable({ write(chunk, _encoding, done) { body += chunk.toString(); done(); } }) as unknown as ServerResponse;
    res.writeHead = ((code: number) => { status = code; return res; }) as typeof res.writeHead;
    res.on("finish", () => resolve({ status, body }));
    ingressHandler((server?.address() as { port: number })?.port ?? 1, "server-access-code")(req, res);
  });
}
describe("Home Assistant ingress gateway", () => {
  it("trusts the actual Supervisor source, never spoofed headers or other private addresses", async () => {
    expect(isSupervisor({ socket: { remoteAddress: "::ffff:172.30.32.2" } } as IncomingMessage)).toBe(true);
    const r = await ingress("/api/v1/ui/snapshot", "192.168.1.49", { "x-forwarded-for": "172.30.32.2", "x-ingress-path": "/api/hassio_ingress/fake" });
    expect(r.status).toBe(403);
  });
  it("streams authenticated API requests and strips user-supplied tokens and cookies", async () => {
    let received: IncomingMessage | undefined;
    server = createServer((req, res) => { received = req; res.writeHead(200, { "Content-Type": "application/json" }); res.end('{"farm":"shared"}'); });
    await new Promise<void>(r => server!.listen(0, "127.0.0.1", r));
    const result = await ingress("/api/v1/ui/snapshot?token=wrong", "172.30.32.2", { cookie: "ha-session=private", authorization: "Bearer user", "x-api-key": "wrong" });
    expect(result).toEqual({ status: 200, body: '{"farm":"shared"}' });
    expect(received!.headers.authorization).toBe("Bearer server-access-code");
    expect(received!.headers.cookie).toBeUndefined();
    expect(received!.url).toBe("/api/v1/ui/snapshot");
  });
  it("does not expose this computer's connection code or allow server migration through ingress", async () => {
    for (const path of ["network", "restart", "farm-transfer"]) expect((await ingress(`/api/v1/ui/${path}`)).status).toBe(403);
  });
});
