// Everything that runs OPF's farm, without a window: the farm itself, saving
// it, the local web server, fetching work from admin.iiteg. The desktop app
// (src/main/index.ts) and the headless server (src/server/index.ts) both
// start OPF through this.

import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Server } from "node:http";
import { FarmService } from "../core/farm";
import { schedulePrinter } from "../core/schedule";
import type { DriverFactory } from "../core/driver";
import { randomBytes } from "node:crypto";
import { RemoteFarm, readFarmConnection, connectionInfo, saveFarmConnection, farmAddress, farmHello } from "./farm-network";
import { exportFarm, importFarm, importTransferredFarm, planFarmTransfer, receiveTransferFile } from "./farm-transfer";
import { readFileSync } from "node:fs";
import { hostname } from "node:os";
import { readQueueFolder, saveQueueFolder, scanQueueFolder } from "./queue-folder";
import type { FarmConnectionConfig } from "../preload/api";
import type { Snapshot, SnapshotUpdate } from "../core/types";
import type { SlicerInfo } from "../core/types";
import type { Result } from "../preload/api";
import { findSlicer } from "./slicer";
import { bundledProfiles, findOpfSlicer } from "./make-plate";
import { loadFarm, makeSaver } from "./store";
import { startApi, stopApi, type UpdateHooks } from "./api";
import { reportStatus, startInboxSource, stopInboxSource } from "./inbox-source";

export interface Host {
  farm: FarmService;
  snapshot(): Snapshot;
  subscribe(cb: (snapshot: Snapshot) => void): () => void;
  connection: { info(): ReturnType<typeof connectionInfo>; configure(config: FarmConnectionConfig & { copyFarm?: boolean }): Promise<void> };
  /** Runs an action the way a window asks for it, with its side effects. */
  runAction(name: string, args: unknown[]): Promise<Result<unknown>>;
  slicer(): SlicerInfo;
  shutdown(): void;
}

