// OPF's local web server. One port (7878 by default) serves:
//
//   /                          the farm, as a web page (the same window as the app)
//   /api/v1/ui/...             what that page uses: snapshot, actions, live events;
//                              and OPF Slicer's plates/: send a sliced plate with its
//                              project, get a queued plate's project back to edit it
//   /api/v1/printers, /inbox   the API for other software (token required)
//   /api/version, /api/files/local
//                              enough of OctoPrint's API for a slicer to send a
//                              sliced plate. OrcaSlicer, Bambu Studio's
//                              "third-party print host" and PrusaSlicer can all
//                              use it.
//   /octo/<printer id>/...     the same, for one printer: a slicer set up with
//                              this address sends plates straight to that
//                              printer's queue, and shows that printer's page.
//
// From this computer no token is needed for the page and for slicers; from
// anywhere else send the token (Authorization: Bearer, X-Api-Key, or ?token=).
// The API for other software always needs it.

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createReadStream, createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync } from "node:fs";
import { extname, join, normalize, resolve, sep } from "node:path";
import busboy from "busboy";
import { schedulePrinter } from "../core/schedule";
import { bestPrinter, wrongPrinter } from "../core/assign";
import { newId, type FarmService } from "../core/farm";
import type { PlateJob, PrinterConfig } from "../core/types";
import type { Result } from "../preload/api";
import { readPlateFile } from "./plate-file";
import { discoverPrinters } from "./discover";
import type { Snapshot, SnapshotUpdate } from "../core/types";
import type { FarmConnectionInfo, FarmConnectionConfig } from "../preload/api";
import { findFarms, type RemoteFarm } from "./farm-network";
import { MAX_TRANSFER, type FarmManifest } from "./farm-transfer";
import { Cameras } from "./camera";
import type { Change, UpdateState } from "./updater";
import { MakeError, makePlate, type MakeDeps, type ModelFile } from "./make-plate";

export interface ServerOptions {
  /** 127.0.0.1 keeps OPF to this computer. */
  host?: string;
  /** The built window (out/renderer), served as the web page. */
  uiRoot?: string | null;
  /** Where sliced files sent by slicers are kept. */
  uploads: string;
  /** Runs a window action, with the app's side effects (saving settings, telling admin.iiteg). */
  act: (name: string, args: unknown[]) => Promise<Result<unknown>>;
  /** OPF's own updates, for the page when it is not in OPF's window (OPF Slicer's Farm tab). */
  updates?: UpdateHooks;
  snapshot?: () => Snapshot;
  /** `?rev=` on the snapshot: a connected PC that has this version of the farm gets only what changes often. */
  snapshotSince?: (rev: string) => SnapshotUpdate;
  subscribe?: (cb: (snapshot: Snapshot) => void) => () => void;
  remote?: RemoteFarm;
  network?: { info(): FarmConnectionInfo; configure(config: FarmConnectionConfig & { copyFarm?: boolean }): Promise<void> };
  importFarm?: (archive: Uint8Array) => void;
  /** Copying a farm here file by file: each file, then the farm (a shared farm that is still empty). */
  transfer?: { receive(id: string, entry: string, body: AsyncIterable<Uint8Array>): Promise<void>; finish(id: string, manifest: FarmManifest): void };
  /** This PC's queue folder (Inbox → Queue folder), and the native pieces only the desktop app has. */
  local?: {
    queueFolder(): { folder: string | null; orders: unknown[]; error?: string };
    setQueueFolder(folder: string | null): void;
    importOrders(ids: string[]): Promise<number>;
    pickFolder?(): Promise<string | null>;
    openInSlicer?(files: string[]): void;
  };
  /** GET /api/v1/hello: what this farm tells other PCs looking for shared farms. */
  hello?: () => object;
  /** POST /api/v1/plates/make: slicing model files on this PC. Left out where OPF cannot slice. */
  make?: Pick<MakeDeps, "slicerPath" | "profilesDir" | "workDir" | "slice">;
}

export interface UpdateHooks {
  /** A newer OPF on GitHub, or null. */
  state(): UpdateState | null;
  /** What changed since OPF was last opened; empty after the first time it is asked. */
  whatsNew(): Change[];
  /** Close, update through the launcher, and start again. */
  restart(): void;
}

