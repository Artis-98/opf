import { createWriteStream, existsSync, readFileSync, readdirSync, mkdirSync, renameSync, writeFileSync, rmSync, statSync } from "node:fs";
import { pipeline } from "node:stream/promises";
import { basename, join } from "node:path";
import { randomUUID } from "node:crypto";
import { strToU8, strFromU8, zipSync, unzipSync } from "fflate";
import type { FarmData, PlateJob } from "../core/types";

/** One archive (servers before 0.2.12 only): the server holds it in memory, and Home Assistant may be a Raspberry Pi. */
export const MAX_TRANSFER = 256 * 1024 * 1024;
const ENTRY = /^files\/[0-9]+-[A-Za-z0-9._-]+$/;
const jobs = (data: FarmData): PlateJob[] => [...Object.values(data.current).filter((j): j is PlateJob => !!j), ...Object.values(data.queues).flat(), ...data.history.map(h => h.job)];

/** The farm as it is sent: its data, and which transfer file stands for each of this PC's file paths. */
export interface FarmManifest {
  data: FarmData;
  paths: Record<string, string>;
}

/**
 * What copying this farm sends: the farm, and every file its plates use. Waiting plates and plates on a printer
 * must have their files. Past prints whose files were deleted keep their names, pictures and times.
 */
export function planFarmTransfer(data: FarmData): { manifest: FarmManifest; files: { entry: string; path: string; size: number }[] } {
  const copy = structuredClone(data);
  const paths: Record<string, string> = {};
  const files: { entry: string; path: string; size: number }[] = [];
  const add = (path: string) => {
    const entry = `files/${files.length}-${basename(path).replace(/[^A-Za-z0-9._-]/g, "_")}`;
    paths[path] = entry; files.push({ entry, path, size: statSync(path).size });
  };
  const working = [...Object.values(copy.current).filter((j): j is PlateJob => !!j), ...Object.values(copy.queues).flat()];
  for (const job of working) for (const key of ["file", "project"] as const) {
    const path = job[key];
    if (!path || paths[path]) continue;
    if (!existsSync(path)) throw new Error(`Cannot copy ${job.name}: its ${key} is missing. Your local farm has not been changed.`);
    add(path);
  }
  for (const { job } of copy.history) for (const key of ["file", "project"] as const) {
    const path = job[key];
    if (!path || paths[path]) continue;
    if (existsSync(path)) add(path);
    else if (key === "file") job.file = null;
    else delete job.project;
  }
  return { manifest: { data: copy, paths }, files };
}

/**
 * The whole farm in one archive, for a server from before 0.2.12. Every waiting plate and every plate on a
 * printer goes with its files; past prints' files come along newest first while the archive stays under `limit`.
 */
export function exportFarm(data: FarmData, limit = MAX_TRANSFER): Uint8Array {
  const { manifest, files } = planFarmTransfer(data);
  const working = new Set(jobs({ ...manifest.data, history: [] }).flatMap(j => [j.file, j.project]).filter(Boolean));
  const archive: Record<string, Uint8Array> = {};
  // The farm itself (history pictures can be megabytes) goes in the same archive.
  let total = Buffer.byteLength(JSON.stringify(manifest.data)) + 1_000_000;
  const dropped = new Set<string>();
  for (const f of files) {
    if (total + f.size > limit) {
      if (working.has(f.path)) throw new Error(`The waiting plates' files are over ${Math.round(limit / 1048576)} MB. Connect without copying, or send some plates to the server after connecting.`);
      dropped.add(f.path);
      continue;
    }
    archive[f.entry] = readFileSync(f.path); total += f.size;
  }
  for (const { job } of manifest.data.history) {
    if (job.file && dropped.has(job.file)) job.file = null;
    if (job.project && dropped.has(job.project)) delete job.project;
  }
  for (const path of dropped) delete manifest.paths[path];
  archive["farm.json"] = strToU8(JSON.stringify(manifest));
  return zipSync(archive, { level: 0 });
}

function assertEmpty(current: FarmData) {
  if (current.printers.length || Object.values(current.queues).some(q => q.length) || Object.values(current.current).some(Boolean) || current.inbox.length) throw new Error("The shared farm already has work or printers. Copying is allowed only into an empty farm.");
}

