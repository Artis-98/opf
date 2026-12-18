// OPF without a window: the farm, its web page and its API, for an always-on
// PC or a Raspberry Pi. Open http://127.0.0.1:7878/ in a browser, or point a
// slicer's OctoPrint print host at it.
//
//   node out/main/server.js          this computer only
//   node out/main/server.js --lan    also other devices on the network (they need the token)
//
// The farm is kept in ~/.opf (or OPF_DATA).

import { homedir } from "node:os";
import { saveFarmConnection } from "../main/farm-network";
import { join } from "node:path";
import { makeDriverFactory } from "../main/drivers";
import { startHost, type Host } from "../main/host";
import { startIngress } from "../main/ha-ingress";
import { startHomeAssistant } from "../main/home-assistant";

const dataDir = process.env.OPF_DATA ?? join(homedir(), ".opf");
const lan = process.argv.includes("--lan");
if (lan) saveFarmConnection(dataDir, { mode: "host", address: "", token: "" });
let host: Host | null = null;
host = startHost({
  dataDir,
  factory: makeDriverFactory(() => host?.farm.settings.simSpeed ?? 1, () => ({})),
  uiRoot: process.env.OPF_UI ?? join(__dirname, "../renderer"),
  host: lan ? "0.0.0.0" : "127.0.0.1",
});
const { port } = host.farm.settings.api;
console.log(`OPF is running. Farm: http://127.0.0.1:${port}/  (data in ${dataDir})`);
if (lan) console.log(`Shared farm is available on port ${port}. Use the configured farm access code to connect.`);
const ha = process.env.OPF_HA_ENABLED === "1";
const stopIngress = ha ? startIngress(Number(process.env.OPF_INGRESS_PORT) || 8099, port, host.farm.settings.api.token, process.env.OPF_INGRESS_HOST || "0.0.0.0") : undefined;
const assistant = ha && process.env.SUPERVISOR_TOKEN ? startHomeAssistant(host, {
  token: process.env.SUPERVISOR_TOKEN,
  services: JSON.parse(process.env.OPF_HA_NOTIFY_SERVICES || "[]") as string[],
  persistent: process.env.OPF_HA_PERSISTENT !== "false",
  sensors: process.env.OPF_HA_SENSORS !== "false",
  offlineSeconds: 60,
}) : undefined;

const stop = () => {
  stopIngress?.(); assistant?.stop();
  host?.shutdown();
  process.exit(0);
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
