import { describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scanQueueFolder } from "./queue-folder";
import { startHost } from "./host";
import { emptyFarm } from "../core/farm";

const later = Date.now() + 60_000;

function driveFolder() {
  const root = mkdtempSync(join(tmpdir(), "opf-queue-"));
  const order = join(root, "Customer-Janis", "IITEG-1042");
  mkdirSync(order, { recursive: true });
  writeFileSync(join(order, "bracket.stl"), "solid a\nendsolid a\n");
  writeFileSync(join(order, "lid.3mf"), "PK");
  writeFileSync(join(order, "order.json"), JSON.stringify({ ref: "IITEG-1042", name: "Brackets for Jānis", notes: "Matte", due: "2026-12-24",
    files: [{ name: "bracket.stl", qty: 4, material: "PETG", color: "202224" }] }));
  const plain = join(root, "Customer-Anna", "Order 7");
  mkdirSync(plain, { recursive: true });
  writeFileSync(join(plain, "gear.step"), "ISO-10303");
  writeFileSync(join(plain, "info.txt"), "Two of these, red");
  writeFileSync(join(root, "loose.stl"), "solid b\nendsolid b\n");
  const syncing = join(root, "Customer-Ivo", "Order 9");
  mkdirSync(syncing, { recursive: true });
  writeFileSync(join(syncing, "part.stl"), "solid c");
  writeFileSync(join(syncing, "big.stl.tmp.drivedownload"), "");
  return { root, order, plain };
}

describe("queue folder", () => {
  it("finds orders with what order.json and notes say, and waits for files still syncing", () => {
    const { root } = driveFolder();
    const orders = scanQueueFolder(root, [], later);
    const janis = orders.find((o) => o.ref === "IITEG-1042")!;
    expect(janis).toMatchObject({ name: "Brackets for Jānis", notes: "Matte", due: "2026-12-24", ready: true, imported: false });
    expect(janis.parts.map((p) => [p.name, p.qty, p.material, p.color])).toEqual([["bracket", 4, "PETG", "#202224"], ["lid", 1, null, null]]);
    const anna = orders.find((o) => o.name.includes("Order 7"))!;
    expect(anna.notes).toBe("Two of these, red");
    expect(orders.find((o) => o.name === "loose")?.parts).toHaveLength(1);
    expect(orders.find((o) => o.name.includes("Order 9"))?.ready).toBe(false);
    // Just written: not ready until it has settled.
    expect(scanQueueFolder(root, [], Date.now()).find((o) => o.ref === "IITEG-1042")?.ready).toBe(false);
    // The same ids on the next look, and brought-in orders are marked.
    const again = scanQueueFolder(root, [janis.id], later);
    expect(again.find((o) => o.ref === "IITEG-1042")).toMatchObject({ id: janis.id, imported: true });
  });

  it("brings the picked orders into the Inbox once, with their files", async () => {
    const { root, order } = driveFolder();
    const old = (Date.now() - 120_000) / 1000;
    for (const f of ["bracket.stl", "lid.3mf", "order.json"]) utimesSync(join(order, f), old, old);
    const dataDir = mkdtempSync(join(tmpdir(), "opf-queue-farm-"));
    const data = emptyFarm(); data.settings.api = { enabled: true, port: 0, token: "t" };
    writeFileSync(join(dataDir, "farm.json"), JSON.stringify(data));
    const host = startHost({ dataDir, uiRoot: null, host: "127.0.0.1", factory: () => ({ connect() {}, disconnect() {}, async start() {}, async pause() {}, async resume() {}, async stop() {} }) });
    try {
      let base = "";
      for (let i = 0; i < 50 && !base; i++) { const a = host.connection.info().addresses[0]; if (a && !a.endsWith(":0")) base = `http://127.0.0.1:${new URL(a).port}`; else await new Promise((r) => setTimeout(r, 20)); }
      const post = async (p: string, body: unknown) => (await fetch(base + "/api/v1/ui/local/" + p, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })).json() as Promise<{ ok: boolean; value: unknown }>;
      await post("queue-folder", { folder: root });
      const q = await (await fetch(base + "/api/v1/ui/local/queue-folder")).json() as { orders: { id: string; ref: string | null; ready: boolean }[] };
      const janis = q.orders.find((o) => o.ref === "IITEG-1042")!;
      expect(janis.ready).toBe(true);
      expect((await post("queue-folder/import", { ids: [janis.id] })).value).toBe(2);
      const inbox = host.snapshot().data.inbox;
      expect(inbox.map((i) => [i.name, i.qty, i.ref, i.material])).toEqual([["Brackets for Jānis · bracket", 4, "IITEG-1042", "PETG"], ["Brackets for Jānis · lid", 1, "IITEG-1042", null]]);
      expect(inbox[0].localFile).toBe(join(order, "bracket.stl"));
      // Once only, also after a restart: the PC remembers what it brought in.
      expect((await post("queue-folder/import", { ids: [janis.id] })).value).toBe(0);
      expect(host.snapshot().data.inbox).toHaveLength(2);
    } finally { host.shutdown(); }
  });
});
