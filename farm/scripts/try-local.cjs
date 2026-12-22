// Tries this folder's farm on this PC, without GitHub: npm run try
//
// Builds it, closes the farm that is running, and starts this one in the background in its place. OPF Slicer's
// Farm and Timeline tabs then show it by themselves, with the same settings and printers. Committed or not makes
// no difference. npm run try -- --stop puts the installed OPF's farm back.

const { spawn, spawnSync } = require("child_process");
const fs = require("fs");
const path = require("path");

const root = path.join(__dirname, "..");
const settings = path.join(process.env.APPDATA || "", "OPF");
const json = (file) => { try { return JSON.parse(fs.readFileSync(path.join(settings, file), "utf8")); } catch { return null; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const port = json("farm.json")?.settings?.api?.port ?? 7878;

/** The program id of the farm that answers now, or null. */
async function answering() {
  try {
    const u = await (await fetch(`http://127.0.0.1:${port}/api/v1/ui/update`, { signal: AbortSignal.timeout(1500) })).json();
    return parseInt(u?.runtimeId, 10) || null;
  } catch {
    return null;
  }
}

/** OPF Slicer starts the installed farm when none answers, and the first one up stays: so tried again. */
async function replaceWith(exe, args) {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  for (let i = 0; i < 4; i++) {
    // One run from a folder is called electron.exe, so whichever answers is closed by its id.
    const old = await answering();
    if (old) spawnSync("taskkill", ["/F", "/T", "/PID", String(old)], { windowsHide: true });
    spawnSync("taskkill", ["/F", "/IM", "OPF-Farm.exe"], { windowsHide: true });
    const child = spawn(exe, args, { cwd: path.dirname(exe), detached: true, stdio: "ignore", env });
    child.unref();
    for (let s = 0; s < 20; s++) {
      await sleep(1000);
      const pid = await answering();
      if (pid === child.pid) return true;
      if (pid) break;
    }
  }
  return false;
}

async function main() {
  if (process.platform !== "win32") throw new Error("This is for the Windows PC with OPF installed.");
  if (process.argv.includes("--stop")) {
    const slicer = json("slicer.json")?.exe ?? "C:\\Program Files\\OPF\\OPF.exe";
    const farm = path.join(path.dirname(slicer), "farm", "OPF-Farm.exe");
    if (!fs.existsSync(farm)) throw new Error(`No installed farm at ${farm}`);
    if (!(await replaceWith(farm, ["--background"]))) throw new Error("The installed farm did not start. Open OPF Slicer: it starts it.");
    return console.log("The installed OPF's farm runs again.");
  }
  const build = spawnSync(process.execPath, [path.join(root, "node_modules", "electron-vite", "bin", "electron-vite.js"), "build"], { cwd: root, stdio: ["ignore", "ignore", "inherit"], windowsHide: true });
  if (build.status !== 0) throw new Error("Building failed: the running farm was left as it is.");
  require("./ensure-electron.cjs").ensureElectron();
  const exe = require("./branded-electron.cjs").brandedElectron(require("electron"), console.log);
  if (!(await replaceWith(exe, [root, "--background"]))) throw new Error("This farm did not start. Put the installed one back with: npm run try -- --stop");
  console.log(`This folder's farm runs now, on http://127.0.0.1:${port}/ and in OPF Slicer's Farm tab.\nPut the installed one back with: npm run try -- --stop`);
}

main().catch((e) => { console.error(e.message); process.exitCode = 1; });
