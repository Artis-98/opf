import { hostname, networkInterfaces } from "node:os";
import { request, type IncomingMessage, type ServerResponse } from "node:http";
import { request as secureRequest } from "node:https";
import { isIP } from "node:net";
import { existsSync, readFileSync, writeFileSync, mkdirSync, renameSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import type { Snapshot, SnapshotUpdate, PlateJob } from "../core/types";
import type { FarmConnectionConfig, FarmConnectionInfo, FoundFarm, Result } from "../preload/api";
import { neighbourAddresses } from "./discover";

export function farmAddress(value: string): string {
  const url = new URL(value.includes("://") ? value : `http://${value}`);
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const parts = host.split(".").map(Number);
  const privateV4 = isIP(host) === 4 && (parts[0] === 10 || parts[0] === 127 || (parts[0] === 192 && parts[1] === 168) || (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31));
  const privateV6 = isIP(host) === 6 && (host === "::1" || /^f[cd]/i.test(host));
  if (!["http:", "https:"].includes(url.protocol) || (!privateV4 && !privateV6) || url.username || url.password || url.search || url.hash || url.pathname !== "/") {
    throw new Error("Use the main farm's local IP address, for example http://192.168.1.49:7878.");
  }
  return url.origin;
}

/** What a farm tells anyone on the network who asks (GET /api/v1/hello), so other PCs can find it. Nothing secret. */
export function farmHello(mode: FarmConnectionConfig["mode"]) {
  // transfer-files: takes a copied farm file by file (0.2.12), with no size limit.
  return { opf: true, mode, name: hostname(), kind: process.env.OPF_HA_ENABLED === "1" ? "home-assistant" : "pc", features: ["transfer-files"] };
}

/**
 * Shared OPF farms on this PC's networks: every neighbour's OPF port is asked at once, a few seconds in all.
 * Only a shared farm listens on the network; a farm used on its own PC, or connected to another, does not.
 */
export async function findFarms(port = 7878, addresses = neighbourAddresses(), timeoutMs = 1200): Promise<FoundFarm[]> {
  const found: FoundFarm[] = [];
  const probe = async (ip: string) => {
    try {
      const r = await fetch(`http://${ip}:${port}/api/v1/hello`, { signal: AbortSignal.timeout(timeoutMs), redirect: "error" });
      const text = await r.text();
      if (r.ok) {
        const h = JSON.parse(text) as { opf?: unknown; mode?: unknown; name?: unknown; kind?: unknown };
        if (h.opf === true && h.mode === "host") {
          found.push({ address: `http://${ip}:${port}`, name: typeof h.name === "string" ? h.name.slice(0, 60) : null, kind: h.kind === "home-assistant" ? "home-assistant" : "pc" });
        }
      } else if (r.status === 401 && text.includes("OPF")) {
        // A shared farm from before 0.2.10: it asks for its access code even here.
        found.push({ address: `http://${ip}:${port}`, name: null, kind: null });
      }
    } catch { /* nothing there */ }
  };
  for (let i = 0; i < addresses.length; i += 128) await Promise.all(addresses.slice(i, i + 128).map(probe));
  return found.sort((a, b) => a.address.localeCompare(b.address, undefined, { numeric: true }));
}

export function readFarmConnection(dir: string): FarmConnectionConfig {
  const path = join(dir, "network.json");
  if (!existsSync(path)) return { mode: "local", address: "", token: "" };
  // Never silently fall back to controlling local printers when saved client settings are damaged.
  try {
    const value = JSON.parse(readFileSync(path, "utf8")) as FarmConnectionConfig;
    if (!["local", "host", "client"].includes(value.mode)) throw new Error("Invalid connection mode");
    if (value.mode === "client") value.address = farmAddress(value.address);
    return value;
  } catch {
    return { mode: "client", address: "", token: "" };
  }
}

export function connectionInfo(config: FarmConnectionConfig, port: number, token: string, localPrinters: number, runtimeId: string): FarmConnectionInfo {
  const addresses = Object.values(networkInterfaces()).flatMap(entries => (entries ?? []).filter(i => i.family === "IPv4" && !i.internal).map(i => `http://${i.address}:${port}`));
  return { ...config, token: config.mode === "client" ? config.token : token, addresses, localPrinters, runtimeId };
}

export function saveFarmConnection(dir: string, config: FarmConnectionConfig) {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "network.json");
  writeFileSync(path + ".tmp", JSON.stringify(config, null, 2), { mode: 0o600 });
  renameSync(path + ".tmp", path);
}