export function startHost(opts: { dataDir: string; factory: DriverFactory; uiRoot: string | null; host?: string; updates?: UpdateHooks; onConnectionChange?: () => void;
  /** The desktop app's own: a folder picker, and opening model files in OPF Slicer. */
  pickFolder?: () => Promise<string | null>; openInSlicer?: (files: string[]) => void }): Host {
  const file = join(opts.dataDir, "farm.json");
  const saver = makeSaver(file);
  let slicer = findSlicer(null);
  const farm = new FarmService(loadFarm(file), opts.factory, { persist: (d) => saver.save(d), slicer: () => slicer });
  slicer = findSlicer(farm.settings.slicerPath);
  const network = readFarmConnection(opts.dataDir);
  const runtimeId = randomBytes(12).toString("hex");
  const listeners = new Set<(snapshot: Snapshot) => void>();
  let remote: RemoteFarm | undefined;
  const timeline = (): NonNullable<Snapshot["timeline"]> => {
    const { data, live } = farm.view(), now = new Date();
    return { timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, printers: Object.fromEntries(data.printers.map(p => [p.id,
      schedulePrinter(data.settings, live[p.id], data.current[p.id], data.queues[p.id] ?? [], now).slots.map(slot => ({
        jobId: slot.job.id, start: slot.start.toISOString(), end: slot.end.toISOString(), current: slot.current, ...(slot.tooLong ? { tooLong: true } : {}),
      })),
    ])) };
  };
  const rev = () => `${runtimeId}:${farm.revision}`;
  const snapshot = (): Snapshot => {
    if (remote) return { ...remote.snapshot(), slicer };
    return { ...farm.snapshot(), connection: { mode: network.mode, address: "", connected: true }, timeline: timeline(), rev: rev() };
  };
  /** For a connected PC: the farm's printers, queues and history (megabytes with thumbnails) only when they changed. */
  const snapshotSince = (since: string): SnapshotUpdate => {
    if (remote || since !== rev()) return snapshot();
    return { ...farm.liveSnapshot(), connection: { mode: network.mode, address: "", connected: true }, timeline: timeline(), rev: since };
  };
  const emit = () => { const s = snapshot(); for (const cb of listeners) cb(s); };
  const subscribe = (cb: (snapshot: Snapshot) => void) => { listeners.add(cb); return () => { listeners.delete(cb); }; };
  // Idle printers need fresh queue predictions too, including in an ingress browser.
  // (A connected PC's RemoteFarm does this itself.)
  const heartbeat = setInterval(() => { if (!remote) emit(); }, 30_000);
  farm.subscribe(emit);
  if (network.mode === "client") {
    farm.updateSettings({ api: { ...farm.settings.api, enabled: true } });
    remote = new RemoteFarm(network, farm.snapshot(), emit); remote.start();
  } else {
    if (network.mode === "host") {
      farm.updateSettings({ api: { ...farm.settings.api, enabled: true, token: farm.settings.api.token || randomBytes(24).toString("hex") } });
    }
    farm.start();
  }
  let api: Server | null = null;
  const apiPort = () => typeof api?.address() === "object" && api.address() ? (api.address() as { port: number }).port : farm.settings.api.port;
  const connection = {
    info: () => connectionInfo(network, apiPort(), farm.settings.api.token, farm.view().data.printers.length, runtimeId),
    configure: async (input: FarmConnectionConfig & { copyFarm?: boolean }) => {
      if (!opts.onConnectionChange) throw new Error("Configure a headless server through its startup options.");
      if (!["local", "host", "client"].includes(input.mode)) throw new Error("Choose a farm connection mode.");
      const config: FarmConnectionConfig = { mode: input.mode, address: "", token: "" };
      if (config.mode === "client") {
        config.address = farmAddress(input.address); config.token = String(input.token ?? "").trim();
        if (!config.token) throw new Error("Enter the main farm's access code.");
        const localAddresses = [...connection.info().addresses, 'http://127.0.0.1:' + apiPort(), 'http://[::1]:' + apiPort()];
        if (localAddresses.includes(config.address)) throw new Error("This is this computer's own address. Choose Share this farm instead.");
        const check = new RemoteFarm(config, farm.snapshot(), () => {});
        await check.check();
        if (input.copyFarm) {
          if (network.mode === "client") throw new Error("Copy the farm from its current host, not from a connected client.");
          await sendFarm(check);
        }
      }
      saveFarmConnection(opts.dataDir, config);
      setTimeout(() => opts.onConnectionChange?.(), 400);
    },
  };

  /** Copies this farm to an empty shared farm: file by file when it can take that (0.2.12), else in one archive. */
  async function sendFarm(to: RemoteFarm) {
    const answer = async (r: Response) => { const v = await r.json() as Result<unknown>; if (!v.ok) throw new Error(v.error); };
    // A server from before 0.2.12 has no hello, or answers it with its web page.
    const hello = await to.fetch("/api/v1/hello").then(r => r.json() as Promise<{ features?: string[] }>).catch(() => null);
    if (!hello?.features?.includes("transfer-files")) {
      const bytes = exportFarm(farm.snapshot().data);
      return answer(await to.fetch("/api/v1/ui/farm-transfer", { method: "POST", body: Buffer.from(bytes), headers: { "Content-Type": "application/zip" }, signal: AbortSignal.timeout(15 * 60_000) }));
    }
    const { manifest, files } = planFarmTransfer(farm.snapshot().data);
    const id = randomBytes(16).toString("hex");
    for (const f of files) {
      await answer(await to.fetch(`/api/v1/ui/farm-transfer/file?id=${id}&name=${encodeURIComponent(f.entry)}`, { method: "POST", body: readFileSync(f.path), headers: { "Content-Type": "application/octet-stream" }, signal: AbortSignal.timeout(10 * 60_000) }));
    }
    await answer(await to.fetch("/api/v1/ui/farm-transfer", { method: "POST", body: JSON.stringify({ id, ...manifest }), headers: { "Content-Type": "application/json" }, signal: AbortSignal.timeout(5 * 60_000) }));
  }

  /** This PC's queue folder: orders offered for the Inbox, brought in only when the operator picks them. */
  const localThings = {
    queueFolder: () => {
      const saved = readQueueFolder(opts.dataDir);
      if (!saved.folder) return { folder: null, orders: [] };
      try { return { folder: saved.folder, orders: scanQueueFolder(saved.folder, saved.imported) }; }
      catch (e) { return { folder: saved.folder, orders: [], error: (e as Error).message }; }
    },
    setQueueFolder: (folder: string | null) => saveQueueFolder(opts.dataDir, { ...readQueueFolder(opts.dataDir), folder }),
    importOrders: async (ids: string[]) => {
      const saved = readQueueFolder(opts.dataDir);
      if (!saved.folder) throw new Error("Choose a queue folder first.");
      let parts = 0;
      for (const order of scanQueueFolder(saved.folder, saved.imported).filter((o) => ids.includes(o.id) && o.ready && !o.imported)) {
        for (const p of order.parts) {
          const r = await runAction("addInbox", [{
            ref: order.ref, name: order.parts.length > 1 ? `${order.name} · ${p.name}` : order.name, qty: p.qty, material: p.material, color: p.color,
            due: order.due, fileUrl: null, notes: order.notes, source: "Queue folder", localFile: p.path, localPc: hostname(),
          }]);
          if (!r.ok) throw new Error(r.error);
          parts++;
        }
        saved.imported.push(order.id);
        saveQueueFolder(opts.dataDir, saved);
      }
      return parts;
    },
    pickFolder: opts.pickFolder,
    openInSlicer: opts.openInSlicer,
  };

  const uiRoot = opts.uiRoot && existsSync(join(opts.uiRoot, "index.html")) ? opts.uiRoot : null;
  const serve = () => {
    stopApi(api);
    api = startApi(farm, { host: opts.host ?? (network.mode === "host" ? "0.0.0.0" : "127.0.0.1"), uiRoot, uploads: join(opts.dataDir, "uploads"), act: runAction, updates: opts.updates,
      snapshot, snapshotSince, subscribe, remote, network: connection, hello: () => farmHello(network.mode), local: localThings,
      // Slicing for /plates/make happens on a PC with OPF Slicer, never on a server without one.
      make: network.mode === "host" && !findOpfSlicer(opts.dataDir, farm.settings.slicerPath) ? undefined : {
        slicerPath: () => findOpfSlicer(opts.dataDir, farm.settings.slicerPath),
        profilesDir: bundledProfiles(),
        workDir: join(opts.dataDir, "uploads", "make"),
      },
      importFarm: network.mode === "host" ? archive => {
        const imported = importFarm(archive, farm.snapshot().data, join(opts.dataDir, "uploads"));
        try { farm.replaceData(imported.data); saver.flush(); } catch (e) { imported.cleanup(); throw e; }
      } : undefined,
      transfer: network.mode === "host" ? {
        receive: (id, entry, body) => receiveTransferFile(join(opts.dataDir, "uploads"), id, entry, body, farm.view().data),
        finish: (id, manifest) => {
          const imported = importTransferredFarm(id, manifest, farm.snapshot().data, join(opts.dataDir, "uploads"));
          try { farm.replaceData(imported.data); saver.flush(); } catch (e) { imported.cleanup(); throw e; }
        },
      } : undefined,
    });
  };

  async function runAction(name: string, args: unknown[]): Promise<Result<unknown>> {
    try {
      // The demo replaces the whole farm: a shared one is every PC's, so it is never replaced, not
      // from this PC, a connected one or Home Assistant.
      if (name === "replaceData" && network.mode !== "local") return { ok: false, error: "The demo only replaces a farm that is not shared." };
      if (remote) return await remote.act(name, args);
      if (network.mode === "host" && name === "updateSettings") {
        // A connected PC may edit working hours, but must not disable or move the server it uses.
        args = [{ ...(args[0] as object), api: { ...farm.settings.api } }];
      }
      const value = await farm.act(name, args);
      if (name === "updateSettings") {
        // Settings that change what runs in the background take effect at once.
        slicer = findSlicer(farm.settings.slicerPath);
        setTimeout(serve, 100); // after this request's answer has gone out
        if (!remote) startInboxSource(farm);
      }
      if (name === "enqueue") {
        const [printerId, job] = args as [string, { ref: string | null }];
        const d = farm.view();
        const { slots } = schedulePrinter(d.data.settings, d.live[printerId], d.data.current[printerId], d.data.queues[printerId] ?? []);
        const slot = slots.find((s) => s.job.id === value);
        const printer = d.data.printers.find((p) => p.id === printerId)?.name ?? printerId;
        void reportStatus(farm, { ref: job.ref, status: "queued", printer, start: slot?.start.toISOString(), end: slot?.end.toISOString() });
      }
      return { ok: true, value };
    } catch (e) {
      return { ok: false, error: (e as Error)?.message ?? String(e) };
    }
  }

  serve();
  if (!remote) startInboxSource(farm);

  return {
    farm,
    snapshot, subscribe, connection,
    runAction,
    slicer: () => slicer,
    shutdown() {
      clearInterval(heartbeat);
      remote?.stop();
      stopInboxSource();
      stopApi(api);
      farm.shutdown();
      saver.flush();
    },
  };
}
