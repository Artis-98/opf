// What an installed OPF offers: one update, one button.
//
// A newer installer wins and is the only thing offered; the small farm update (farm-update.ts) that goes
// with it is fetched quietly beside it, so OPF is fully up to date after that one install. Without a newer
// installer the small farm update is offered by itself.

import { join } from "node:path";
import { checkFarmUpdate, installFarmUpdate, readState } from "./farm-update";
import { checkForRelease, downloadInstaller, isNewer, type UpdateState } from "./updater";

/** GitHub's API allows 60 questions an hour per address, shared by every PC there. */
const RELEASE_EVERY = 60 * 60_000;

/** The parts that reach GitHub, replaced in tests. */
export const online = { checkForRelease, checkFarmUpdate, installFarmUpdate, downloadInstaller };

export interface InstalledCopy {
  /** The farm version running, and the one the installer put here. */
  running: string;
  installed: string;
  deps: string;
  userData: string;
  windows: boolean;
  /** Shows what is happening while it downloads. */
  publish(state: UpdateState | null): void;
}

/** Makes the check that runs every few minutes: it answers what to offer now, or null when up to date. */
export function installedChecker(copy: InstalledCopy, net = online, now = () => Date.now()): () => Promise<UpdateState | null> {
  let release: UpdateState | null = null;
  let askedAt: number | null = null;
  /** The installer offer, once it is downloaded or its download failed; asked again with the next release check. */
  let offer: UpdateState | null = null;

  return async () => {
    if (askedAt === null || now() - askedAt >= RELEASE_EVERY) {
      askedAt = now();
      try {
        const found = await net.checkForRelease(copy.installed);
        if (found?.version !== release?.version || !offer?.installer) offer = null;
        release = found;
      } catch { /* offline or too many questions: what was known still counts */ }
    }

    const farm = await net.checkFarmUpdate(copy.running, copy.deps, copy.userData).catch(() => null);
    const farmHere = () => readState(copy.userData)?.version === farm?.version;

    if (release) {
      if (!offer) {
        const found = release;
        if (copy.windows && found.installerUrl) {
          const shown = { ...found, download: undefined };
          copy.publish({ ...shown, downloading: true });
          offer = await net.downloadInstaller(found.installerUrl, found.installerSize, join(copy.userData, "installer")).then(
            (installer) => ({ ...shown, ready: true, installer }),
            () => found, // the download page still has it
          );
        } else offer = found;
      }
      // Only one newer than the installer: an older one would not run after the install.
      if (farm && isNewer(farm.version, release.version ?? copy.installed) && !farmHere()) {
        await net.installFarmUpdate(farm, copy.userData, copy.running).catch(() => {});
      }
      return offer;
    }

    if (!farm) return null;
    const update = { behind: Math.max(1, farm.changes.length), changes: farm.changes.length ? farm.changes : [{ subject: `OPF farm ${farm.version}`, body: "" }] };
    // Already downloaded: the button stays as it is, no "downloading" again every few minutes.
    if (!farmHere()) {
      copy.publish({ ...update, downloading: true });
      try {
        await net.installFarmUpdate(farm, copy.userData, copy.running);
      } catch (e) {
        copy.publish(null);
        throw e;
      }
    }
    return { ...update, ready: true };
  };
}
