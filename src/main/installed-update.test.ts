import { afterAll, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installedChecker, online } from "./installed-update";
import { writeState, type FarmManifest } from "./farm-update";
import { installScript, type UpdateState } from "./updater";
import { updateLabel } from "../renderer/src/format";

const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

const farm = (version: string) => ({ version, file: "f.zip", sha256: "", deps: "d", sig: "", changes: [{ subject: `Farm ${version}`, body: "" }] }) as FarmManifest;
const release = (version: string): UpdateState => ({ behind: 1, version, changes: [{ subject: `OPF ${version} is out`, body: "" }], download: "https://opf.iiteg.com/", installerUrl: `https://x/OPF_Setup_${version}_x64.exe`, installerSize: 1 });

function setup(on: { release?: string; farm?: string }) {
  const userData = mkdtempSync(join(tmpdir(), "opf-inst-"));
  dirs.push(userData);
  let time = 0;
  const shown: (UpdateState | null)[] = [];
  const net = {
    checkForRelease: vi.fn(async () => (on.release ? release(on.release) : null)),
    checkFarmUpdate: vi.fn(async () => (on.farm ? farm(on.farm) : null)),
    installFarmUpdate: vi.fn(async (m: FarmManifest) => writeState(userData, { version: m.version, tries: 0, good: false })),
    downloadInstaller: vi.fn(async () => "C:\\OPF_Setup.exe"),
  };
  const check = installedChecker({ running: "0.3.1", installed: "0.3.1", deps: "d", userData, windows: true, publish: (s) => shown.push(s) },
    net as unknown as typeof online, () => time);
  return { on, net, shown, check, later: (minutes: number) => { time += minutes * 60_000; } };
}

describe("one update, one button", () => {
  it("offers only the installer when there is one, and fetches the farm update beside it", async () => {
    const t = setup({ release: "0.4.0", farm: "0.4.1" });
    const s = (await t.check())!;
    expect(s).toMatchObject({ behind: 1, version: "0.4.0", ready: true, installer: "C:\\OPF_Setup.exe" });
    expect(updateLabel(s)).toBe("Update ready · Install");
    expect(t.net.installFarmUpdate).toHaveBeenCalledTimes(1);
    // Never the farm update on its own, not even while things download.
    expect(t.shown.map((x) => x?.version)).toEqual(["0.4.0"]);
    // A few minutes later: the same offer, nothing downloaded again.
    t.later(3);
    expect(await t.check()).toEqual(s);
    expect(t.net.checkForRelease).toHaveBeenCalledTimes(1);
    expect(t.net.downloadInstaller).toHaveBeenCalledTimes(1);
    expect(t.net.installFarmUpdate).toHaveBeenCalledTimes(1);
  });

  it("leaves a farm update out when the installer already has it", async () => {
    const t = setup({ release: "0.4.0", farm: "0.4.0" });
    expect((await t.check())?.installer).toBeTruthy();
    expect(t.net.installFarmUpdate).not.toHaveBeenCalled();
  });

  it("offers the farm update by itself without a newer installer", async () => {
    const t = setup({ farm: "0.3.2" });
    const s = (await t.check())!;
    expect(s.installer).toBeUndefined();
    expect(updateLabel(s)).toBe("Update ready · Restart");
  });

  it("turns a farm update into the installer when one comes out, within the hour", async () => {
    const t = setup({ farm: "0.3.2" });
    await t.check();
    t.on.release = "0.4.0";
    t.later(30);
    expect((await t.check())?.installer).toBeUndefined();
    t.later(31);
    expect((await t.check())?.installer).toBeTruthy();
    t.on.release = "0.4.1";
    t.later(61);
    expect((await t.check())?.version).toBe("0.4.1");
  });

  it("gives the download page when the installer does not download, and tries again an hour later", async () => {
    const t = setup({ release: "0.4.0" });
    t.net.downloadInstaller.mockRejectedValueOnce(new Error("offline"));
    expect(updateLabel((await t.check())!)).toBe("OPF 0.4.0 is out · Download");
    t.later(61);
    expect((await t.check())?.installer).toBeTruthy();
  });

  it("says nothing when up to date, or offline", async () => {
    const t = setup({});
    expect(await t.check()).toBeNull();
    t.net.checkForRelease.mockRejectedValue(new Error("403"));
    t.net.checkFarmUpdate.mockRejectedValue(new Error("offline"));
    t.later(61);
    expect(await t.check()).toBeNull();
  });
});

describe("installing", () => {
  it("closes OPF Slicer, then the farm, before the installer runs", () => {
    const s = installScript("C:\\new.exe", "C:\\OPF\\OPF.exe");
    const at = (x: string) => { const i = s.indexOf(x); expect(i, x).toBeGreaterThan(-1); return i; };
    expect(at("taskkill.exe /IM OPF.exe")).toBeLessThan(at("taskkill.exe /F /IM OPF.exe"));
    expect(at("taskkill.exe /F /IM OPF.exe")).toBeLessThan(at("taskkill.exe /F /IM OPF-Farm.exe"));
    expect(at("taskkill.exe /F /IM OPF-Farm.exe")).toBeLessThan(at('"C:\\new.exe" /S'));
    expect(at('"C:\\new.exe" /S')).toBeLessThan(at('start "" "C:\\OPF\\OPF.exe"'));
  });
});
