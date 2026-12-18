import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zipSync, strToU8 } from "fflate";
import { emptyFarm } from "../core/farm";
import type { FarmData, PlateJob, Snapshot } from "../core/types";
import type { FarmConnectionInfo } from "../preload/api";
import { startHost, type Host } from "./host";
import { RemoteFarm, farmAddress, findFarms, readFarmConnection, saveFarmConnection } from "./farm-network";
import { createServer, type Server } from "node:http";
import { exportFarm, importFarm } from "./farm-transfer";

const dirs: string[] = [], hosts: Host[] = [];
const dir = () => { const p = mkdtempSync(join(tmpdir(), "opf-network-")); dirs.push(p); return p; };
afterEach(() => { hosts.splice(0).forEach(h => h.shutdown()); dirs.splice(0).forEach(p => rmSync(p, { recursive: true, force: true })); });
const job = (): PlateJob => ({ id: "j", name: "bracket", file: null, ref: "order-1", createdAt: 0, minutes: 30, grams: 5, filaments: [], thumbnail: null, source: "estimate" });
async function setup(mode: "local" | "host" | "client", address = "", token = "test-access-code", existing?: FarmData) {
  const dataDir = dir(); const data = existing ?? emptyFarm();
  data.settings.api = { enabled: true, port: 0, token };
  writeFileSync(join(dataDir, "farm.json"), JSON.stringify(data));
  saveFarmConnection(dataDir, { mode, address, token });
  let connects = 0;
  const host = startHost({ dataDir, uiRoot: null, host: "127.0.0.1", onConnectionChange: () => {}, factory: () => ({ connect() { connects++; }, disconnect() {}, async start() {}, async pause() {}, async resume() {}, async stop() {} }) });
  hosts.push(host);
  for (let i = 0; i < 50 && host.connection.info().addresses.every(a => new URL(a).port === "0"); i++) await new Promise(r => setTimeout(r, 10));
  const port = new URL(host.connection.info().addresses[0]).port;
  return { host, dataDir, url: `http://127.0.0.1:${port}`, connects: () => connects };
}
async function until(test: () => boolean) {
  for (let i = 0; i < 100; i++) { if (test()) return; await new Promise(r => setTimeout(r, 50)); }
  throw new Error("Shared farm did not update");
}

