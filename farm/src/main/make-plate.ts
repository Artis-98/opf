// POST /api/v1/plates/make: model files in, a sliced plate in a printer's queue out.
//
// For AI agents and scripts: send STL (or OBJ, 3MF) files with how many copies of each, and optionally the
// printer and the material. OPF picks the printer when none is named, checks the parts fit its bed, arranges
// the copies and slices with OPF Slicer on this PC, then queues the plate the way Send to farm does (with the
// project, so Edit in the Farm tab opens it in Prepare). On a PC connected to a shared farm the plate is sliced
// here and queued on the shared farm.
//
// Profiles: a printer's own slicing profiles when it has them on this PC, otherwise OPF Slicer's own for its
// model, flattened into resources/profiles by scripts/flatten-profiles.cjs (0.20 mm standard, 0.4 nozzle).

import { execFile } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { bestPrinter } from "../core/assign";
import type { FarmData, LiveState, PrinterConfig } from "../core/types";
import { readPlateFile } from "./plate-file";

export interface ModelFile {
  /** The name it was sent with, e.g. "bracket.stl". */
  name: string;
  /** Where it was saved on this PC. */
  path: string;
  copies: number;
}

export interface MakeRequest {
  files: ModelFile[];
  /** The plate's name in the queue; without one it is named after the first part. */
  name: string | null;
  /** A printer's id or name, or a model ("Bambu Lab A1 mini"); OPF picks one without it. */
  printer: string | null;
  /** PLA, PETG, ...; the printer's default (PLA) without it. */
  material: string | null;
}

export interface MadePlate {
  job: { id: string; name: string };
  printer: { id: string; name: string; model: string };
  minutes: number;
  grams: number;
  material: string;
  copies: number;
  /** The plate's picture, as a data: URL. */
  thumbnail: string | null;
}

/** A refusal with a reason a person or an agent can act on. `fitsOn` lists printers that would take the parts. */
export class MakeError extends Error {
  constructor(readonly code: "bad_request" | "no_printer" | "does_not_fit" | "too_many" | "no_profile" | "no_slicer" | "slice_failed",
    message: string, readonly status = 400, readonly fitsOn?: { id: string; name: string; model: string }[]) {
    super(message);
  }
}

export interface Profile {
  machine: Record<string, unknown> | string;
  process: Record<string, unknown> | string;
  filament: Record<string, unknown> | string;
  material: string;
  /** Bed width, depth and height in mm. */
  bed: { w: number; d: number; h: number };
}

export interface SliceJob {
  dir: string;
  inputs: string[];
  profile: Profile;
}

export interface MakeDeps {
  view(): { data: FarmData; live: Record<string, LiveState> };
  /** OPF Slicer (or OrcaSlicer) on this PC, or null. */
  slicerPath(): string | null;
  profilesDir: string;
  workDir: string;
  /** Slices the inputs on one plate; returns the sliced .gcode.3mf and the project .3mf. Real slicer when left out. */
  slice?(job: SliceJob, slicer: string): Promise<{ file: string; project: string }>;
  /** Puts a sliced plate in a printer's queue, with its project. */
  queue(plate: { file: string; project: string; name: string; printer: string }): Promise<{ id: string; name: string }>;
}

type Box = { w: number; d: number; h: number };

/** The size of a model file's part, in mm, or null when OPF cannot read it here (3MF: the slicer checks). */
export function modelSize(path: string): Box | null {
  const lower = path.toLowerCase();
  const buf = readFileSync(path);
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  const add = (x: number, y: number, z: number) => {
    if (x < min[0]) min[0] = x; if (y < min[1]) min[1] = y; if (z < min[2]) min[2] = z;
    if (x > max[0]) max[0] = x; if (y > max[1]) max[1] = y; if (z > max[2]) max[2] = z;
  };
  if (lower.endsWith(".stl")) {
    const n = buf.length >= 84 ? buf.readUInt32LE(80) : -1;
    if (n >= 0 && buf.length === 84 + n * 50) {
      for (let i = 0; i < n; i++) for (let v = 0; v < 3; v++) {
        const o = 84 + i * 50 + 12 + v * 12;
        add(buf.readFloatLE(o), buf.readFloatLE(o + 4), buf.readFloatLE(o + 8));
      }
    } else {
      const re = /vertex\s+(\S+)\s+(\S+)\s+(\S+)/g;
      for (let m; (m = re.exec(buf.toString("latin1")));) add(+m[1], +m[2], +m[3]);
    }
  } else if (lower.endsWith(".obj")) {
    const re = /^v\s+(\S+)\s+(\S+)\s+(\S+)/gm;
    for (let m; (m = re.exec(buf.toString("latin1")));) add(+m[1], +m[2], +m[3]);
  } else return null;
  if (!Number.isFinite(min[0])) throw new MakeError("bad_request", `${path.split(/[\\/]/).pop()} has no triangles OPF can read.`);
  return { w: max[0] - min[0], d: max[1] - min[1], h: max[2] - min[2] };
}