export function printerView(farm: FarmService, id?: string) {
  const { data, live } = farm.view();
  const now = new Date();
  const list = data.printers
    .filter((p) => !id || p.id === id)
    .map((p) => {
      const l = live[p.id];
      const { slots } = schedulePrinter(data.settings, l, data.current[p.id], data.queues[p.id] ?? [], now);
      return {
        id: p.id,
        name: p.name,
        model: p.model,
        status: l?.status ?? "offline",
        progress: l?.progress ?? 0,
        remaining_sec: l?.remainingSec ?? null,
        error: l?.error ?? null,
        filament: (l?.ams ?? []).flatMap((u) => u.slots).concat(l?.external ? [l.external] : []).map((s) => ({ unit: s.unit, slot: s.slot, color: s.color, material: s.material, remain_pct: s.remainPct })),
        current: data.current[p.id] ? { id: data.current[p.id]!.id, name: data.current[p.id]!.name, ref: data.current[p.id]!.ref } : null,
        queue: slots.filter((s) => !s.current).map((s) => ({ id: s.job.id, name: s.job.name, ref: s.job.ref, minutes: s.job.minutes, grams: s.job.grams, start: s.start.toISOString(), end: s.end.toISOString() })),
        free_at: (slots.length ? slots[slots.length - 1].end : now).toISOString(),
      };
    });
  return id ? list[0] ?? null : list;
}

function send(res: ServerResponse, code: number, body: unknown) {
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(code === 204 ? undefined : JSON.stringify(body));
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > 50_000_000) throw new Error("Body too large");
    chunks.push(c as Buffer);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
}

const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);

function isLoopback(req: IncomingMessage) {
  const a = req.socket.remoteAddress ?? "";
  return a === "127.0.0.1" || a === "::1" || a === "::ffff:127.0.0.1";
}

function tokenOk(req: IncomingMessage, url: URL, token: string) {
  if (!token) return true;
  return req.headers.authorization === `Bearer ${token}` || req.headers["x-api-key"] === token || url.searchParams.get("token") === token;
}

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon", ".json": "application/json",
  ".woff": "font/woff", ".woff2": "font/woff2",
};

function serveStatic(res: ServerResponse, root: string, path: string) {
  const base = resolve(root);
  let file = resolve(base, "." + normalize(decodeURIComponent(path)));
  if (!file.startsWith(base + sep) && file !== base) return send(res, 403, { error: "Forbidden" });
  if (!existsSync(file) || statSync(file).isDirectory()) file = join(base, "index.html"); // the page handles its own paths
  if (!existsSync(file)) return send(res, 404, { error: "The window is not built. Run npm run build." });
  const isIndex = file.endsWith("index.html");
  res.writeHead(200, { "Content-Type": TYPES[extname(file)] ?? "application/octet-stream", "Cache-Control": isIndex ? "no-cache" : "max-age=31536000, immutable" });
  createReadStream(file).pipe(res);
}

interface Upload {
  fields: Record<string, string>;
  /** By form field name: where it was saved, and the name it was sent with. */
  files: Record<string, { path: string; filename: string }>;
}

/**
 * A multipart upload: OctoPrint's form from a slicer (print, path, plateindex, file),
 * or OPF Slicer's (file and project). Files are saved in `dir` as they arrive.
 */
function receiveUpload(req: IncomingMessage, dir: string, maxFiles = 1): Promise<Upload> {
  return new Promise((resolvePromise, reject) => {
    mkdirSync(dir, { recursive: true });
    const up: Upload = { fields: {}, files: {} };
    const writing: Promise<void>[] = [];
    let bb: busboy.Busboy;
    try {
      bb = busboy({ headers: req.headers, limits: { fileSize: 2 * 1024 ** 3, files: maxFiles } });
    } catch {
      return reject(new Error("Expected a file upload (multipart/form-data)."));
    }
    bb.on("field", (name, value) => (up.fields[name] = value));
    bb.on("file", (name, stream, info) => {
      const filename = info.filename || "plate.gcode.3mf";
      // Keep the extension: the reader tells .gcode from .gcode.3mf by it.
      const ext = name === "project" ? ".3mf" : /\.gcode$/i.test(filename) ? ".gcode" : ".gcode.3mf";
      const path = join(dir, `incoming-${newId("")}${ext}`);
      up.files[name] = { path, filename };
      const out = createWriteStream(path);
      writing.push(new Promise((ok, fail) => {
        out.on("finish", ok);
        out.on("error", fail);
      }));
      stream.pipe(out);
    });
    bb.on("error", reject);
    bb.on("close", () => {
      Promise.all(writing).then(() => (Object.keys(up.files).length ? resolvePromise(up) : reject(new Error("No file in the upload."))), reject);
    });
    req.pipe(bb);
  });
}

