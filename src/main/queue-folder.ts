// A queue folder on this PC: orders dropped in a folder (for example the Google Drive folder print.iiteg.com
// fills) are offered for the Inbox, where the operator picks which to bring in. Every folder holding model files is
// one order. An `order.json` beside the files says more (all optional):
//
//   { "ref": "IITEG-1042", "name": "Brackets for Jānis", "notes": "Matte if possible", "due": "2026-12-24",
//     "files": [{ "name": "bracket.stl", "qty": 4, "material": "PETG", "color": "#202224" }] }
//
// Without it, each file is one part, quantity 1, and any .txt note in the folder is shown as the order's notes.
// Nothing is moved or changed in the folder. Which orders were brought in is kept per PC, so none comes in twice.

import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { basename, join, relative } from "node:path";

const MODEL = /\.(stl|3mf|step|stp|obj)$/i;
/** Files still being written by Google Drive, a browser or an editor. */
const PARTIAL = /(\.tmp|\.part|\.partial|\.crdownload|\.download|\.drivedownload)$|^~\$|^\./i;
/** A file changed this recently may still be syncing: the order waits. */
const SETTLE_MS = 15_000;

export interface FolderPart { path: string; name: string; qty: number; material: string | null; color: string | null }
export interface FolderOrder {
  /** Stable across restarts: from the folder's place inside the queue folder. */
  id: string;
  folder: string;
  name: string;
  ref: string | null;
  notes: string | null;
  due: string | null;
  parts: FolderPart[];
  /** Brought into the Inbox from this PC before. */
  imported: boolean;
  /** Every file finished syncing. */
  ready: boolean;
}

interface Saved { folder: string | null; imported: string[] }

const file = (dataDir: string) => join(dataDir, "queue-folder.json");

export function readQueueFolder(dataDir: string): Saved {
  try {
    const s = JSON.parse(readFileSync(file(dataDir), "utf8")) as Partial<Saved>;
    return { folder: typeof s.folder === "string" && s.folder ? s.folder : null, imported: Array.isArray(s.imported) ? s.imported.filter((x) => typeof x === "string") : [] };
  } catch {
    return { folder: null, imported: [] };
  }
}

export function saveQueueFolder(dataDir: string, saved: Saved) {
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(file(dataDir), JSON.stringify(saved, null, 2));
}

function str(v: unknown, max = 200): string | null {
  return typeof v === "string" && v.trim() ? v.trim().slice(0, max) : null;
}

/** "#RRGGBB" from what an order says, or null. */
function colour(v: unknown): string | null {
  const s = str(v, 20);
  return s && /^#?[0-9a-f]{6}$/i.test(s) ? `#${s.replace("#", "").toUpperCase()}` : null;
}

/** One folder's order, or null when it holds no model files. */
function readOrder(root: string, dir: string, names: string[], imported: Set<string>, now: number): FolderOrder | null {
  const models = names.filter((n) => MODEL.test(n) && !PARTIAL.test(n) && !/\.gcode\.3mf$/i.test(n));
  if (!models.length) return null;
  let meta: Record<string, unknown> = {};
  if (names.includes("order.json")) {
    try { meta = JSON.parse(readFileSync(join(dir, "order.json"), "utf8")) as Record<string, unknown>; } catch { /* unreadable: no extras */ }
  }
  const described = new Map<string, Record<string, unknown>>();
  if (Array.isArray(meta.files)) for (const f of meta.files as Record<string, unknown>[]) if (typeof f?.name === "string") described.set(f.name.toLowerCase(), f);
  const parts = models.map((n) => {
    const d = described.get(n.toLowerCase()) ?? {};
    const qty = Number(d.qty);
    return { path: join(dir, n), name: n.replace(/\.[^.]+$/, ""), qty: Number.isInteger(qty) && qty > 0 && qty < 1000 ? qty : 1, material: str(d.material, 40), color: colour(d.color) };
  });
  const txt = names.find((n) => /\.txt$/i.test(n));
  let notes = str(meta.notes, 2000);
  if (!notes && txt) try { notes = str(readFileSync(join(dir, txt), "utf8"), 2000); } catch { /* none */ }
  const rel = relative(root, dir) || basename(dir);
  const id = `qf-${createHash("sha1").update(rel.toLowerCase()).digest("hex").slice(0, 12)}`;
  const newest = Math.max(...names.map((n) => { try { return statSync(join(dir, n)).mtimeMs; } catch { return now; } }));
  const ready = now - newest >= SETTLE_MS && !names.some((n) => PARTIAL.test(n) && !n.startsWith("."));
  return { id, folder: dir, name: str(meta.name) ?? rel.replace(/[\\/]+/g, " · "), ref: str(meta.ref, 60), notes, due: str(meta.due, 30), parts, imported: imported.has(id), ready };
}

/** The orders in a queue folder: every folder holding model files, three levels deep (Customer/Order/files). */
export function scanQueueFolder(root: string, imported: string[] = [], now = Date.now()): FolderOrder[] {
  if (!existsSync(root)) throw new Error("The queue folder is not there. Check the drive is connected and syncing.");
  const seen = new Set(imported);
  const orders: FolderOrder[] = [];
  const walk = (dir: string, depth: number) => {
    let entries: import("node:fs").Dirent[];
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    const files = entries.filter((e) => e.isFile()).map((e) => e.name);
    // Model files lying loose in the queue folder itself: each its own order.
    if (dir === root) {
      for (const n of files) {
        const o = readOrder(root, dir, [n], seen, now);
        if (o) orders.push({ ...o, id: `qf-${createHash("sha1").update(n.toLowerCase()).digest("hex").slice(0, 12)}`, name: n.replace(/\.[^.]+$/, ""), notes: null });
      }
    } else {
      const o = readOrder(root, dir, files, seen, now);
      if (o) orders.push(o);
    }
    if (depth < 3) for (const e of entries) if (e.isDirectory() && !e.name.startsWith(".")) walk(join(dir, e.name), depth + 1);
  };
  walk(root, 0);
  // Already brought-in ones last; the newest folders first among the rest.
  return orders.sort((a, b) => Number(a.imported) - Number(b.imported) || b.folder.localeCompare(a.folder));
}