function bedOf(machine: Record<string, unknown>): Box {
  const pts = ((machine.printable_area as string[] | undefined) ?? []).map((s) => s.split("x").map(Number));
  const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
  return {
    w: pts.length ? Math.max(...xs) - Math.min(...xs) : 0,
    d: pts.length ? Math.max(...ys) - Math.min(...ys) : 0,
    h: Number(machine.printable_height ?? 0),
  };
}

const MODEL_FILE = (model: string) => `${model.replace(/[^A-Za-z0-9 ._-]/g, "_")}.json`;

/** The profiles a printer slices with, or a MakeError saying why there are none. */
export function profileFor(printer: PrinterConfig, material: string | null, profilesDir: string): Profile {
  const bundledPath = join(profilesDir, MODEL_FILE(printer.model ?? ""));
  const bundled = existsSync(bundledPath)
    ? JSON.parse(readFileSync(bundledPath, "utf8")) as { machine: Record<string, unknown>; process: Record<string, unknown>; filament: string; filaments: Record<string, Record<string, unknown>> }
    : null;
  const s = printer.slicing;
  if (s?.machine && s.process && s.filaments?.length && [s.machine, s.process, s.filaments[0]].every((f) => existsSync(f))) {
    // The printer's own profiles, as set in its settings. The bed comes from its machine file, or its model's.
    let machine: Record<string, unknown> = {};
    try { machine = JSON.parse(readFileSync(s.machine, "utf8")); } catch { /* not JSON: use the model's */ }
    const bed = machine.printable_area ? bedOf(machine) : bundled ? bedOf(bundled.machine) : { w: 0, d: 0, h: 0 };
    return { machine: s.machine, process: s.process, filament: s.filaments[0], material: material?.toUpperCase() ?? "", bed };
  }
  if (!bundled) {
    throw new MakeError("no_profile", `OPF has no slicing profile for ${printer.name} (${printer.model || "model not set"}). Set its slicing profiles in the printer's settings, or slice the plate in OPF Slicer's Prepare tab.`, 422);
  }
  const want = (material ?? bundled.filament).trim().toUpperCase();
  const filament = bundled.filaments[want];
  if (!filament) {
    throw new MakeError("no_profile", `OPF has no ${want} profile for the ${printer.model}. It has ${Object.keys(bundled.filaments).join(", ")}.`, 422);
  }
  return { machine: bundled.machine, process: bundled.process, filament, material: want, bed: bedOf(bundled.machine) };
}

/** Why the parts do not go on this bed, or null when they do. Gaps between copies are counted. */
export function fitProblem(parts: { name: string; size: Box | null; copies: number }[], bed: Box, printerName: string): MakeError | null {
  if (!bed.w || !bed.d) return null;
  const GAP = 6;
  let area = 0;
  for (const p of parts) {
    if (!p.size) continue;
    const { w, d, h } = p.size;
    const flat = (w <= bed.w && d <= bed.d) || (d <= bed.w && w <= bed.d);
    if (!flat || (bed.h && h > bed.h)) {
      return new MakeError("does_not_fit", `${p.name} (${w.toFixed(0)} x ${d.toFixed(0)} x ${h.toFixed(0)} mm) does not fit on ${printerName}'s bed (${bed.w} x ${bed.d} x ${bed.h} mm).`, 422);
    }
    area += Math.min((w + GAP) * (d + GAP), bed.w * bed.d) * p.copies;
  }
  if (area > bed.w * bed.d) {
    const one = parts.find((p) => p.size)!;
    const grid = (w: number, d: number) => Math.floor((bed.w + GAP) / (w + GAP)) * Math.floor((bed.d + GAP) / (d + GAP));
    const most = Math.max(1, grid(one.size!.w, one.size!.d), grid(one.size!.d, one.size!.w));
    const hint = parts.filter((p) => p.size).length === 1 ? ` About ${most} fit on one plate.` : "";
    return new MakeError("too_many", `That many copies do not fit on one plate on ${printerName}.${hint} Make two plates, or fewer copies.`, 422);
  }
  return null;
}