/**
 * Model files for /plates/make: each in a "file" field (repeat it for more parts), with "copies" fields in the
 * same order (one "copies" for all of them, or none for one of each), and name, printer, material.
 */
function receiveModels(req: IncomingMessage, dir: string): Promise<{ fields: Record<string, string>; files: ModelFile[] }> {
  return new Promise((resolvePromise, reject) => {
    mkdirSync(dir, { recursive: true });
    const fields: Record<string, string> = {}, copies: string[] = [], files: ModelFile[] = [];
    const writing: Promise<void>[] = [];
    let refused: MakeError | null = null;
    let bb: busboy.Busboy;
    try {
      bb = busboy({ headers: req.headers, limits: { fileSize: 512 * 1024 ** 2, files: 50 } });
    } catch {
      return reject(new MakeError("bad_request", "Send the model files as multipart/form-data."));
    }
    bb.on("field", (name, value) => { if (name === "copies") copies.push(value); else fields[name] = value; });
    bb.on("file", (_name, stream, info) => {
      const filename = info.filename || "part.stl";
      const ext = /\.(stl|obj|3mf)$/i.exec(filename)?.[0].toLowerCase();
      if (!ext) { stream.resume(); refused ??= new MakeError("bad_request", `${filename}: OPF takes STL, OBJ or 3MF model files.`); return; }
      const path = join(dir, `model-${newId("")}${ext}`);
      files.push({ name: filename, path, copies: 1 });
      const out = createWriteStream(path);
      writing.push(new Promise((ok, fail) => { out.on("finish", ok); out.on("error", fail); }));
      stream.pipe(out);
    });
    bb.on("error", reject);
    bb.on("close", () => {
      Promise.all(writing).then(() => {
        if (refused) { removeUploads(dir, files.map((x) => x.path)); return reject(refused); }
        files.forEach((file, i) => {
          const n = Math.floor(Number(copies[i] ?? copies[copies.length - 1] ?? 1));
          file.copies = Number.isFinite(n) && n >= 1 ? Math.min(n, 200) : 1;
        });
        resolvePromise({ fields, files });
      }, reject);
    });
    req.pipe(bb);
  });
}

/** Deletes files OPF keeps in `dir`; anything elsewhere is left alone. */
function removeUploads(dir: string, paths: (string | null | undefined)[]) {
  const base = resolve(dir) + sep;
  for (const p of paths) {
    if (!p || !resolve(p).startsWith(base) || !existsSync(p)) continue;
    try {
      unlinkSync(p);
    } catch { /* in use: it stays */ }
  }
}

/**
 * A plate from OPF Slicer's Send to farm: the sliced plate (file), the project it came from
 * (project), its name, which plate (plate, 1-based), and either the queued plate it replaces
 * (replace) or the printer it is for (printer). Without a printer OPF picks one.
 */
