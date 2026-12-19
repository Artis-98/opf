import { app, BrowserWindow, dialog, ipcMain, powerMonitor, shell } from "electron";
import { execFile, spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { FarmService } from "../core/farm";
import { demoFarm } from "../core/demo";
import type { SimScenario } from "../core/simulator";
import type { DriverFactory } from "../core/driver";
import type { Result, SliceRequest } from "../preload/api";
import { makeDriverFactory } from "./drivers";
import { slicePlate } from "./slicer";
import { startHost, type Host } from "./host";
import type { UpdateHooks } from "./api";
import { changesSinceLastRun, checkForRelease, checkForUpdate, downloadInstaller, isCheckout, restartThroughLauncher, runInstaller, type Change, type UpdateState } from "./updater";
import { checkFarmUpdate, installFarmUpdate, markGood, readState } from "./farm-update";
import { slicerExe, startMini, type Mini } from "./mini";
import { discoverPrinters } from "./discover";
import { findFarms } from "./farm-network";
import icon from "../../resources/icon.png?asset";
import trayIcon from "../../resources/tray.png?asset";
import mcpScript from "../../mcp/opf-mcp.cjs?raw";


let mini: Mini | null = null;
let farm: FarmService;
// Started without a window (launch.cjs --background, by OPF Slicer, the desktop icon or Windows
// starting): the farm, its web page, and the small OPF by the clock. Closing OPF's window, or OPF
// Slicer, leaves the farm running there; its menu quits OPF.
const background = process.argv.includes("--background");
let host: Host;
let demoScenarios: Record<string, SimScenario> = {};

// Simulated printers from "Try the demo farm" start mid-print, the way the demo shows them.
const factory: DriverFactory = makeDriverFactory(() => farm?.settings.simSpeed ?? 1, () => demoScenarios);

const ok = <T>(value: T): Result<T> => ({ ok: true, value });
const fail = (e: unknown): Result<never> => ({ ok: false, error: (e as Error)?.message ?? String(e) });

/**
 * OPF's window is OPF Slicer. The farm has no window of its own (the standalone one is gone for good): it runs
 * by the clock and serves the page OPF Slicer's Farm and Timeline tabs show. A PC without OPF Slicer gets that
 * page in its browser.
 */
function showWindow() {
  const slicer = slicerExe();
  if (slicer) {
    // OPF Slicer runs one window: starting it again brings that one forward.
    spawn(slicer, [], { cwd: dirname(slicer), detached: true, stdio: "ignore" }).unref();
    return;
  }
  void shell.openExternal(`http://127.0.0.1:${farm?.settings.api.port ?? 7878}/`);
}
const openFull = showWindow;

/** To every OPF window: the farm window and the small one by the clock. */
function broadcast(channel: string, value: unknown) {
  for (const w of BrowserWindow.getAllWindows()) w.webContents.send(channel, value);
}

// One OPF at a time. A second start (say, the desktop icon while OPF is open) brings the window
// forward; OPF Slicer starting it again (--background) changes nothing.
if (!app.requestSingleInstanceLock()) app.quit();
app.on("second-instance", (_e, argv) => {
  if (app.isReady() && !argv.includes("--background")) showWindow();
});

/** The farm version running: a small farm update's (boot.ts says which), otherwise the installed one. */
const running = process.env.OPF_FARM_UPDATE || app.getVersion();

/**
 * Updates. A copy running from its git folder (started by OPF.bat) pulls and restarts itself. An
 * installed copy asks GitHub now and then: a small farm update is downloaded and offered as a restart
 * (farm-update.ts); a new installer is offered as its download page.
 * The window asks over IPC; the web page (in OPF Slicer, or a browser) over the local web server.
 */
/** OPF's own updates, for the windows, the local API and the tray menu. */
export interface Updates extends UpdateHooks {
  state(): UpdateState;
  cameUp(): void;
  /** Look now (the tray's Check for updates). False when GitHub could not be reached. */
  checkNow(): Promise<boolean>;
  /** Called whenever what is offered changes, so the tray menu can say it. */
  onChange(cb: () => void): void;
}

function watchForUpdates(): Updates {
  const root = app.getAppPath();
  const userData = app.getPath("userData");
  let state: UpdateState | null = null;
  let whatsNew: Change[] = [];
  const fromGit = !app.isPackaged && isCheckout(root);
  const runtimeId = `${process.pid}-${Date.now()}`;
  const info = (): UpdateState => ({ behind: 0, changes: [], ...state,
    runningVersion: running, installedVersion: app.getVersion(), runtimeId });
  const changed = new Set<() => void>();
  const publish = (next: UpdateState | null) => {
    state = next;
    broadcast("opf:updateReady", info());
    for (const cb of changed) cb();
  };
  // A copy that does not update itself (run from a folder, not git) has nothing to look for.
  let check = async () => true;
  const hooks: Updates = {
    checkNow: () => check(),
    onChange: (cb) => void changed.add(cb),
    state: info,
    whatsNew: () => {
      const w = whatsNew;
      whatsNew = [];
      return w;
    },
    restart: () => {
      if (state?.downloading) return;
      if (state?.installer) {
        runInstaller(state.installer, slicerExe());
        app.quit();
        return;
      }
      if (state?.download) {
        void shell.openExternal(state.download);
        return;
      }
      if (state?.ready) {
        // The same way it was started (in the background or not); boot.ts then runs the update.
        app.relaunch({ args: process.argv.slice(1) });
        app.quit();
        return;
      }
      if (!fromGit) return;
      // Without its window when none is open: the small OPF by the clock comes back by itself.
      restartThroughLauncher(root, true);
      app.quit();
    },
    /** The farm is up: a small update that started it works, and what it changed is shown once. */
    cameUp: () => {
      if (!app.isPackaged) return;
      try {
        const changes = markGood(userData, process.env.OPF_FARM_UPDATE);
        if (changes.length) whatsNew = changes;
      } catch { /* counted again next start */ }
    },
  };
  ipcMain.handle("opf:updateState", hooks.state);
  ipcMain.handle("opf:whatsNew", hooks.whatsNew);
  ipcMain.handle("opf:restart", hooks.restart);
  if (!fromGit && !app.isPackaged) return hooks;
  if (fromGit) changesSinceLastRun(root, join(userData, "version.json")).then((c) => (whatsNew = c), () => {});

  /** Installed: a small farm update first (downloaded right away), otherwise a newer installer. */
  let releaseCheckedAt = 0;
  const checkInstalled = async (): Promise<UpdateState | null> => {
    const m = await checkFarmUpdate(running, __OPF_DEPS__, userData).catch(() => null);
    if (m) {
      const update = { behind: Math.max(1, m.changes.length), changes: m.changes.length ? m.changes : [{ subject: `OPF farm ${m.version}`, body: "" }] };
      // Already downloaded: the button stays as it is, no "downloading" again every few minutes.
      if (readState(userData)?.version !== m.version) {
        publish({ ...update, downloading: true });
        try {
          await installFarmUpdate(m, userData, running);
        } catch (e) {
          publish(null);
          throw e;
        }
      }
      return { ...update, ready: true };
    }
    // GitHub's API allows 60 questions an hour per address, shared by every PC there: the installer once an hour.
    if (state?.download || state?.installer || Date.now() - releaseCheckedAt < 60 * 60_000) return state;
    releaseCheckedAt = Date.now();
    const release = await checkForRelease(app.getVersion());
    if (!release?.installerUrl || process.platform !== "win32") return release;
    // Windows: the new installer comes down now, so the button next to the version installs it at once.
    publish({ ...release, download: undefined, downloading: true });
    try {
      const installer = await downloadInstaller(release.installerUrl, release.installerSize, join(userData, "installer"));
      return { ...release, download: undefined, ready: true, installer };
    } catch {
      return release; // the download page still has it
    }
  };
  let looking: Promise<boolean> | null = null;
  check = () =>
    (looking ??= (fromGit ? checkForUpdate(root) : checkInstalled()).then(
      (s) => {
        publish(s);
        return true;
      },
      () => false, // offline: try again later
    ).finally(() => (looking = null)));
  setTimeout(check, 15_000);
  // Every 3 minutes, installed or run from git, so the update button next to the version shows soon after
  // an update is published; and soon after the PC wakes up.
  setInterval(check, 3 * 60_000);
  powerMonitor.on("resume", () => setTimeout(check, 30_000));
  return hooks;
}

/**
 * Where OPF's launcher is, for OPF Slicer to start OPF. The launcher writes this each time it runs;
 * this covers a copy updated by an older launcher, which did not.
 */
function recordLauncher() {
  const root = app.getAppPath();
  const file = join(app.getPath("userData"), "launcher.json");
  if (app.isPackaged || !isCheckout(root) || existsSync(file)) return;
  execFile(process.platform === "win32" ? "where" : "which", ["node"], { windowsHide: true }, (err, out) => {
    const node = out?.split(/\r?\n/)[0]?.trim();
    if (err || !node) return;
    try {
      writeFileSync(file, JSON.stringify({ node, script: join(root, "scripts", "launch.cjs"), root }, null, 2));
    } catch { /* the Farm tab then asks to start OPF from its icon */ }
  });
}

/** OPF's MCP server for AI agents, as a plain file in OPF's settings folder: the installed copy is packed. */
function writeMcpScript() {
  const file = join(app.getPath("userData"), "opf-mcp.cjs");
  try {
    if (!existsSync(file) || readFileSync(file, "utf8") !== mcpScript) writeFileSync(file, mcpScript);
  } catch { /* the folder is busy: next start */ }
}

app.whenReady().then(() => {
  recordLauncher();
  writeMcpScript();
  const updates = watchForUpdates();
  host = startHost({ dataDir: app.getPath("userData"), factory, uiRoot: join(__dirname, "../renderer"), updates, onConnectionChange: () => { app.relaunch({ args: process.argv.slice(1) }); app.quit(); },
    pickFolder: async () => { const r = await dialog.showOpenDialog({ title: "Choose the queue folder", properties: ["openDirectory"] }); return r.canceled ? null : r.filePaths[0] ?? null; },
    // OPF Slicer runs one window: started with files, it opens them in that window's Prepare.
    openInSlicer: (files) => {
      const slicer = slicerExe();
      const models = files.filter((f) => /\.(stl|3mf|step|stp|obj)$/i.test(f) && existsSync(f));
      if (slicer && models.length) spawn(slicer, models, { cwd: dirname(slicer), detached: true, stdio: "ignore" }).unref();
    },
  });
  farm = host.farm;
  host.subscribe((s) => broadcast("opf:update", s));

  ipcMain.handle("opf:snapshot", () => host.snapshot());
  ipcMain.handle("opf:farmConnection", () => host.connection.info());
  ipcMain.handle("opf:findFarms", () => findFarms());
  ipcMain.handle("opf:configureFarm", async (_event, config) => { try { await host.connection.configure(config); return ok(null); } catch (e) { return fail(e); } });
  ipcMain.handle("opf:discover", async () => {
    if (host.connection.info().mode === "client") return (await fetch('http://127.0.0.1:' + farm.settings.api.port + '/api/v1/ui/discover')).json();
    return discoverPrinters();
  });
  ipcMain.handle("opf:act", (_e, name: string, args: unknown[]) => host.runAction(name, args));

  ipcMain.handle("opf:openModels", async () => {
    const r = await dialog.showOpenDialog({
      title: "Add models to the plate",
      properties: ["openFile", "multiSelections"],
      filters: [{ name: "3D models", extensions: ["stl", "3mf", "obj"] }],
    });
    if (r.canceled) return [];
    return Promise.all(r.filePaths.map(async (p) => ({ name: basename(p), path: p, data: new Uint8Array(await readFile(p)) })));
  });

  ipcMain.handle("opf:pickProfile", async () => {
    const r = await dialog.showOpenDialog({
      title: "Choose a profile exported from Bambu Studio or OrcaSlicer",
      properties: ["openFile"],
      filters: [{ name: "Slicer profile", extensions: ["json"] }],
    });
    return r.canceled ? null : r.filePaths[0];
  });

  ipcMain.handle("opf:slice", async (_e, req: SliceRequest) => {
    try {
      const printer = host.snapshot().data.printers.find((p) => p.id === req.printerId);
      const result = await slicePlate(
        { name: req.name, objects: req.objects, profile: printer?.slicing ?? null },
        host.slicer(),
        join(app.getPath("userData"), "sliced"),
      );
      return ok(result);
    } catch (e) {
      return fail(e);
    }
  });

  ipcMain.handle("opf:loadDemo", () => {
    const d = demoFarm();
    demoScenarios = d.scenarios;
    // Keep the real API token so connected systems keep working.
    d.data.settings.api = { ...host.snapshot().data.settings.api };
    return host.runAction("replaceData", [d.data]);
  });

  app.on("before-quit", () => host.shutdown());

  mini = startMini(host, {
    icon,
    trayIcon,
    preload: join(__dirname, "../preload/index.js"),
    page: { url: process.env.ELECTRON_RENDERER_URL, file: join(__dirname, "../renderer/index.html") },
    openFull,

    hasSlicer: () => slicerExe() !== null,
    updates,
  });
  ipcMain.handle("opf:openFull", () => {
    mini?.hidePopup();
    openFull();
  });

  if (!background) showWindow();
  updates.cameUp();
  app.on("activate", showWindow);
});

app.on("window-all-closed", () => {
  // The farm has no window of its own: closing the popup by the clock leaves it running; its menu quits OPF.
});
