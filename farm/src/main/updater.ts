// Keeping a copy of OPF that runs from a git checkout up to date.
//
// OPF started with the launcher (OPF.bat / scripts/launch.cjs) runs straight
// from its git folder. While it is open it asks GitHub every few minutes
// whether there is something newer; the window then offers a Restart, and the
// launcher pulls, rebuilds and opens the new version. After an update the
// window lists what changed since the last time it was opened, from the
// commit messages.

import { execFile, spawn } from "node:child_process";
import { createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { join } from "node:path";

export interface Change {
  subject: string;
  body: string;
}

export interface UpdateState {
  /** Commits on GitHub that this copy does not have yet. */
  behind: number;
  changes: Change[];
  /** The version of the new installer. */
  version?: string;
  /** A new installer: the page to download it from. */
  download?: string;
  /** A newer installer on GitHub (Windows): where to download it, and its size. */
  installerUrl?: string;
  installerSize?: number;
  /** That installer, downloaded: Restart closes OPF, installs it and opens OPF again. */
  installer?: string;
  /** An installed copy has downloaded a small farm update (farm-update.ts): Restart runs it. */
  ready?: boolean;
  downloading?: boolean;
  runningVersion?: string;
  installedVersion?: string;
  runtimeId?: string;
}

/** Where the installer is offered. */
export const DOWNLOAD_PAGE = "https://opf.iiteg.com/";

/** "0.2.10" is newer than "0.2.9". Anything after a dash ("0.3.0-beta") is ignored. */
export function isNewer(version: string, than: string): boolean {
  const parts = (v: string) => v.replace(/^v/i, "").split("-")[0].split(".").map((n) => parseInt(n, 10) || 0);
  const a = parts(version), b = parts(than);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
  }
  return false;
}

/** For an installed copy: the newest release on GitHub, when it is newer than this one. Null when up to date. */
export async function checkForRelease(current: string, repo = "Artis-98/opf"): Promise<UpdateState | null> {
  const r = await fetch(`https://api.github.com/repos/${repo}/releases/latest`, {
    headers: { Accept: "application/vnd.github+json", "User-Agent": "OPF" },
    signal: AbortSignal.timeout(20_000),
  });
  if (!r.ok) throw new Error(`GitHub answered ${r.status}`);
  const release = (await r.json()) as { tag_name?: string; body?: string | null; assets?: { name?: string; browser_download_url?: string; size?: number }[] };
  const latest = (release.tag_name ?? "").replace(/^v/i, "");
  if (!latest || !isNewer(latest, current)) return null;
  const summary = (release.body ?? "").trim().split(/\n\s*\n/)[0]?.replace(/\s*\n\s*/g, " ") ?? "";
  const setup = release.assets?.find((a) => /^OPF_Setup_[0-9.]+_x64\.exe$/i.test(a.name ?? "") && a.browser_download_url);
  return { behind: 1, version: latest, changes: [{ subject: `OPF ${latest} is out`, body: summary }], download: DOWNLOAD_PAGE,
    ...(setup ? { installerUrl: setup.browser_download_url, installerSize: setup.size } : {}) };
}

/** Downloads a new installer into dir (once: a complete one already there is kept), and returns its path. */
export async function downloadInstaller(url: string, size: number | undefined, dir: string): Promise<string> {
  const name = decodeURIComponent(new URL(url).pathname.split("/").pop() ?? "OPF_Setup.exe");
  if (!/^OPF_Setup_[0-9.]+_x64\.exe$/i.test(name)) throw new Error("Not an OPF installer");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, name);
  if (existsSync(file) && (!size || statSync(file).size === size)) return file;
  // Older installers go: only the newest is kept.
  for (const old of readdirSync(dir)) if (old !== name) rmSync(join(dir, old), { force: true });
  const r = await fetch(url, { headers: { "User-Agent": "OPF" }, signal: AbortSignal.timeout(60 * 60_000) });
  if (!r.ok || !r.body) throw new Error(`GitHub answered ${r.status}`);
  await pipeline(Readable.fromWeb(r.body as import("node:stream/web").ReadableStream), createWriteStream(file + ".part"));
  if (size && statSync(file + ".part").size !== size) throw new Error("The installer did not download completely.");
  renameSync(file + ".part", file);
  return file;
}

/**
 * The script that installs a downloaded installer. OPF Slicer closes first, because it starts the farm again when
 * the farm is gone: asked nicely, then after 15 seconds by force. Then the farm, then the installer runs
 * silently (Windows asks to allow it), and OPF Slicer opens again and starts the new farm.
 */