describe("shared farm connections", () => {
  it("keeps sharing settings across starts and fails closed for damaged client configuration", () => {
    const root = dir();
    expect(readFarmConnection(root).mode).toBe("local");
    saveFarmConnection(root, { mode: "host", address: "", token: "" });
    expect(readFarmConnection(root).mode).toBe("host");
    writeFileSync(join(root, "network.json"), "broken");
    expect(readFarmConnection(root).mode).toBe("client");
    expect(() => farmAddress("https://example.com")).toThrow();
    expect(() => farmAddress("http://192.168.1.1/?token=secret")).toThrow();
    expect(farmAddress("192.168.1.49:7878")).toBe("http://192.168.1.49:7878");
  });
  it("shares queue edits across two PCs, without connecting their saved local printers", async () => {
    const main = await setup("host");
    const id = main.host.farm.addPrinter({ name: "Mirdza", model: "A1", driver: "simulator" });
    const saved = main.host.farm.snapshot().data;
    const a = await setup("client", main.url, "test-access-code", structuredClone(saved));
    const b = await setup("client", main.url);
    expect(a.connects()).toBe(0);
    await until(() => !!a.host.snapshot().connection?.connected && !!b.host.snapshot().connection?.connected);
    const response = await fetch(a.url + "/api/v1/ui/act", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: "enqueue", args: [id, job()] }) });
    expect((await response.json() as { ok: boolean }).ok).toBe(true);
    await until(() => b.host.snapshot().data.queues[id]?.length === 1);
    expect(main.host.snapshot().data.queues[id][0].name).toBe("bracket");
    expect(b.host.snapshot().timeline?.printers[id][0].jobId).toBe("j");
    expect(b.host.snapshot().timeline?.timeZone).toBe(main.host.snapshot().timeline?.timeZone);
    expect(a.host.farm.snapshot().data.queues[id]).toHaveLength(0);
    expect((await (await fetch(a.url + "/api/v1/ui/network")).json() as FarmConnectionInfo).mode).toBe("client");
    expect(b.host.snapshot().connection?.mode).toBe("client");
  });
  it("rejects a wrong code, client chains and web origins trying to change this PC's connection", async () => {
    const main = await setup("host");
    const remote = new RemoteFarm({ mode: "client", address: main.url, token: "wrong" }, main.host.snapshot(), () => {});
    await expect(remote.check()).rejects.toThrow(/access code/);
    const client = await setup("client", main.url);
    await until(() => !!client.host.snapshot().connection?.connected);
    await expect(new RemoteFarm({ mode: "client", address: client.url, token: "test-access-code" }, main.host.snapshot(), () => {}).check()).rejects.toThrow(/Share this farm/);
    const r = await fetch(client.url + "/api/v1/ui/network", { method: "POST", headers: { Origin: "https://unrelated.example", "Content-Type": "application/json" }, body: JSON.stringify({ mode: "local" }) });
    expect(r.status).toBe(403);
  });
  it("keeps the previous schedule marked offline when its host disappears", async () => {
    const main = await setup("host");
    main.host.farm.addPrinter({ name: "Mirdza", model: "A1", driver: "simulator" });
    const client = await setup("client", main.url);
    await until(() => client.host.snapshot().data.printers.length === 1);
    main.host.shutdown(); hosts.splice(hosts.indexOf(main.host), 1);
    await until(() => client.host.snapshot().connection?.connected === false);
    expect(client.host.snapshot().data.printers[0].name).toBe("Mirdza");
    expect(Object.values(client.host.snapshot().live).every(l => l.status === "offline")).toBe(true);
  });
  it("streams a native slicer upload to the shared queue and downloads its editable project through the client", async () => {
    const main = await setup("host");
    const id = main.host.farm.addPrinter({ name: "Mirdza", model: "m", driver: "simulator" });
    const client = await setup("client", main.url);
    const sliced = zipSync({
      "Metadata/slice_info.config": strToU8('<config><plate><metadata key="index" value="1"/><metadata key="prediction" value="1800"/><metadata key="weight" value="5"/></plate></config>'),
      "Metadata/plate_1.gcode": strToU8("G28"),
    });
    const body = new FormData();
    body.set("printer", id); body.set("name", "Shared bracket");
    body.set("file", new Blob([new Uint8Array(sliced)]), "plate.gcode.3mf");
    body.set("project", new Blob(["editable project"]), "plate.3mf");
    const r = await fetch(client.url + "/api/v1/ui/plates", { method: "POST", body });
    expect(r.status).toBe(200);
    const result = await r.json() as { ok: boolean; value: { job: PlateJob } };
    expect(result.ok).toBe(true);
    const downloaded = await fetch(client.url + `/api/v1/ui/plates/${result.value.job.id}/project`);
    expect(await downloaded.text()).toBe("editable project");
    expect(main.host.snapshot().data.queues[id][0].name).toBe("Shared bracket");
    await until(() => client.host.snapshot().data.queues[id]?.length === 1);
    const abort = new AbortController();
    const events = await fetch(client.url + "/api/v1/ui/events", { signal: abort.signal });
    const first = await events.body!.getReader().read();
    expect(new TextDecoder().decode(first.value)).toContain("Shared bracket");
    abort.abort();
  });
});

