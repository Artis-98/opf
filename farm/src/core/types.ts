/* The farm as OPF stores it, and the live state printers report. */

export type DriverKind = "bambu" | "anycubic" | "moonraker" | "prusalink" | "octoprint" | "simulator";

export type PrinterStatus =
  | "idle" // ready, bed clear
  | "preparing" // heating, levelling
  | "printing"
  | "paused"
  | "error" // stopped by the printer and waiting for a person
  | "finished" // print done, parts still on the bed
  | "offline"
  | "stopped" // the print was stopped, from OPF or at the printer; its parts may still be on the bed
  | "sending"; // OPF is sending it a plate to start. Shown by OPF (displayStatus), never reported by a printer.

export interface PrinterConfig {
  id: string;
  name: string;
  model: string;
  driver: DriverKind;
  /** IP address or host name on the local network. */
  host?: string;
  /** Bambu serial number; the printer's MQTT topics are named after it. */
  serial?: string;
  /** Bambu LAN access code, shown on the printer's screen. */
  accessCode?: string;
  /** API key for Moonraker, PrusaLink or OctoPrint. */
  apiKey?: string;
  /** Printers without a camera, enclosure or AMS draw differently. */
  enclosed?: boolean;
  /** Slicer profiles exported from Bambu Studio or OrcaSlicer, as file paths. */
  slicing?: { machine: string; process: string; filaments: string[] } | null;
  /** For a simulated printer: what is loaded in its AMS. */
  sim?: { ams: { color: string; material: string }[] } | null;
  /** What the printer does before each plate (bed levelling, flow calibration…). Unset: OPF's defaults. */
  printOptions?: Partial<Record<"bedLevelling" | "flowCalibration" | "vibrationCompensation" | "timelapse", boolean>>;
}

/** A printer found on the local network by Add a printer's search (src/main/discover.ts). */
export interface FoundPrinter {
  driver: "bambu" | "anycubic" | "moonraker";
  host: string;
  /** The name it was given on its own screen, when it says. */
  name: string | null;
  /** OPF's model name ("Bambu Lab A1 mini"), when the code it reports is known. */
  model: string | null;
  serial?: string;
  /** Something to know before adding it, such as "in cloud mode". */
  note?: string;
}

export interface FilamentSlot {
  /** AMS unit number, or -1 for the external spool. */
  unit: number;
  slot: number;
  /** "#RRGGBB", or null when the slot is empty or unknown. */
  color: string | null;
  /** "PLA", "PETG", "PLA Matte"… as the printer reports it. */
  material: string | null;
  /** 0–100, only known for spools with an RFID tag. */
  remainPct: number | null;
  /** Bambu's filament id for the spool ("GFA00" is Bambu PLA Basic), when the printer reports one. */
  filamentId?: string;
  /** The plain material ("PLA") when `material` is a product name ("PLA Basic"). */
  type?: string;
}

export interface AmsUnit {
  id: number;
  humidity: number | null;
  tempC: number | null;
  slots: FilamentSlot[];
}

export interface Temp {
  current: number;
  target: number;
}

export interface LiveState {
  status: PrinterStatus;
  jobName: string | null;
  /** 0–1 */
  progress: number;
  remainingSec: number | null;
  layer: number | null;
  totalLayers: number | null;
  nozzle: Temp;
  bed: Temp;
  ams: AmsUnit[];
  external: FilamentSlot | null;
  /** The slot feeding right now, as "unit:slot". */
  activeSlot: string | null;
  error: string | null;
  updatedAt: number;
  /** A plate OPF is sending to the printer to start: its name and how much has arrived (0–1, null before the first part). */
  sending?: { job: string; progress: number | null } | null;
}

export interface JobFilament {
  color: string;
  material: string;
  grams: number;
  /** Which of the slicer's filaments it is (0 for the first, T0), when the sliced file says. */
  index?: number;
}