async function receivePlate(req: IncomingMessage, res: ServerResponse, farm: FarmService, opts: ServerOptions) {
  const up = await receiveUpload(req, opts.uploads, 2);
  const sent = Object.values(up.files).map((f) => f.path);
  const sliced = up.files.file;
  if (!sliced) {
    removeUploads(opts.uploads, sent);
    return send(res, 400, { ok: false, error: "The upload has no sliced plate." });
  }
  const plate = Math.max(1, parseInt(up.fields.plate ?? "1", 10) || 1);
  let info;
  try {
    info = await readPlateFile(sliced.path, plate);
  } catch (e) {
    removeUploads(opts.uploads, sent);
    return send(res, 400, { ok: false, error: (e as Error).message });
  }

  const name = nameForPlate(str(up.fields.name), info.parts) ?? plateName(sliced.filename);
  const stem = join(opts.uploads, `${newId("f-")}-${name.replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 60)}`);
  const file = stem + (sliced.path.endsWith(".gcode") ? ".gcode" : ".gcode.3mf");
  renameSync(sliced.path, file);
  let project: string | undefined;
  if (up.files.project) {
    project = stem + ".3mf";
    renameSync(up.files.project.path, project);
  }
  const job: Omit<PlateJob, "id" | "createdAt"> = {
    name, ref: null, minutes: info.minutes, grams: info.grams, filaments: info.filaments,
    file, plate, thumbnail: info.thumbnail, source: "slicer", ...(project ? { project } : {}), ...(info.slicedFor ? { slicedFor: info.slicedFor } : {}),
  };

  const { data, live } = farm.view();
  const asked = str(up.fields.printer);
  const printer = asked && data.printers.some((p) => p.id === asked) ? asked : null;
  const replace = str(up.fields.replace);
  let id: string | null = null;
  if (replace) {
    const r = await opts.act("replaceQueued", [replace, job, printer ?? undefined]);
    if (!r.ok) {
      removeUploads(opts.uploads, [file, project]);
      return send(res, 400, { ok: false, error: r.error });
    }
    const old = r.value as PlateJob | null;
    if (old) {
      id = replace;
      // A copy of the plate may still use them.
      removeUploads(opts.uploads, [old.file, old.project].filter((f) => f && !farm.fileInUse(f)));
    }
  }
  // A new plate, or the one it replaces has started printing meanwhile: it goes in as a new plate.
  const replaced = id !== null;
  if (!id) {
    id = newId("j-");
    const target = printer ?? bestPrinter(data, live, job);
    if (!target) {
      removeUploads(opts.uploads, [file, project]);
      return send(res, 409, { ok: false, error: noPrinterFor(data.printers, job) });
    }
    const q = await opts.act("enqueue", [target, { ...job, id }, "end"]);
    if (!q.ok) {
      removeUploads(opts.uploads, [file, project]);
      return send(res, 400, { ok: false, error: q.error });
    }
  }
  const at = farm.findQueued(id);
  const p = farm.view().data.printers.find((x) => x.id === at?.printerId);
  return send(res, 200, { ok: true, value: { job: { id, name }, printer: { id: p?.id ?? null, name: p?.name ?? null }, replaced } });
}

/** Why no printer was picked for a plate: none of its model, or those are offline. */
function noPrinterFor(printers: PrinterConfig[], job: Pick<PlateJob, "name" | "slicedFor">) {
  if (job.slicedFor && printers.length && printers.every((p) => wrongPrinter(job, p))) {
    return `${job.name} was sliced for a ${job.slicedFor}, and OPF has no printer of that model. Slice it again for one of yours.`;
  }
  return "No printer in OPF can take this plate now: the ones it fits are offline.";
}

/**
 * The filament in each of a printer's slots, AMS (or ACE) first, in order, then the spool on the
 * printer itself. Empty slots stay in the list with no colour, so slot numbers line up. When the printer
 * is offline the last thing it reported is used; `live` says whether it is connected now.
 */
export function loadedFilaments(farm: FarmService, printerId: string) {
  const { data, live } = farm.view();
  const p = data.printers.find((x) => x.id === printerId);
  if (!p) return null;
  const l = live[printerId];
  const slots = [...(l?.ams ?? []).flatMap((u) => u.slots), ...(l?.external ? [l.external] : [])]
    .map((s) => ({ unit: s.unit, slot: s.slot, color: s.color, material: s.material, type: s.type ?? s.material, filamentId: s.filamentId ?? null }));
  return { printer: { id: p.id, name: p.name, model: p.model }, live: !!l && l.status !== "offline", slots };
}

export function plateName(filename: string) {
  return filename.replace(/\.(gcode\.3mf|3mf|gcode)$/i, "").replace(/[_]+/g, " ").trim() || "Plate";
}

/**
 * The name a plate goes in the queue with. A name somebody gave it stays. A project nobody named
 * ("Untitled", "Untitled #2", or no name at all) is named after its part, the first one added
 * when there are several, so the queue is not a column of Untitled.
 */