export function installScript(installer: string, slicer: string | null): string {
  const sys = "%SystemRoot%\\System32\\";
  return [
    "@echo off",
    `${sys}taskkill.exe /IM OPF.exe >nul 2>nul`,
    "set /a tries=0",
    ":closing",
    `${sys}ping.exe -n 2 127.0.0.1 >nul`,
    `${sys}tasklist.exe /FI "IMAGENAME eq OPF.exe" /NH 2>nul | ${sys}find.exe /I "OPF.exe" >nul || goto closed`,
    "set /a tries+=1",
    "if %tries% lss 15 goto closing",
    `${sys}taskkill.exe /F /IM OPF.exe >nul 2>nul`,
    ":closed",
    // The farm quits by itself; this is for one that has not, or one OPF Slicer started again just before closing.
    `${sys}ping.exe -n 3 127.0.0.1 >nul`,
    `${sys}taskkill.exe /F /IM OPF-Farm.exe >nul 2>nul`,
    `${sys}ping.exe -n 2 127.0.0.1 >nul`,
    // start: through the shell, so Windows can ask for the installer's permission.
    `start "" /wait "${installer}" /S`,
    ...(slicer ? [`if exist "${slicer}" start "" "${slicer}"`] : []),
    "",
  ].join("\r\n");
}

/** Runs installScript() on its own, so it carries on when this farm closes. */
export function runInstaller(installer: string, slicer: string | null) {
  const script = join(tmpdir(), "opf-update.cmd");
  writeFileSync(script, installScript(installer, slicer));
  spawn("cmd.exe", ["/c", script], { detached: true, stdio: "ignore", windowsHide: true }).unref();
}

function git(root: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("git", args, { cwd: root, timeout: 60_000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(new Error(stderr.trim() || err.message));
      else resolve(stdout);
    });
  });
}

export function isCheckout(root: string): boolean {
  return existsSync(join(root, ".git"));
}

const SEP_FIELD = "\x1f";
const SEP_RECORD = "\x1e";

function parseLog(out: string): Change[] {
  return out
    .split(SEP_RECORD)
    .map((r) => r.trim())
    .filter(Boolean)
    .map((r) => {
      const [subject, body = ""] = r.split(SEP_FIELD);
      // Keep the first paragraph of the body: the plain-words summary. Drop trailers.
      const para = body.trim().split(/\n\s*\n/)[0] ?? "";
      const clean = /^(Co-Authored-By|Claude-Session|Signed-off-by):/im.test(para) ? "" : para.replace(/\s*\n\s*/g, " ");
      return { subject: subject.trim(), body: clean };
    });
}

const LOG_FORMAT = `--format=%s${SEP_FIELD}%b${SEP_RECORD}`;

/** Fetch from GitHub and say what this copy is missing. Null when up to date. */
export async function checkForUpdate(root: string): Promise<UpdateState | null> {
  await git(root, ["fetch", "--quiet", "origin"]);
  const branch = (await git(root, ["rev-parse", "--abbrev-ref", "HEAD"])).trim();
  // Only what changed in the farm's own folder: in the OPF repository the slicer lives beside it.
  const changes = parseLog(await git(root, ["log", LOG_FORMAT, "-n", "30", `HEAD..origin/${branch}`, "--", "."]));
  return changes.length ? { behind: changes.length, changes } : null;
}

/**
 * What changed since OPF was last opened, newest first. The first run only
 * records where it is and reports nothing.
 */
export async function changesSinceLastRun(root: string, stateFile: string): Promise<Change[]> {
  const head = (await git(root, ["rev-parse", "HEAD"])).trim();
  let seen: string | null = null;
  try {
    seen = JSON.parse(readFileSync(stateFile, "utf8")).seen ?? null;
  } catch { /* first run */ }
  writeFileSync(stateFile, JSON.stringify({ seen: head }));
  if (!seen || seen === head) return [];
  try {
    return parseLog(await git(root, ["log", LOG_FORMAT, "-n", "30", `${seen}..${head}`, "--", "."]));
  } catch {
    return []; // the old commit is gone (history rewritten): nothing sensible to show
  }
}

/**
 * Start the launcher, which waits for this OPF to close, updates, and opens OPF again the way it
 * was: in the background (for OPF Slicer) out of sight, or with its own window.
 */
export function restartThroughLauncher(root: string, background = false) {
  const args = [join(root, "scripts", "launch.cjs"), "--wait", background ? "--background" : "--window"];
  const child = spawn(process.platform === "win32" ? "node.exe" : "node", args, {
    cwd: root,
    detached: true,
    stdio: "ignore",
    windowsHide: true,
  });
  child.unref();
}