export class RemoteFarm {
  private cached: Snapshot;
  private timer: ReturnType<typeof setInterval> | null = null;
  private polling = false;
  private stopped = false;
  constructor(readonly config: FarmConnectionConfig, empty: Snapshot, private changed: (snapshot: Snapshot) => void) {
    this.cached = { ...empty, data: { ...empty.data, printers: [], queues: {}, current: {}, history: [], inbox: [] }, live: {}, connection: { mode: "client", address: config.address, connected: false, error: "Connecting to the shared farm…" } };
  }
  async fetch(path: string, init: RequestInit = {}) {
    const response = await fetch(this.config.address + path, { ...init, headers: { ...init.headers, Authorization: `Bearer ${this.config.token}` }, redirect: "error", signal: init.signal ?? AbortSignal.timeout(30_000) });
    if (!response.ok) {
      const detail = await response.json().catch(() => null) as { error?: string } | null;
      throw new Error(response.status === 401 ? "The farm access code was refused. Check the code on the main farm." : detail?.error || `The shared farm answered ${response.status}.`);
    }
    return response;
  }
  /** The main farm's snapshot; with `rev` (the version this PC has) it leaves out the saved farm if that is unchanged. */
  async check(rev = ""): Promise<SnapshotUpdate> {
    const query = rev ? `?rev=${encodeURIComponent(rev)}` : "";
    const result = await (await this.fetch("/api/v1/ui/snapshot" + query, { signal: AbortSignal.timeout(rev ? 15_000 : 5000) })).json() as SnapshotUpdate;
    if (!(result?.data?.printers || (rev && result?.rev === rev)) || result.connection?.mode !== "host") throw new Error("Turn on Share this farm on the main farm first. A connection to another client is not supported.");
    return result;
  }
  snapshot() { return structuredClone(this.cached); }
  start() { void this.poll(); this.timer = setInterval(() => void this.poll(), 2000); }
  stop() { this.stopped = true; if (this.timer) clearInterval(this.timer); }
  /** Asks every 2 s, but the farm itself (megabytes with history pictures) only comes when it changed, and the
   *  windows hear only of real changes, plus every 30 s for Timeline's predictions, as on the main farm. */
  private async poll() {
    if (this.polling || this.stopped) return;
    this.polling = true;
    let changed = false;
    try {
      const update = await this.check(this.cached.connection?.connected ? this.cached.rev ?? "" : "");
      const fresh = !!update.data;
      // A printer's report time changes with every report, even when nothing on screen does.
      const shown = (live: Snapshot["live"]) => JSON.stringify(live, (key, value) => key === "updatedAt" ? undefined : value);
      changed = fresh || !this.cached.connection?.connected || shown(update.live) !== shown(this.cached.live) || Date.now() - this.lastSent >= 30_000;
      this.cached = { ...update, data: update.data ?? this.cached.data, connection: { mode: "client", address: this.config.address, connected: true } };
    } catch (e) {
      const error = `Cannot reach the shared farm. ${(e as Error).message}`;
      changed = this.cached.connection?.connected !== false || this.cached.connection.error !== error;
      this.cached.connection = { mode: "client", address: this.config.address, connected: false, error };
      this.cached.live = Object.fromEntries(Object.entries(this.cached.live).map(([id, live]) => [id, { ...live, status: "offline", error: "Shared farm connection lost. This schedule is not live." }]));
    } finally { this.polling = false; }
    if (changed && !this.stopped) { this.lastSent = Date.now(); this.changed(this.snapshot()); }
  }
  private lastSent = 0;
  async act(name: string, args: unknown[]): Promise<Result<unknown>> {
    try {
      if (name === "enqueue" && (args[1] as PlateJob)?.file) {
        const [printer, job] = args as [string, PlateJob];
        const body = new FormData();
        body.set("printer", printer); body.set("name", job.name); body.set("plate", String(job.plate ?? 1));
        body.set("file", new Blob([await readFile(job.file!)]), basename(job.file!));
        if (job.project) body.set("project", new Blob([await readFile(job.project)]), basename(job.project));
        const result = await (await this.fetch("/api/v1/ui/plates", { method: "POST", body })).json() as Result<{ job: PlateJob }>;
        return result.ok ? { ok: true, value: result.value.job.id } : result;
      }
      return await (await this.fetch("/api/v1/ui/act", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name, args }) })).json() as Result<unknown>;
    } catch (e) { return { ok: false, error: `${(e as Error).message} Check the shared queue before retrying a print command.` }; }
  }
  /** Stream native slicer uploads and project downloads without buffering them or changing their paths. */
  proxy(req: IncomingMessage, res: ServerResponse) {
    if (req.headers["x-opf-forwarded"]) { res.writeHead(409); res.end("A farm client cannot host another client."); return; }
    const path = new URL(req.url ?? "/", "http://localhost");
    const target = new URL(this.config.address);
    target.pathname = path.pathname; target.search = path.search;
    target.searchParams.delete("token");
    const headers: import("node:http").OutgoingHttpHeaders = { ...req.headers, host: target.host, authorization: `Bearer ${this.config.token}`, "x-opf-forwarded": "1" };
    delete headers["x-api-key"]; delete headers.cookie;
    const outgoing = (target.protocol === "https:" ? secureRequest : request)(target, { method: req.method, headers, timeout: 120_000 }, incoming => {
      res.writeHead(incoming.statusCode ?? 502, incoming.headers);
      incoming.pipe(res);
    });
    outgoing.on("timeout", () => outgoing.destroy(new Error("Shared farm request timed out")));
    outgoing.on("error", () => { if (!res.headersSent) res.writeHead(502, { "Content-Type": "application/json" }); res.end(JSON.stringify({ ok: false, error: "Shared farm connection lost. Check the queue before retrying." })); });
    res.on("close", () => outgoing.destroy());
    req.pipe(outgoing);
  }
}
