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
import { RemoteFarm, readFarmConnection, connectionInfo, saveFarmConnection, farmAddress } from "./farm-network";
import { exportFarm, importFarm } from "./farm-transfer";
import type { FarmConnectionConfig } from "../preload/api";
import type { Snapshot } from "../core/types";
import type { SlicerInfo } from "../core/types";
import type { Result } from "../preload/api";
import { findSlicer } from "./slicer";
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

export function startHost(opts: { dataDir: string; factory: DriverFactory; uiRoot: string | null; host?: string; updates?: UpdateHooks; onConnectionChange?: () => void }): Host {
  const file = join(opts.dataDir, "farm.json");
  const saver = makeSaver(file);
  let slicer = findSlicer(null);
  const farm = new FarmService(loadFarm(file), opts.factory, { persist: (d) => saver.save(d), slicer: () => slicer });
  slicer = findSlicer(farm.settings.slicerPath);
  const network = readFarmConnection(opts.dataDir);
  const runtimeId = randomBytes(12).toString("hex");
  const listeners = new Set<(snapshot: Snapshot) => void>();
  let remote: RemoteFarm | undefined;
  const snapshot = (): Snapshot => {
    if (remote) return { ...remote.snapshot(), slicer };
    const snap = farm.snapshot(), now = new Date();
    return { ...snap, connection: { mode: network.mode, address: "", connected: true },
      timeline: { timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, printers: Object.fromEntries(snap.data.printers.map(p => [p.id,
        schedulePrinter(snap.data.settings, snap.live[p.id], snap.data.current[p.id], snap.data.queues[p.id] ?? [], now).slots.map(slot => ({
          jobId: slot.job.id, start: slot.start.toISOString(), end: slot.end.toISOString(), current: slot.current,
        })),
      ])) },
    };
  };
  const emit = () => { const s = snapshot(); for (const cb of listeners) cb(s); };
  const subscribe = (cb: (snapshot: Snapshot) => void) => { listeners.add(cb); return () => { listeners.delete(cb); }; };
  // Idle printers need fresh queue predictions too, including in an ingress browser.
  const heartbeat = setInterval(emit, 30_000);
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
    info: () => connectionInfo(network, apiPort(), farm.settings.api.token, farm.snapshot().data.printers.length, runtimeId),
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
          const bytes = exportFarm(farm.snapshot().data);
          const response = await (await check.fetch("/api/v1/ui/farm-transfer", { method: "POST", body: Buffer.from(bytes), headers: { "Content-Type": "application/zip" } })).json() as Result<unknown>;
          if (!response.ok) throw new Error(response.error);
        }
      }
      saveFarmConnection(opts.dataDir, config);
      setTimeout(() => opts.onConnectionChange?.(), 400);
    },
  };

  const uiRoot = opts.uiRoot && existsSync(join(opts.uiRoot, "index.html")) ? opts.uiRoot : null;
  const serve = () => {
    stopApi(api);
    api = startApi(farm, { host: opts.host ?? (network.mode === "host" ? "0.0.0.0" : "127.0.0.1"), uiRoot, uploads: join(opts.dataDir, "uploads"), act: runAction, updates: opts.updates,
      snapshot, subscribe, remote, network: connection,
      importFarm: network.mode === "host" ? archive => {
        const imported = importFarm(archive, farm.snapshot().data, join(opts.dataDir, "uploads"));
        try { farm.replaceData(imported.data); saver.flush(); } catch (e) { imported.cleanup(); throw e; }
      } : undefined,
    });
  };

  async function runAction(name: string, args: unknown[]): Promise<Result<unknown>> {
    try {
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
