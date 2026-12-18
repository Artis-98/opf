// Klipper printers through Moonraker, the web API Mainsail and Fluidd use (port 7125 on the printer's address):
// Voron, Creality K1 with Moonraker, Snapmaker U1 and the rest. OPF asks for the printer's state every 2 seconds
// and starts a plate by uploading its G-code with print=true. An API key is only needed where Moonraker asks for one.

import { randomUUID } from "node:crypto";
import { emptyLive, type Emit, type PrinterDriver, type StartOptions } from "../../core/driver";
import type { LiveState, PlateJob, PrinterConfig, PrinterStatus } from "../../core/types";
import { gcodeOf, postWithProgress } from "./anycubic";

export const MOONRAKER_PORT = 7125;
const OBJECTS = "print_stats&virtual_sdcard&display_status&extruder&heater_bed&webhooks";

interface Query {
  print_stats?: { state?: string; filename?: string; print_duration?: number; message?: string; info?: { current_layer?: number | null; total_layer?: number | null } };
  virtual_sdcard?: { progress?: number };
  display_status?: { progress?: number };
  extruder?: { temperature?: number; target?: number };
  heater_bed?: { temperature?: number; target?: number };
  webhooks?: { state?: string; state_message?: string };
}

const STATES: Record<string, PrinterStatus> = { standby: "idle", printing: "printing", paused: "paused", complete: "finished", cancelled: "stopped", error: "error" };

/** What a Moonraker status answer means for the farm. */
export function liveFromMoonraker(q: Query): Partial<LiveState> {
  const ps = q.print_stats ?? {};
  const klipper = q.webhooks?.state ?? "ready";
  const status: PrinterStatus = klipper === "shutdown" || klipper === "error" ? "error" : klipper === "startup" ? "offline" : STATES[ps.state ?? "standby"] ?? "idle";
  const progress = Math.min(1, Math.max(0, q.virtual_sdcard?.progress ?? q.display_status?.progress ?? 0));
  const spent = ps.print_duration ?? 0;
  const running = status === "printing" || status === "paused";
  return {
    status,
    jobName: ps.filename ? ps.filename.replace(/^.*\//, "").replace(/\.gcode$/i, "") : null,
    progress,
    // Moonraker gives the time spent; what is left is estimated from the progress so far.
    remainingSec: running && progress > 0.01 ? Math.round((spent * (1 - progress)) / progress) : null,
    layer: ps.info?.current_layer ?? null,
    totalLayers: ps.info?.total_layer ?? null,
    nozzle: { current: Math.round(q.extruder?.temperature ?? 0), target: Math.round(q.extruder?.target ?? 0) },
    bed: { current: Math.round(q.heater_bed?.temperature ?? 0), target: Math.round(q.heater_bed?.target ?? 0) },
    // Klipper does not know what is on the spool: the plate prints from whatever is loaded.
    ams: [],
    external: { unit: -1, slot: 0, color: null, material: null, remainPct: null },
    error: status === "error" ? (q.webhooks?.state_message || ps.message || "Klipper reports an error.") : null,
  };
}

/** Moonraker's upload form: the G-code, into its gcodes folder, printed as soon as it arrives. */
export function moonrakerUploadForm(name: string, gcode: Uint8Array): { body: Buffer; type: string } {
  const boundary = `----opf${randomUUID().replace(/-/g, "")}`;
  const field = (n: string, v: string) => `--${boundary}\r\nContent-Disposition: form-data; name="${n}"\r\n\r\n${v}\r\n`;
  const body = Buffer.concat([
    Buffer.from(field("root", "gcodes") + field("print", "true")),
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: application/octet-stream\r\n\r\n`),
    Buffer.from(gcode),
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  return { body, type: `multipart/form-data; boundary=${boundary}` };
}

export class MoonrakerDriver implements PrinterDriver {
  private timer: ReturnType<typeof setInterval> | null = null;
  private live: LiveState = emptyLive();
  private polling = false;

  constructor(private cfg: PrinterConfig, private emit: Emit) {}

  private get base() { return `http://${this.cfg.host}:${MOONRAKER_PORT}`; }
  private headers(): Record<string, string> { return this.cfg.apiKey ? { "X-Api-Key": this.cfg.apiKey } : {}; }

  private async call(path: string, method = "GET") {
    const r = await fetch(this.base + path, { method, headers: this.headers(), signal: AbortSignal.timeout(8000) });
    if (r.status === 401 || r.status === 403) throw new Error("Moonraker refused OPF: add its API key in the printer's settings in OPF.");
    if (!r.ok) throw new Error(`Moonraker answered ${r.status}`);
    return r.json() as Promise<{ result?: { status?: Query } }>;
  }

  connect() {
    if (!this.cfg.host) {
      this.emit({ ...emptyLive(), error: "Add the printer's IP address." });
      return;
    }
    const poll = async () => {
      if (this.polling) return;
      this.polling = true;
      try {
        const answer = await this.call(`/printer/objects/query?${OBJECTS}`);
        this.live = { ...this.live, ...liveFromMoonraker(answer.result?.status ?? {}) };
        this.emit(this.live);
      } catch (e) {
        this.live = { ...this.live, status: "offline", error: (e as Error).name === "TimeoutError" || (e as Error).message === "fetch failed" ? "Cannot reach Moonraker on the printer." : (e as Error).message };
        this.emit(this.live);
      } finally { this.polling = false; }
    };
    void poll();
    this.timer = setInterval(() => void poll(), 2000);
  }

  disconnect() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async start(job: PlateJob, opts: StartOptions = {}) {
    if (!job.file) throw new Error("Slice this plate before sending it.");
    if (this.live.status === "offline") throw new Error(`${this.cfg.name} is not connected.`);
    if (["printing", "preparing", "paused"].includes(this.live.status)) throw new Error(`${this.cfg.name} is busy.`);
    const gcode = await gcodeOf(job.file, job.plate ?? 1);
    const name = `${job.name.replace(/[^A-Za-z0-9_.-]+/g, "_").slice(0, 40)}-${job.id}.gcode`.replace(/^[_.-]+/, "");
    const form = moonrakerUploadForm(name, gcode);
    try {
      const r = await postWithProgress(`${this.base}/server/files/upload`, form.body, { "Content-Type": form.type, ...this.headers() }, opts.onProgress);
      if (r.status < 200 || r.status > 299) throw new Error(r.status === 401 || r.status === 403 ? "Moonraker refused OPF: add its API key" : `HTTP ${r.status}`);
    } catch (e) {
      throw new Error(`Could not send ${job.name} to ${this.cfg.name}: ${(e as Error).message}`);
    }
  }

  async pause() { await this.call("/printer/print/pause", "POST"); }
  async resume() { await this.call("/printer/print/resume", "POST"); }
  async stop() { await this.call("/printer/print/cancel", "POST"); }
}
