import { existsSync, readFileSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { basename, join } from "node:path";
import { randomUUID } from "node:crypto";
import { strToU8, strFromU8, zipSync, unzipSync } from "fflate";
import type { FarmData, PlateJob } from "../core/types";

export const MAX_TRANSFER = 256 * 1024 * 1024;
const jobs = (data: FarmData): PlateJob[] => [...Object.values(data.current).filter((j): j is PlateJob => !!j), ...Object.values(data.queues).flat(), ...data.history.map(h => h.job)];

export function exportFarm(data: FarmData): Uint8Array {
  const copy = structuredClone(data);
  const files: Record<string, Uint8Array> = {};
  const paths: Record<string, string> = {};
  let total = 0;
  for (const job of jobs(copy)) for (const key of ["file", "project"] as const) {
    const path = job[key];
    if (!path || paths[path]) continue;
    if (!existsSync(path)) throw new Error(`Cannot copy ${job.name}: its ${key} is missing. Your local farm has not been changed.`);
    const content = readFileSync(path);
    total += content.length;
    if (total > MAX_TRANSFER) throw new Error("This farm's files exceed the 256 MB transfer limit. Connect without copying, or transfer a smaller queue first.");
    const entry = `files/${Object.keys(paths).length}-${basename(path).replace(/[^A-Za-z0-9._-]/g, "_")}`;
    paths[path] = entry; files[entry] = content;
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
