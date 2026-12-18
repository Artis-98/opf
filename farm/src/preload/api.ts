// What the window can ask of OPF. Implemented by Electron's preload for the
// app, and by an in-browser farm of simulated printers for the demo.

import type { FoundPrinter, Snapshot } from "../core/types";

export interface ModelFile {
  name: string;
  /** Where it is on disk, when it came from the file dialog. */
  path: string | null;
  data: Uint8Array;
}

export interface SliceRequest {
  printerId: string;
  name: string;
  objects: { name: string; stl: Uint8Array }[];
}

export interface SliceResult {
  file: string;
  minutes: number;
  grams: number;
  filaments: { color: string; material: string; grams: number }[];
}

export type Result<T> = { ok: true; value: T } | { ok: false; error: string };

/** One change, from a commit message: a short title and a plain-words summary. */
export interface Change {
  subject: string;
  body: string;
}

export interface UpdateInfo {
  behind: number;
  changes: Change[];
  /** An installed OPF: the page with the new version's installer. restart() opens it. */
  download?: string;
  /** A new installer, downloaded: restart() closes OPF, installs it and opens OPF again. */
  installer?: string;
  ready?: boolean;
  downloading?: boolean;
  runningVersion?: string;
  installedVersion?: string;
  runtimeId?: string;
}

export interface OpfApi {
  farmConnection?(): Promise<FarmConnectionInfo>;
  configureFarm?(config: FarmConnectionConfig & { copyFarm?: boolean }): Promise<Result<null>>;
  /** Shared farms on the local network, found by asking every neighbour (a few seconds). */
  findFarms?(): Promise<FoundFarm[]>;
  /** The address of a printer's live camera (an MJPEG stream an <img> shows), where the page can show it. */
  cameraUrl?(printerId: string): string;
  /** This PC's queue folder and the orders in it (see src/main/queue-folder.ts). */
  queueFolder?(): Promise<{ folder: string | null; orders: FolderOrder[]; error?: string }>;
  setQueueFolder?(folder: string | null): Promise<void>;
  /** Brings orders from the queue folder into the Inbox; how many parts came in. */
  importOrders?(ids: string[]): Promise<number>;
  /** A native folder picker, where this PC's OPF has one. */
  pickFolder?(): Promise<string | null>;
  /** Opens model files on this PC in OPF Slicer's Prepare. */
  openInSlicer?(files: string[]): Promise<void>;
  snapshot(): Promise<Snapshot>;
  act(name: string, ...args: unknown[]): Promise<Result<unknown>>;
  onUpdate(cb: (s: Snapshot) => void): () => void;
  /** Opens the system file dialog. Null in the browser demo, which uses a file input instead. */
  openModels: (() => Promise<ModelFile[]>) | null;
  /** Picks a slicer profile .json. Null in the browser demo. */
  pickProfile: (() => Promise<string | null>) | null;
  slice(req: SliceRequest): Promise<Result<SliceResult>>;
  loadDemo(): Promise<void>;
  /** A newer OPF on GitHub, when this copy runs from its git folder. */
  updateState(): Promise<UpdateInfo | null>;
  onUpdateReady(cb: (u: UpdateInfo) => void): () => void;
  /** What changed since OPF was last opened; empty after the first call. */
  whatsNew(): Promise<Change[]>;
  /** Close, update through the launcher, and open again. */
  restart(): Promise<void>;
  /** Printers on the local network, for Add a printer (about seven seconds). */
  discover?(): Promise<FoundPrinter[]>;
  /** From the small OPF by the clock: open the full OPF (OPF Slicer, or the farm window). */
  openFull?: () => Promise<void>;
  isDemo: boolean;
}

export interface FarmConnectionConfig {
  mode: "local" | "host" | "client";
  address: string;
  token: string;
}

/** An order found in this PC's queue folder. */
export interface FolderOrder {
  id: string; folder: string; name: string; ref: string | null; notes: string | null; due: string | null;
  parts: { path: string; name: string; qty: number; material: string | null; color: string | null }[];
  imported: boolean; ready: boolean;
}

/** A shared farm another PC or Home Assistant offers on the local network. */
export interface FoundFarm {
  address: string;
  /** The computer's name; null for a farm from before OPF 0.2.10, which does not say. */
  name: string | null;
  kind: "pc" | "home-assistant" | null;
}

export interface FarmConnectionInfo extends FarmConnectionConfig {
  addresses: string[];
  localPrinters: number;
  runtimeId: string;
}
