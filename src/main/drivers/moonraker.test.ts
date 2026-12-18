import { afterEach, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zipSync, strToU8 } from "fflate";
import { MoonrakerDriver, liveFromMoonraker } from "./moonraker";
import { moonrakerFromInfo } from "../discover";
import type { LiveState, PlateJob } from "../../core/types";

describe("Klipper printers through Moonraker", () => {
  it("reads the printer's state", () => {
    const printing = liveFromMoonraker({
      print_stats: { state: "printing", filename: "jobs/Bracket-j1.gcode", print_duration: 600, info: { current_layer: 12, total_layer: 80 } },
      virtual_sdcard: { progress: 0.25 }, extruder: { temperature: 219.6, target: 220 }, heater_bed: { temperature: 60.2, target: 60 }, webhooks: { state: "ready" },
    });
    expect(printing).toMatchObject({ status: "printing", jobName: "Bracket-j1", progress: 0.25, remainingSec: 1800, layer: 12, totalLayers: 80, nozzle: { current: 220, target: 220 }, bed: { current: 60, target: 60 } });
    expect(liveFromMoonraker({ print_stats: { state: "standby" }, webhooks: { state: "ready" } }).status).toBe("idle");
    expect(liveFromMoonraker({ print_stats: { state: "complete" } }).status).toBe("finished");
    expect(liveFromMoonraker({ print_stats: { state: "cancelled" } }).status).toBe("stopped");
    expect(liveFromMoonraker({ webhooks: { state: "shutdown", state_message: "MCU 'mcu' shutdown: Timer too close" } })).toMatchObject({ status: "error", error: "MCU 'mcu' shutdown: Timer too close" });
  });

  it("recognises Moonraker when searching the network", () => {
    expect(moonrakerFromInfo("192.168.1.80", { result: { state: "ready", hostname: "snapmaker-u1", software_version: "v0.12.0" } }))
      .toEqual({ driver: "moonraker", host: "192.168.1.80", name: "snapmaker-u1", model: "Snapmaker U1" });
    expect(moonrakerFromInfo("192.168.1.81", { result: { state: "ready", hostname: "voron", software_version: "v0.12.0" } })?.model).toBeNull();
    expect(moonrakerFromInfo("192.168.1.82", { hello: "world" })).toBeNull();
  });

  let server: Server | null = null;
  afterEach(() => server?.close());

  it("reads, starts, pauses and stops a printer over its API, with its API key", async () => {
    const seen: { path: string; key?: string; body?: string }[] = [];
    let state = "standby";
    server = createServer(async (req, res) => {
      let body = ""; for await (const c of req) body += c;
      seen.push({ path: req.url!, key: req.headers["x-api-key"] as string | undefined, body });
      if (req.url!.startsWith("/printer/objects/query")) { res.end(JSON.stringify({ result: { status: { print_stats: { state }, webhooks: { state: "ready" } } } })); return; }
      if (req.url === "/server/files/upload") { state = "printing"; res.end(JSON.stringify({ result: { item: { path: "x.gcode" }, print_started: true } })); return; }
      res.end(JSON.stringify({ result: "ok" }));
    }).listen(7125, "127.0.0.1");
    await new Promise((r) => server!.once("listening", r));
    const lives: Partial<LiveState>[] = [];
    const d = new MoonrakerDriver({ id: "p", name: "Voron", model: "Voron 2.4 350", driver: "moonraker", host: "127.0.0.1", apiKey: "secret" }, (l) => lives.push(l));
    d.connect();
    await new Promise((r) => setTimeout(r, 300));
    expect(lives.at(-1)?.status).toBe("idle");
    const dir = mkdtempSync(join(tmpdir(), "opf-moonraker-"));
    const file = join(dir, "plate.gcode.3mf");
    writeFileSync(file, zipSync({ "Metadata/plate_1.gcode": strToU8("G28\nG1 X10\n") }));
    const job: PlateJob = { id: "j1", name: "Bracket", ref: null, createdAt: 0, minutes: 10, grams: 2, filaments: [], file, thumbnail: null, source: "estimate" };
    let sent = 0;
    await d.start(job, { onProgress: (f) => (sent = f) });
    const upload = seen.find((s) => s.path === "/server/files/upload")!;
    expect(upload.key).toBe("secret");
    expect(upload.body).toContain('name="print"\r\n\r\ntrue');
    expect(upload.body).toContain('filename="Bracket-j1.gcode"');
    expect(upload.body).toContain("G28\nG1 X10");
    expect(sent).toBe(1);
    await d.pause(); await d.resume(); await d.stop();
    expect(seen.map((s) => s.path)).toEqual(expect.arrayContaining(["/printer/print/pause", "/printer/print/resume", "/printer/print/cancel"]));
    d.disconnect();
  });
});