export function nameForPlate(sent: string | null, parts: string[] | undefined): string | null {
  if (sent && !/^untitled(?:\s*#\s*\d+|[\s_]+plate[\s_]*\d+)?$/i.test(sent.trim())) return sent;
  const first = parts?.map((p) => p.replace(/\.(stl|3mf|obj|step|stp|amf|svg|drc)$/i, "").trim()).find(Boolean);
  return first ?? sent;
}

export function startApi(farm: FarmService, opts: ServerOptions): Server | null {
  const { api } = farm.settings;
  if (!api.enabled) return null;
  const cameras = new Cameras();
  const host = opts.host ?? "127.0.0.1";

  const server = createServer(async (req, res) => {
    try {
      res.setHeader("Referrer-Policy", "no-referrer");
      const url = new URL(req.url ?? "/", "http://localhost");
      const token = farm.settings.api.token;
      const suppliedCredential = req.headers.authorization || req.headers["x-api-key"] || req.headers["x-opf-forwarded"] || url.searchParams.has("token");
      const local = (isLoopback(req) && !suppliedCredential) || tokenOk(req, url, token);

      // Connection changes are local to this computer, never forwarded to the shared host.
      if (url.pathname === "/api/v1/ui/network") {
        if (!isLoopback(req) || !opts.network) return send(res, 403, { ok: false, error: "Configure this connection in OPF on this computer." });
        if (req.method === "GET") return send(res, 200, opts.network.info());
        if (req.method === "POST") {
          const port = req.socket.localPort;
          if (req.headers.origin && ![`http://127.0.0.1:${port}`, `http://localhost:${port}`, `http://[::1]:${port}`].includes(req.headers.origin)) return send(res, 403, { ok: false, error: "Change the farm connection from this computer's OPF app." });
          await opts.network.configure(await readJson(req) as FarmConnectionConfig & { copyFarm?: boolean });
          return send(res, 200, { ok: true, value: null });
        }
        return send(res, 405, { error: "Method not allowed" });
      }
      // How other PCs find this farm on the network. Says nothing secret, so it needs no access code.
      if (url.pathname === "/api/v1/hello" && req.method === "GET" && opts.hello) return send(res, 200, opts.hello());
      // This PC's own things: its queue folder, a folder picker and opening model files in its OPF Slicer.
      // Never forwarded to a shared farm: the folder and the slicer are on this computer.
      if (url.pathname.startsWith("/api/v1/ui/local/")) {
        if (!isLoopback(req) || !opts.local) return send(res, 403, { ok: false, error: "Only on this computer's own OPF." });
        const what = url.pathname.slice("/api/v1/ui/local/".length);
        if (what === "queue-folder" && req.method === "GET") return send(res, 200, opts.local.queueFolder());
        if (what === "queue-folder" && req.method === "POST") {
          const b = await readJson(req) as { folder?: string | null };
          opts.local.setQueueFolder(typeof b.folder === "string" && b.folder.trim() ? b.folder.trim() : null);
          return send(res, 200, { ok: true, value: null });
        }
        if (what === "queue-folder/import" && req.method === "POST") {
          const b = await readJson(req) as { ids?: unknown };
          const ids = Array.isArray(b.ids) ? b.ids.filter((x): x is string => typeof x === "string") : [];
          return send(res, 200, { ok: true, value: await opts.local.importOrders(ids) });
        }
        if (what === "pick-folder" && req.method === "POST") return send(res, 200, { ok: true, value: (await opts.local.pickFolder?.()) ?? null });
        if (what === "open-in-slicer" && req.method === "POST") {
          const b = await readJson(req) as { files?: unknown };
          const files = Array.isArray(b.files) ? b.files.filter((x): x is string => typeof x === "string") : [];
          if (!opts.local.openInSlicer) return send(res, 404, { ok: false, error: "OPF Slicer is not on this computer." });
          opts.local.openInSlicer(files);
          return send(res, 200, { ok: true, value: null });
        }
        return send(res, 404, { ok: false, error: "Not found" });
      }
      // Settings → Shared farm: the shared farms on this PC's network. This computer's own page only.
      if (url.pathname === "/api/v1/ui/find-farms" && req.method === "GET") {
        if (!isLoopback(req)) return send(res, 403, { ok: false, error: "Search from OPF on this computer." });
        return send(res, 200, await findFarms());
      }
      if (url.pathname === "/api/v1/plates/make" && req.method === "POST") {
        if (!local) return send(res, 401, { ok: false, error: "Send Authorization: Bearer <token> from OPF's Settings." });
        if (!opts.make) return send(res, 501, { ok: false, code: "no_slicer", error: "This OPF cannot slice: OPF Slicer is not on this computer. Ask OPF on the PC that has OPF Slicer." });
        const work = join(opts.uploads, "make");
        let got: Awaited<ReturnType<typeof receiveModels>> | null = null;
        try {
          got = await receiveModels(req, work);
          const port = (server.address() as import("node:net").AddressInfo).port;
          const made = await makePlate({ files: got.files, name: str(got.fields.name), printer: str(got.fields.printer), material: str(got.fields.material) }, {
            ...opts.make,
            view: () => { const s = opts.snapshot?.() ?? farm.snapshot(); return { data: s.data, live: s.live }; },
            // Through this server's own Send to farm, so a shared farm gets it the same way.
            queue: async ({ file, project, name, printer }) => {
              const form = new FormData();
              form.append("file", new Blob([readFileSync(file)]), "plate.gcode.3mf");
              form.append("project", new Blob([readFileSync(project)]), "project.3mf");
              form.append("name", name);
              form.append("printer", printer);
              const r = await (await fetch(`http://127.0.0.1:${port}/api/v1/ui/plates`, { method: "POST", body: form })).json() as Result<{ job: { id: string; name: string } }>;
              if (!r.ok) throw new MakeError("no_printer", r.error, 409);
              return r.value.job;
            },
          });
          return send(res, 200, { ok: true, value: made });
        } catch (e) {
          const m = e instanceof MakeError ? e : new MakeError("slice_failed", (e as Error).message, 500);
          return send(res, m.status, { ok: false, code: m.code, error: m.message, ...(m.fitsOn ? { fits_on: m.fitsOn } : {}) });
        } finally {
          removeUploads(work, got?.files.map((f) => f.path) ?? []);
        }
      }
      const own = ["/api/v1/ui/snapshot", "/api/v1/ui/events", "/api/v1/ui/update", "/api/v1/ui/whats-new", "/api/v1/ui/restart"];
      if (opts.remote && !own.includes(url.pathname) && (url.pathname.startsWith("/api/") || url.pathname.startsWith("/octo/"))) {
        if (!local) return send(res, 401, { error: "Access code required" });
        opts.remote.proxy(req, res); return;
      }
      // Copying a farm here, one file at a time (any size, straight to disk), then the farm itself.
      if (url.pathname === "/api/v1/ui/farm-transfer/file" && req.method === "POST") {
        if (!local || !opts.transfer) return send(res, 403, { ok: false, error: "Farm transfer is unavailable." });
        await opts.transfer.receive(url.searchParams.get("id") ?? "", url.searchParams.get("name") ?? "", req);
        return send(res, 200, { ok: true, value: null });
      }
      if (url.pathname === "/api/v1/ui/farm-transfer" && req.method === "POST" && (req.headers["content-type"] ?? "").startsWith("application/json")) {
        if (!local || !opts.transfer) return send(res, 403, { ok: false, error: "Farm transfer is unavailable." });
        const b = await readJson(req) as { id?: string } & FarmManifest;
        opts.transfer.finish(String(b.id ?? ""), { data: b.data, paths: b.paths });
        return send(res, 200, { ok: true, value: null });
      }
      // One archive, from OPF before 0.2.12.
      if (url.pathname === "/api/v1/ui/farm-transfer" && req.method === "POST") {
        if (!local || !opts.importFarm) return send(res, 403, { ok: false, error: "Farm transfer is unavailable." });
        const chunks: Buffer[] = []; let size = 0;
        for await (const chunk of req) { size += chunk.length; if (size > MAX_TRANSFER + 5_000_000) throw new Error("Farm transfer is too large"); chunks.push(chunk); }
        opts.importFarm(Buffer.concat(chunks)); return send(res, 200, { ok: true, value: null });
      }
      // /octo/<printer id>/… is the same server, for one printer.
      const octo = /^\/octo\/([^/]+)(\/.*)?$/.exec(url.pathname);
      const printerId = octo ? decodeURIComponent(octo[1]) : null;
      const path = octo ? octo[2] || "/" : url.pathname;
      if (printerId && !farm.view().data.printers.some((p) => p.id === printerId)) return send(res, 404, { error: `OPF has no printer ${printerId}.` });

      /* ---- the web page's own API ---- */
      if (path.startsWith("/api/v1/ui/")) {
        if (!local) return send(res, 401, { error: "Add ?token=<token from OPF's Settings> to the address." });
        const what = path.slice("/api/v1/ui/".length);
        if (what === "snapshot" && req.method === "GET") {
          const since = url.searchParams.get("rev");
          if (since && opts.snapshotSince) return send(res, 200, opts.snapshotSince(since));
          return send(res, 200, opts.snapshot?.() ?? farm.snapshot());
        }
        if (what === "act" && req.method === "POST") {
          const b = (await readJson(req)) as { name?: string; args?: unknown[] };
          return send(res, 200, await opts.act(String(b.name), Array.isArray(b.args) ? b.args : []));
        }
        if (what === "update" && req.method === "GET") return send(res, 200, opts.updates?.state() ?? null);
        if (what === "whats-new" && req.method === "GET") return send(res, 200, opts.updates?.whatsNew() ?? []);
        if (what === "restart" && req.method === "POST") {
          if (!opts.updates) return send(res, 404, { ok: false, error: "This OPF does not update itself." });
          send(res, 200, { ok: true, value: null });
          setTimeout(() => opts.updates!.restart(), 200); // after the answer has gone out
          return;
        }
        if (what === "plates" && req.method === "POST") return await receivePlate(req, res, farm, opts);
        // Add a printer's search, from the farm page in OPF Slicer.
        if (what === "discover" && req.method === "GET") return send(res, 200, await discoverPrinters());
        // OPF Slicer's Sync button: what is loaded in one printer, slot by slot.
        const fil = /^printers\/([^/]+)\/filaments$/.exec(what);
        if (fil && req.method === "GET") {
          const found = loadedFilaments(farm, decodeURIComponent(fil[1]));
          return found ? send(res, 200, { ok: true, value: found }) : send(res, 404, { ok: false, error: "That printer is no longer in OPF." });
        }
        // A printer's camera, live (Farm card camera button).
        const cam = /^printers\/([^/]+)\/camera$/.exec(what);
        if (cam && req.method === "GET") {
          const printer = farm.view().data.printers.find((p) => p.id === decodeURIComponent(cam[1]));
          if (!printer) return send(res, 404, { ok: false, error: "That printer is no longer in OPF." });
          return cameras.watch(printer, req, res);
        }
        const project = /^plates\/([^/]+)\/project$/.exec(what);
        if (project && req.method === "GET") {
          const job = farm.findJob(decodeURIComponent(project[1]));
          if (!job) return send(res, 404, { ok: false, error: "That plate is no longer in OPF." });
          if (!job.project || !existsSync(job.project)) {
            return send(res, 404, { ok: false, error: "This plate was sent without its project, so it cannot be opened. Plates sent with Send to farm in OPF Slicer can." });
          }
          res.writeHead(200, { "Content-Type": "model/3mf", "Content-Length": statSync(job.project).size, "Cache-Control": "no-store" });
          return createReadStream(job.project).pipe(res);
        }
        if (what === "events" && req.method === "GET") {
          res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
          const push = (s: unknown) => res.write(`data: ${JSON.stringify(s)}\n\n`);
          push(opts.snapshot?.() ?? farm.snapshot());
          const off = opts.subscribe ? opts.subscribe(push) : farm.subscribe(s => push(opts.snapshot?.() ?? s));
          const ping = setInterval(() => res.write(": ping\n\n"), 25_000);
          req.on("close", () => {
            off();
            clearInterval(ping);
          });
          return;
        }
        return send(res, 404, { error: "Not found" });
      }

      /* ---- OctoPrint, for slicers ---- */
      if (path === "/api/version" && req.method === "GET") {
        if (!local) return send(res, 403, { error: "Wrong API key. Use the token from OPF's Settings." });
        return send(res, 200, { api: "0.1", server: "1.10.0", text: "OctoPrint 1.10.0 (OPF)" });
      }
      if ((path === "/api/files/local" || path === "/api/files/sdcard") && req.method === "POST") {
        if (!local) return send(res, 403, { error: "Wrong API key. Use the token from OPF's Settings." });
        const up = await receiveUpload(req, opts.uploads);
        const sent = up.files.file ?? Object.values(up.files)[0];
        const plate = Math.max(1, parseInt(up.fields.plateindex ?? "1", 10) || 1);
        let info;
        try {
          info = await readPlateFile(sent.path, plate);
        } catch (e) {
          removeUploads(opts.uploads, [sent.path]);
          return send(res, 400, { error: (e as Error).message });
        }
        const jobId = newId("j-");
        const finalPath = join(opts.uploads, `${jobId}-${sent.filename.replace(/[^A-Za-z0-9._-]/g, "_")}`);
        renameSync(sent.path, finalPath);
        const job: Omit<PlateJob, "id" | "createdAt"> & { id: string } = {
          id: jobId, name: nameForPlate(plateName(sent.filename), info.parts) + (plate > 1 ? ` (plate ${plate})` : ""), ref: null,
          minutes: info.minutes, grams: info.grams, filaments: info.filaments, file: finalPath, plate,
          thumbnail: info.thumbnail, source: "slicer", ...(info.slicedFor ? { slicedFor: info.slicedFor } : {}),
        };
        const { data, live } = farm.view();
        const target = printerId ?? bestPrinter(data, live, job);
        if (!target) {
          removeUploads(opts.uploads, [finalPath]);
          return send(res, 409, { error: noPrinterFor(data.printers, job) });
        }
        const startNow = up.fields.print === "true";
        const q = await opts.act("enqueue", [target, job, startNow ? "next" : "end"]);
        if (!q.ok) {
          removeUploads(opts.uploads, [finalPath]);
          return send(res, 400, { error: q.error });
        }
        if (startNow) {
          const v = farm.view();
          const l = v.live[target];
          if (!v.data.current[target] && l && l.status === "idle") await opts.act("startNext", [target]);
        }
        return send(res, 201, { done: true, files: { local: { name: sent.filename, origin: "local" } }, opf: { printer: target, job: jobId } });
      }
      if (path === "/api/files" && req.method === "GET") return send(res, 200, { files: [], free: 0 });

      /* ---- API for other software ---- */
      if (path.startsWith("/api/v1/")) {
        if (token && !tokenOk(req, url, token)) return send(res, 401, { error: "Send Authorization: Bearer <token> from OPF's Settings." });
        const [what, id] = path.slice("/api/v1/".length).replace(/\/+$/, "").split("/");
        if (what === "printers" && req.method === "GET") {
          const v = printerView(farm, id);
          return v ? send(res, 200, v) : send(res, 404, { error: "No such printer" });
        }
        if (what === "inbox" && req.method === "GET" && !id) return send(res, 200, farm.view().data.inbox);
        // Take a queued plate out of the queue. A plate that is printing is not queued, so this never stops a print.
        if (what === "queue" && req.method === "DELETE" && id) {
          const at = farm.findQueued(decodeURIComponent(id));
          if (!at) return send(res, 404, { error: "That plate is not in any queue. A plate that is printing cannot be removed here." });
          const r = await opts.act("dequeue", [at.printerId, at.index]);
          return r.ok ? send(res, 200, { ok: true, value: { id } }) : send(res, 400, { error: r.error });
        }
        if (what === "inbox" && req.method === "POST" && !id) {
          const b = (await readJson(req)) as Record<string, unknown>;
          const name = str(b.name);
          if (!name) return send(res, 400, { error: "name is required" });
          const qty = Math.max(1, Math.floor(Number(b.qty ?? 1)) || 1);
          const added = farm.addInbox({
            ref: str(b.ref), name, qty, material: str(b.material), color: str(b.color), due: str(b.due),
            fileUrl: str(b.file_url), notes: str(b.notes), source: str(b.source) ?? "api",
          });
          return send(res, 201, { id: added });
        }
        if (what === "inbox" && req.method === "DELETE" && id) {
          farm.removeInbox(id);
          return send(res, 204, {});
        }
        return send(res, 404, { error: "Not found" });
      }
      if (path.startsWith("/api/")) return send(res, 404, { error: "Not found" });

      /* ---- the web page ---- */
      if (req.method !== "GET") return send(res, 405, { error: "Method not allowed" });
      // Scripts/fonts contain no farm data. They must load after a remote browser signs in;
      // relative asset URLs do not inherit the page's access-code query parameter.
      if (!local && !path.startsWith("/assets/")) {
        res.writeHead(401, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
        res.end('<!doctype html><html><meta name="viewport" content="width=device-width,initial-scale=1"><title>Connect to OPF</title><style>body{font:16px system-ui;background:#f4f6f4;color:#22362b;display:grid;place-items:center;min-height:90vh}main{max-width:380px;padding:25px}input,button{box-sizing:border-box;width:100%;padding:12px;margin:10px 0;font:inherit}button{background:#087a43;color:white;border:0}</style><main><h1>Connect to OPF</h1><p>Enter the farm access code from the main PC or the OPF Server app configuration in Home Assistant.</p><form method="get" action="/"><label for="code">Farm access code</label><input id="code" name="token" type="password" required autocomplete="off"><button>Open farm</button></form></main></html>');
        return;
      }
      if (!opts.uiRoot) return send(res, 404, { error: "This OPF has no web page built." });
      return serveStatic(res, opts.uiRoot, path);
    } catch (e) {
      if (!res.headersSent) send(res, 400, { error: (e as Error).message });
      else res.end();
    }
  });
  server.on("error", (e) => console.error(`OPF could not listen on ${host}:${api.port}:`, e.message));
  server.on("close", () => cameras.shutdown());
  server.listen(api.port, host);
  return server;
}

/** Stop the server, including open live-event connections. */
export function stopApi(server: Server | null) {
  if (!server) return;
  server.closeAllConnections?.();
  server.close();
}