/** The printer asked for: by id, then name, then model (the best of that model). */
function findAsked(asked: string, data: FarmData, live: Record<string, LiveState>): PrinterConfig[] {
  const a = asked.trim().toLowerCase();
  const byId = data.printers.filter((p) => p.id.toLowerCase() === a);
  if (byId.length) return byId;
  const byName = data.printers.filter((p) => p.name.trim().toLowerCase() === a);
  if (byName.length) return byName;
  const byModel = data.printers.filter((p) => (p.model ?? "").toLowerCase() === a || (p.model ?? "").toLowerCase().replace(/^bambu lab |^anycubic /, "") === a.replace(/^bambu lab |^anycubic /, ""));
  void live;
  return byModel;
}

let running: Promise<unknown> = Promise.resolve();

/** Arranges, slices and queues one plate. One at a time: the slicer is heavy. */
export function makePlate(req: MakeRequest, deps: MakeDeps): Promise<MadePlate> {
  const next = running.then(() => make(req, deps), () => make(req, deps));
  running = next.catch(() => {});
  return next;
}

async function make(req: MakeRequest, deps: MakeDeps): Promise<MadePlate> {
  if (!req.files.length) throw new MakeError("bad_request", "Send at least one model file (STL, OBJ or 3MF) in the field \"file\".");
  const { data, live } = deps.view();
  if (!data.printers.length) throw new MakeError("no_printer", "OPF has no printers yet. Add one in the Farm tab.", 409);
  const parts = req.files.map((f) => ({ name: f.name, size: modelSize(f.path), copies: f.copies }));

  // Who could take it: a profile for the material, and a bed the parts fit on.
  const check = (p: PrinterConfig) => {
    try {
      const profile = profileFor(p, req.material, deps.profilesDir);
      return { printer: p, profile, problem: fitProblem(parts, profile.bed, p.name) };
    } catch (e) {
      if (e instanceof MakeError) return { printer: p, profile: null, problem: e };
      throw e;
    }
  };
  const all = data.printers.map(check);
  const fitsOn = all.filter((c) => !c.problem).map((c) => ({ id: c.printer.id, name: c.printer.name, model: c.printer.model }));

  let chosen: (typeof all)[number] | undefined;
  if (req.printer) {
    const asked = findAsked(req.printer, data, live);
    if (!asked.length) {
      throw new MakeError("no_printer", `OPF has no printer called "${req.printer}". It has ${data.printers.map((p) => `${p.name} (${p.model})`).join(", ")}.`, 404, fitsOn);
    }
    const ok = all.filter((c) => asked.includes(c.printer) && !c.problem);
    if (!ok.length) {
      const why = all.find((c) => c.printer === asked[0])!.problem!;
      const others = fitsOn.filter((f) => !asked.some((p) => p.id === f.id));
      const hint = others.length ? ` It would go on ${others.map((f) => f.name).join(", ")}.` : "";
      throw new MakeError(why.code, why.message + hint, why.status, others);
    }
    const pick = ok.length === 1 ? ok[0].printer.id : bestPrinter({ ...data, printers: ok.map((c) => c.printer) }, live, { filaments: [] }) ?? ok[0].printer.id;
    chosen = ok.find((c) => c.printer.id === pick);
  } else {
    const ok = all.filter((c) => !c.problem);
    if (!ok.length) {
      const why = all[0].problem!;
      throw new MakeError(why.code, all.length === 1 ? why.message : `No printer in OPF can take this plate. ${all.map((c) => c.problem!.message).join(" ")}`, why.status, []);
    }
    const pick = bestPrinter({ ...data, printers: ok.map((c) => c.printer) }, live, { filaments: [] });
    if (!pick) throw new MakeError("no_printer", `The printers this plate fits (${ok.map((c) => c.printer.name).join(", ")}) are offline. Name one to queue it anyway.`, 409, fitsOn);
    chosen = ok.find((c) => c.printer.id === pick);
  }
  const printer = chosen!.printer, profile = chosen!.profile!;

  const slicer = deps.slicerPath();
  if (!slicer) throw new MakeError("no_slicer", "OPF Slicer is not on this computer, so OPF cannot slice here. Ask OPF on the PC that has OPF Slicer.", 501);

  const dir = join(deps.workDir, `make-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`);
  mkdirSync(dir, { recursive: true });
  const inputs: string[] = [];
  req.files.forEach((f, i) => {
    const ext = (/\.(stl|obj|3mf)$/i.exec(f.name)?.[0] ?? ".stl").toLowerCase();
    const base = f.name.replace(/\.(stl|obj|3mf|step|stp)$/i, "").replace(/[^A-Za-z0-9._ -]+/g, "_").slice(0, 50) || `part${i + 1}`;
    for (let c = 0; c < f.copies; c++) {
      const p = join(dir, f.copies > 1 ? `${base} ${c + 1}${ext}` : `${base}${ext}`);
      copyFileSync(f.path, p);
      inputs.push(p);
    }
  });
  const copies = req.files.reduce((n, f) => n + f.copies, 0);
  const first = req.files[0].name.replace(/\.(stl|obj|3mf)$/i, "");
  const name = req.name?.trim() || (copies > 1 ? `${first} x${copies}` : first);
  const slice = deps.slice ?? sliceWithCli;
  let info, job;
  try {
    const { file, project } = await slice({ dir, inputs, profile }, slicer);
    info = await readPlateFile(file, 1);
    job = await deps.queue({ file, project, name, printer: printer.id });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  return {
    job, printer: { id: printer.id, name: printer.name, model: printer.model },
    minutes: info.minutes, grams: info.grams, material: profile.material, copies, thumbnail: info.thumbnail,
  };
}

const CLI_ERRORS: Record<number, string> = {
  [-21]: "The slicer could not arrange the parts on one plate: they do not fit together. Make two plates, or fewer copies.",
  [-50]: "No part is inside the printer's bed: they are too big for it.",
  [-52]: "A part sticks out of the printer's bed.",
  [-51]: "The slicer found the plate cannot be printed with these settings.",
  [-5]: "The slicer did not accept this printer's profiles.",
  [-6]: "The slicer could not read a model file.",
};

function runSlicer(exe: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(exe, args, { timeout: 10 * 60_000, maxBuffer: 64 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
      if (!err) return resolve();
      const raw = typeof err.code === "number" ? err.code : NaN;
      const code = raw > 0x7fffffff ? raw - 0x100000000 : raw;
      const fit = code === -21 || code === -50 || code === -52;
      const last = `${stdout}${stderr}`.split(/\r?\n/).filter((l) => /error|can not|cannot|failed/i.test(l)).pop()?.trim();
      reject(new MakeError(fit ? "does_not_fit" : "slice_failed", CLI_ERRORS[code] ?? `The slicer stopped (${Number.isNaN(code) ? err.message : code})${last ? `: ${last}` : "."}`, fit ? 422 : 500));
    });
  });
}