describe("copying an existing farm to an empty server", () => {
  it("validates and copies the source before saving a persistent client connection", async () => {
    const destination = await setup("host");
    const source = await setup("host");
    const id = source.host.farm.addPrinter({ name: "Mirdza", model: "A1", driver: "simulator" });
    source.host.farm.enqueue(id, job());
    await expect(source.host.connection.configure({ mode: "client", address: destination.url, token: "wrong", copyFarm: true })).rejects.toThrow();
    expect(readFarmConnection(source.dataDir).mode).toBe("host");
    expect(destination.host.snapshot().data.printers).toHaveLength(0);
    await source.host.connection.configure({ mode: "client", address: destination.url, token: "test-access-code", copyFarm: true });
    expect(readFarmConnection(source.dataDir)).toMatchObject({ mode: "client", address: destination.url });
    expect(destination.host.snapshot().data.queues[id][0].name).toBe("bracket");
    expect(source.host.farm.snapshot().data.printers[0].name).toBe("Mirdza");
    await expect(source.host.connection.configure({ mode: "client", address: destination.url, token: "test-access-code", copyFarm: true })).rejects.toThrow(/already has work/);
  });
  it("copies queued project and gcode files and rewrites paths without changing source files or the server access code", () => {
    const source = emptyFarm(), target = emptyFarm();
    target.settings.api.token = "server-token";
    const path = join(dir(), "plate.gcode.3mf"), project = join(dir(), "plate.3mf");
    writeFileSync(path, "gcode"); writeFileSync(project, "project");
    source.queues.p = [{ ...job(), file: path, project }];
    const uploaded = importFarm(exportFarm(source), target, dir());
    expect(readFileSync(uploaded.data.queues.p[0].file!, "utf8")).toBe("gcode");
    expect(readFileSync(uploaded.data.queues.p[0].project!, "utf8")).toBe("project");
    expect(uploaded.data.settings.api.token).toBe("server-token");
    expect(existsSync(path)).toBe(true);
    expect(() => importFarm(exportFarm(source), uploaded.data, dir())).toThrow(/already has work/);
  });
  it("copies a PC's farm to a shared farm file by file, with every file whatever the size", async () => {
    const main = await setup("host");
    const d = dir(), file = (name: string, kb: number) => { const p = join(d, name); writeFileSync(p, Buffer.alloc(kb * 1024, name.length)); return p; };
    const farm = emptyFarm();
    farm.printers = [{ id: "p", name: "Mirdza", model: "A1", driver: "simulator" }];
    farm.queues.p = [{ ...job(), id: "q", file: file("queued.gcode.3mf", 400), project: file("queued.3mf", 200) }];
    farm.history = [
      { printerId: "p", endedAt: 2, outcome: "done", job: { ...job(), id: "h1", file: file("old.gcode.3mf", 600) } },
      { printerId: "p", endedAt: 1, outcome: "done", job: { ...job(), id: "h2", file: join(d, "deleted.gcode.3mf") } },
    ];
    const pc = await setup("local", "", "pc-token", farm);
    await pc.host.connection.configure({ mode: "client", address: main.url, token: "test-access-code", copyFarm: true });
    const copied = main.host.snapshot().data;
    expect(copied.printers.map(p => p.name)).toEqual(["Mirdza"]);
    expect(readFileSync(copied.queues.p[0].file!).length).toBe(400 * 1024);
    expect(readFileSync(copied.queues.p[0].project!).length).toBe(200 * 1024);
    expect(readFileSync(copied.history[0].job.file!).length).toBe(600 * 1024);
    expect(copied.history[1].job.file).toBeNull();
    expect(copied.settings.api.token).toBe("test-access-code");
    // Only into an empty farm: a second copy is refused, and the first stays.
    await expect(pc.host.connection.configure({ mode: "client", address: main.url, token: "test-access-code", copyFarm: true })).rejects.toThrow(/already has work/);
    expect(main.host.snapshot().data.queues.p).toHaveLength(1);
  });
  it("refuses missing queued files and archives with path traversal", () => {
    const data = emptyFarm(); data.queues.p = [{ ...job(), file: join(dir(), "missing.gcode") }];
    expect(() => exportFarm(data)).toThrow(/missing/);
    expect(() => importFarm(zipSync({ "../escape": strToU8("bad") }), emptyFarm(), dir())).toThrow(/Invalid farm archive/);
  });
  it("always copies the whole queue, and past prints' files newest first while they fit", () => {
    const d = dir(), file = (name: string, kb: number) => { const p = join(d, name); writeFileSync(p, Buffer.alloc(kb * 1024)); return p; };
    const data = emptyFarm();
    data.queues.p = [{ ...job(), id: "q", file: file("queued.gcode.3mf", 300) }];
    data.history = [
      { printerId: "p", endedAt: 2, outcome: "done", job: { ...job(), id: "new", file: file("new.gcode.3mf", 300) } },
      { printerId: "p", endedAt: 1, outcome: "done", job: { ...job(), id: "old", file: file("old.gcode.3mf", 300) } },
      { printerId: "p", endedAt: 0, outcome: "done", job: { ...job(), id: "gone", file: join(d, "deleted.gcode.3mf") } },
    ];
    const limit = 1_000_000 + 700 * 1024 + Buffer.byteLength(JSON.stringify(data));
    const copied = importFarm(exportFarm(data, limit), emptyFarm(), dir()).data;
    expect(existsSync(copied.queues.p[0].file!)).toBe(true);
    expect(existsSync(copied.history[0].job.file!)).toBe(true);
    expect(copied.history[1].job.file).toBeNull();
    expect(copied.history[2].job.file).toBeNull();
    expect(copied.history.map(h => h.job.id)).toEqual(["new", "old", "gone"]);
    expect(() => exportFarm(data, 1_000_000 + 100 * 1024 + Buffer.byteLength(JSON.stringify(data)))).toThrow(/waiting plates/);
  });
  it("imports through the authenticated host API and keeps PC-local controls off the shared proxy", async () => {
    const main = await setup("host"); const source = emptyFarm(); source.queues.p = [job()];
    const archive = exportFarm(source);
    const refused = await fetch(main.url + "/api/v1/ui/farm-transfer", { method: "POST", headers: { Authorization: "Bearer wrong" }, body: Buffer.from(archive) });
    expect(refused.status).toBe(403);
    const accepted = await fetch(main.url + "/api/v1/ui/farm-transfer", { method: "POST", headers: { Authorization: "Bearer test-access-code" }, body: Buffer.from(archive) });
    expect(accepted.status).toBe(200);
    expect(main.host.snapshot().data.queues.p[0].name).toBe("bracket");
    const client = await setup("client", main.url);
    const info = await (await fetch(client.url + "/api/v1/ui/network")).json() as FarmConnectionInfo;
    expect(info.mode).toBe("client");
    expect(info.address).toBe(main.url);
    const snapshot = await (await fetch(client.url + "/api/v1/ui/snapshot")).json() as Snapshot;
    expect(snapshot.connection?.mode).toBe("client");
    const updates = await fetch(client.url + "/api/v1/ui/update");
    expect(await updates.json()).toBeNull();
  });
  it("sends a connected PC the farm itself only when it changed", async () => {
    const main = await setup("host");
    const id = main.host.farm.addPrinter({ name: "Mirdza", model: "A1", driver: "simulator" });
    const auth = { headers: { Authorization: "Bearer test-access-code" } };
    const full = await (await fetch(main.url + "/api/v1/ui/snapshot", auth)).json() as Snapshot;
    expect(full.rev).toBeTruthy();
    const same = await (await fetch(`${main.url}/api/v1/ui/snapshot?rev=${full.rev}`, auth)).json() as Snapshot;
    expect(same.data).toBeUndefined();
    expect(same.rev).toBe(full.rev);
    expect(same.timeline?.printers[id]).toEqual([]);
    main.host.farm.enqueue(id, job());
    const changed = await (await fetch(`${main.url}/api/v1/ui/snapshot?rev=${full.rev}`, auth)).json() as Snapshot;
    expect(changed.rev).not.toBe(full.rev);
    expect(changed.data.queues[id][0].name).toBe("bracket");

    const client = await setup("client", main.url);
    await until(() => client.host.snapshot().data.queues[id]?.length === 1);
    let heard = 0;
    client.host.subscribe(() => heard++);
    await new Promise(r => setTimeout(r, 4500));
    expect(heard).toBe(0); // nothing changed: the windows are not sent the same farm again
    main.host.farm.dequeue(id, 0);
    await until(() => client.host.snapshot().data.queues[id]?.length === 0);
    expect(heard).toBeGreaterThan(0);
  }, 15_000);
  it("never replaces a shared farm with the demo", async () => {
    const main = await setup("host");
    main.host.farm.addPrinter({ name: "Mirdza", model: "A1", driver: "simulator" });
    const client = await setup("client", main.url);
    await until(() => !!client.host.snapshot().connection?.connected);
    for (const h of [main.host, client.host]) expect((await h.runAction("replaceData", [emptyFarm()])).ok).toBe(false);
    expect(main.host.snapshot().data.printers).toHaveLength(1);
  });
  it("finds shared farms on the network, also ones from before they said hello", async () => {
    const main = await setup("host");
    const port = Number(new URL(main.url).port);
    const [mine] = await findFarms(port, ["127.0.0.1"]);
    expect(mine).toMatchObject({ address: main.url, kind: "pc" });
    expect(mine.name).toBeTruthy();
    // A farm used on its own PC is not offered: it is not shared.
    const own = await setup("local");
    expect(await findFarms(Number(new URL(own.url).port), ["127.0.0.1"])).toEqual([]);
    const serve = (status: number, body: string) => new Promise<Server>(r => { const s = createServer((_q, res) => { res.writeHead(status); res.end(body); }).listen(0, "127.0.0.1", () => r(s)); });
    const old = await serve(401, JSON.stringify({ error: "Send Authorization: Bearer <token> from OPF's Settings." }));
    const other = await serve(401, "Unauthorized");
    try {
      expect(await findFarms((old.address() as { port: number }).port, ["127.0.0.1"])).toEqual([{ address: `http://127.0.0.1:${(old.address() as { port: number }).port}`, name: null, kind: null }]);
      expect(await findFarms((other.address() as { port: number }).port, ["127.0.0.1"])).toEqual([]);
    } finally { old.close(); other.close(); }
  });
});