/** One plate: what a printer prints in one go. */
export interface PlateJob {
  id: string;
  name: string;
  /** Order number in whatever system sent it, e.g. "IITEG-1042". */
  ref: string | null;
  minutes: number;
  grams: number;
  filaments: JobFilament[];
  /** Path to the sliced .gcode.3mf (or .gcode) on disk, once sliced. */
  file: string | null;
  /** Which plate in a .gcode.3mf project to print, 1-based. Default 1. */
  plate?: number;
  /** The project the plate was sliced from (.3mf), sent along by OPF Slicer so the plate can be opened and changed. */
  project?: string;
  /** The printer model the plate was sliced for, e.g. "Bambu Lab A1 mini", when the file says. */
  slicedFor?: string;
  /** Top view of the plate as a data: URL. */
  thumbnail: string | null;
  /** Where the time and grams came from. An estimate is replaced when the plate is sliced. */
  source: "slicer" | "estimate" | "api";
  createdAt: number;
  /**
   * Only on the plate a printer was printing: it was stopped. "ask" until someone chooses, then "again"
   * (it goes back to the front of the queue when the bed is cleared) or "cancel".
   */
  stopped?: "ask" | "again" | "cancel";
}

export interface Shelf {
  id: string;
  name: string;
  /** Printer ids, left to right; null is an empty slot. */
  slots: (string | null)[];
}

/** Parts sent to OPF from outside, waiting to be put on a plate. */
export interface InboxItem {
  id: string;
  ref: string | null;
  name: string;
  qty: number;
  material: string | null;
  color: string | null;
  due: string | null;
  /** Where to download the model from, if the sender provided one. */
  fileUrl: string | null;
  notes: string | null;
  source: string;
  receivedAt: number;
  /** A model file from a queue folder: its path on the PC that brought it in (localPc), which can open it in OPF Slicer. */
  localFile?: string | null;
  localPc?: string | null;
}

export interface Settings {
  /** Hour of day a person is in the workshop to clear beds, 0–23. */
  workStart: number;
  /** Hour of day they leave, 1–24. */
  workEnd: number;
  /** Days someone is in, Monday first: "1111100" is weekdays only. */
  workDays: string;
  /** May a print that started in working hours run on after everyone has left? */
  overnightOk: boolean;
  /** Minutes to take parts off and start the next plate. */
  changeoverMin: number;
  api: { enabled: boolean; port: number; token: string };
  /** An outside system OPF fetches work from, such as admin.iiteg.com. */
  inboxSource: { url: string; token: string; pollSec: number } | null;
  /** Path to bambu-studio or orca-slicer; null to look in the usual places. */
  slicerPath: string | null;
  /** How fast simulated printers run: 1 is real time, 60 makes an hour take a minute. */
  simSpeed: number;
}

export interface FarmData {
  version: 1;
  shelves: Shelf[];
  printers: PrinterConfig[];
  /** What each printer is printing or has just printed and not yet been cleared. */
  current: Record<string, PlateJob | null>;
  /** Plates waiting for each printer, first is next. */
  queues: Record<string, PlateJob[]>;
  inbox: InboxItem[];
  history: { printerId: string; job: PlateJob; endedAt: number; outcome: "done" | "stopped" | "failed" }[];
  /** Ids already taken from the inbox source, so a handled order is not fetched again. */
  sourceSeen: string[];
  /**
   * Printers whose bed was confirmed clear after a print they still report as finished (Bambu Lab
   * printers do until the next print starts), by that print's name. They show as idle meanwhile.
   */
  bedCleared?: Record<string, string>;
  settings: Settings;
}

export interface SlicerInfo {
  found: boolean;
  name: string | null;
  path: string | null;
}

export interface Snapshot {
  timeline?: { timeZone: string; printers: Record<string, { jobId: string; start: string; end: string; current: boolean; tooLong?: boolean }[]> };
  connection?: { mode: "local" | "host" | "client"; address: string; connected: boolean; error?: string };
  /** A shared farm's version of `data`: a connected PC that has this version gets the snapshot without it. */
  rev?: string;
  data: FarmData;
  live: Record<string, LiveState>;
  slicer: SlicerInfo;
  demo: boolean;
}

/** What a shared farm sends a connected PC: `data` only when the PC's version (`?rev=`) is out of date. */
export type SnapshotUpdate = Omit<Snapshot, "data"> & { data?: FarmData };