/** Slices with OPF Slicer's command line: arranged and sliced plate, then the same arrangement as a project. */
async function sliceWithCli(job: SliceJob, exe: string): Promise<{ file: string; project: string }> {
  const asFile = (what: string, v: Record<string, unknown> | string) => {
    if (typeof v === "string") return v;
    const p = join(job.dir, `${what}.json`);
    writeFileSync(p, JSON.stringify(v));
    return p;
  };
  const m = asFile("machine", job.profile.machine), p = asFile("process", job.profile.process), f = asFile("filament", job.profile.filament);
  const data = join(job.dir, "slicer-data");
  mkdirSync(data, { recursive: true });
  const common = ["--datadir", data, "--arrange", "1", "--load-settings", `${m};${p}`, "--load-filaments", f, "--outputdir", job.dir];
  await runSlicer(exe, ["--slice", "0", ...common, "--export-3mf", "plate.gcode.3mf", ...job.inputs]);
  await runSlicer(exe, [...common, "--export-3mf", "project.3mf", ...job.inputs]);
  return { file: join(job.dir, "plate.gcode.3mf"), project: join(job.dir, "project.3mf") };
}

/** OPF's flattened profiles (resources/profiles): the build puts this code in out/main or out/main/chunks. */
export function bundledProfiles(): string {
  for (const up of [["..", ".."], ["..", "..", ".."]]) {
    const dir = join(__dirname, ...up, "resources", "profiles");
    if (existsSync(dir)) return dir;
  }
  return join(__dirname, "..", "..", "resources", "profiles");
}

/** OPF Slicer on this PC: where it said it is (slicer.json in OPF's settings folder), or next to the installed farm. */
export function findOpfSlicer(dataDir: string, configured: string | null): string | null {
  try {
    const { exe } = JSON.parse(readFileSync(join(dataDir, "slicer.json"), "utf8")) as { exe?: unknown };
    if (typeof exe === "string" && existsSync(exe)) return exe;
  } catch { /* not written yet */ }
  const beside = join(process.execPath, "..", "..", "OPF.exe");
  if (existsSync(beside)) return beside;
  if (configured && existsSync(configured) && /orca|opf/i.test(configured)) return configured;
  for (const p of ["C:\\Program Files\\OPF\\OPF.exe", "C:\\Program Files\\OrcaSlicer\\orca-slicer.exe"]) if (existsSync(p)) return p;
  return null;
}
