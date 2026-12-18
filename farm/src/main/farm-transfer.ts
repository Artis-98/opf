import { existsSync, readFileSync, mkdirSync, writeFileSync, rmSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { randomUUID } from "node:crypto";
import { strToU8, strFromU8, zipSync, unzipSync } from "fflate";
import type { FarmData, PlateJob } from "../core/types";

export const MAX_TRANSFER = 256 * 1024 * 1024;
const jobs = (data: FarmData): PlateJob[] => [...Object.values(data.current).filter((j): j is PlateJob => !!j), ...Object.values(data.queues).flat(), ...data.history.map(h => h.job)];

/**
 * The whole farm in one archive: every waiting plate and every plate on a printer with its files, always.
 * Past prints keep their names, pictures and times; their files come along newest first while the archive stays
 * under `limit` (the server holds it in memory: Home Assistant may be a Raspberry Pi). Older ones stay on this PC.
 */
export function exportFarm(data: FarmData, limit = MAX_TRANSFER): Uint8Array {
  const copy = structuredClone(data);
  const files: Record<string, Uint8Array> = {};
  const paths: Record<string, string> = {};
  // The farm itself (history pictures can be megabytes) goes in the same archive.
  let total = Buffer.byteLength(JSON.stringify(copy)) + 1_000_000;
  const add = (path: string, size: number) => {
    const entry = `files/${Object.keys(paths).length}-${basename(path).replace(/[^A-Za-z0-9._-]/g, "_")}`;
    paths[path] = entry; files[entry] = readFileSync(path); total += size;
  };
  const working = [...Object.values(copy.current).filter((j): j is PlateJob => !!j), ...Object.values(copy.queues).flat()];
  for (const job of working) for (const key of ["file", "project"] as const) {
    const path = job[key];
    if (!path || paths[path]) continue;
    if (!existsSync(path)) throw new Error(`Cannot copy ${job.name}: its ${key} is missing. Your local farm has not been changed.`);
    const size = statSync(path).size;
    if (total + size > limit) throw new Error(`The waiting plates' files are over ${Math.round(limit / 1048576)} MB. Connect without copying, or send some plates to the server after connecting.`);
    add(path, size);
  }
  for (const { job } of copy.history) for (const key of ["file", "project"] as const) {
    const path = job[key];
    if (!path || paths[path]) continue;
    const size = existsSync(path) ? statSync(path).size : Infinity;
    if (total + size <= limit) add(path, size);
    else if (key === "file") job.file = null;
    else delete job.project;
  }
  files["farm.json"] = strToU8(JSON.stringify({ data: copy, paths }));
  return zipSync(files, { level: 0 });
}

export function importFarm(archive: Uint8Array, current: FarmData, uploads: string): { data: FarmData; cleanup(): void } {
  if (current.printers.length || Object.values(current.queues).some(q => q.length) || Object.values(current.current).some(Boolean) || current.inbox.length) throw new Error("The shared farm already has work or printers. Copying is allowed only into an empty farm.");
  if (archive.length > MAX_TRANSFER + 5_000_000) throw new Error("Farm transfer is too large.");
  let expanded = 0;
  const contents = unzipSync(archive, { filter: file => {
    expanded += file.originalSize;
    if (expanded > MAX_TRANSFER + 5_000_000 || !(file.name === "farm.json" || /^files\/[0-9]+-[A-Za-z0-9._-]+$/.test(file.name))) throw new Error("Invalid farm archive.");
    return true;
  } });
  const manifest = JSON.parse(strFromU8(contents["farm.json"] ?? new Uint8Array())) as { data: FarmData; paths: Record<string, string> };
  const data = manifest.data;
  if (data?.version !== 1 || !Array.isArray(data.printers) || !Array.isArray(data.shelves) || !Array.isArray(data.history) || !data.settings || !data.queues || !data.current || !Array.isArray(data.inbox) || !manifest.paths) throw new Error("Invalid farm data.");
  const dir = join(uploads, `farm-${randomUUID()}`);
  mkdirSync(dir, { recursive: true });
  const cleanup = () => rmSync(dir, { recursive: true, force: true });
  try {
    const mapped = new Map<string, string>();
    for (const job of jobs(data)) for (const key of ["file", "project"] as const) {
      const original = job[key];
      if (!original) continue;
      const entry = manifest.paths[original];
      if (!entry || !/^files\/[0-9]+-[A-Za-z0-9._-]+$/.test(entry) || !contents[entry]) throw new Error("A queued file is missing from the farm transfer.");
      if (!mapped.has(original)) { const path = join(dir, basename(entry)); writeFileSync(path, contents[entry]); mapped.set(original, path); }
      job[key] = mapped.get(original)!;
    }
    data.settings.api = { ...current.settings.api, enabled: true };
    data.settings.slicerPath = null;
    for (const printer of data.printers) printer.slicing = null;
    return { data, cleanup };
  } catch (e) { cleanup(); throw e; }
}