function checkManifest(manifest: FarmManifest) {
  const data = manifest?.data;
  if (data?.version !== 1 || !Array.isArray(data.printers) || !Array.isArray(data.shelves) || !Array.isArray(data.history) || !data.settings || !data.queues || !data.current || !Array.isArray(data.inbox) || !manifest.paths) throw new Error("Invalid farm data.");
}

/** Points every plate at its copied file in `dir` (`has` says whether the entry arrived), and makes the farm this server's. */
function placeFarm(manifest: FarmManifest, current: FarmData, dir: string, has: (entry: string) => boolean): FarmData {
  const data = manifest.data;
  for (const job of jobs(data)) for (const key of ["file", "project"] as const) {
    const original = job[key];
    if (!original) continue;
    const entry = manifest.paths[original];
    if (!entry || !ENTRY.test(entry) || !has(entry)) throw new Error("A queued file is missing from the farm transfer.");
    job[key] = join(dir, basename(entry));
  }
  data.settings.api = { ...current.settings.api, enabled: true };
  data.settings.slicerPath = null;
  for (const printer of data.printers) printer.slicing = null;
  return data;
}

/** A farm sent as one archive (by OPF before 0.2.12). */
export function importFarm(archive: Uint8Array, current: FarmData, uploads: string): { data: FarmData; cleanup(): void } {
  assertEmpty(current);
  if (archive.length > MAX_TRANSFER + 5_000_000) throw new Error("Farm transfer is too large.");
  let expanded = 0;
  const contents = unzipSync(archive, { filter: file => {
    expanded += file.originalSize;
    if (expanded > MAX_TRANSFER + 5_000_000 || !(file.name === "farm.json" || ENTRY.test(file.name))) throw new Error("Invalid farm archive.");
    return true;
  } });
  const manifest = JSON.parse(strFromU8(contents["farm.json"] ?? new Uint8Array())) as FarmManifest;
  checkManifest(manifest);
  const dir = join(uploads, `farm-${randomUUID()}`);
  mkdirSync(dir, { recursive: true });
  const cleanup = () => rmSync(dir, { recursive: true, force: true });
  try {
    const data = placeFarm(manifest, current, dir, entry => !!contents[entry]);
    for (const [entry, bytes] of Object.entries(contents)) if (entry !== "farm.json") writeFileSync(join(dir, basename(entry)), bytes);
    return { data, cleanup };
  } catch (e) { cleanup(); throw e; }
}

/** Where one transfer's files wait for its farm. */
function incoming(uploads: string, id: string): string {
  if (!/^[a-f0-9]{32}$/.test(id)) throw new Error("Invalid farm transfer.");
  return join(uploads, `incoming-${id}`);
}

/**
 * One file of a farm being copied here, streamed to disk: any size, and never all in memory. A new transfer
 * clears the files of one that did not finish.
 */
export async function receiveTransferFile(uploads: string, id: string, entry: string, body: AsyncIterable<Uint8Array>, current: FarmData): Promise<void> {
  assertEmpty(current);
  if (!ENTRY.test(entry)) throw new Error("Invalid farm file.");
  const dir = incoming(uploads, id);
  if (!existsSync(dir)) {
    mkdirSync(uploads, { recursive: true });
    for (const d of readdirSync(uploads)) if (d.startsWith("incoming-")) rmSync(join(uploads, d), { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
  }
  const target = join(dir, basename(entry));
  await pipeline(body, createWriteStream(target + ".part"));
  renameSync(target + ".part", target);
}

/** The farm itself, after all its files arrived with receiveTransferFile. */
export function importTransferredFarm(id: string, manifest: FarmManifest, current: FarmData, uploads: string): { data: FarmData; cleanup(): void } {
  assertEmpty(current);
  checkManifest(manifest);
  const from = incoming(uploads, id);
  const dir = join(uploads, `farm-${randomUUID()}`);
  const data = placeFarm(manifest, current, dir, entry => existsSync(join(from, basename(entry))));
  mkdirSync(uploads, { recursive: true });
  if (existsSync(from)) renameSync(from, dir);
  else mkdirSync(dir, { recursive: true });
  return { data, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}
