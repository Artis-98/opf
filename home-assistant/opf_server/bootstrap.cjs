// Supervisor retains /data across restarts, upgrades and backups.
const fs = require("node:fs");
const path = require("node:path");
const { randomBytes } = require("node:crypto");

const dataDir = process.env.OPF_DATA || "/data";

/** Supervisor's API: its own info and this app's are open to every app with its token. */
async function supervisor(endpoint, body) {
  if (!process.env.SUPERVISOR_TOKEN) return null;
  try {
    const response = await fetch("http://supervisor" + endpoint, {
      method: body ? "POST" : "GET",
      headers: { Authorization: `Bearer ${process.env.SUPERVISOR_TOKEN}`, "Content-Type": "application/json" },
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
    return response.ok ? (await response.json()).data ?? {} : null;
  } catch {
    return null;
  }
}

(async () => {
  const options = JSON.parse(fs.readFileSync(path.join(dataDir, "options.json"), "utf8"));
  let code = typeof options.access_code === "string" ? options.access_code.trim() : "";
  if (!code) {
    // First start: OPF makes the code the PCs connect with and puts it in the app's Configuration tab.
    const saved = path.join(dataDir, "access-code");
    code = fs.existsSync(saved) ? fs.readFileSync(saved, "utf8").trim() : randomBytes(12).toString("hex");
    fs.writeFileSync(saved, code, { mode: 0o600 });
    const stored = await supervisor("/addons/self/options", { options: { ...options, access_code: code } });
    console.log(stored
      ? "OPF made a farm access code for your PCs. It is in this app's Configuration tab."
      : `OPF made a farm access code for your PCs: ${code}`);
  }
  if (code.length < 16) throw new Error("The farm access code must be at least 16 characters. Change it in the app's Configuration tab, or clear it and OPF makes one.");

  // Working hours and Timeline follow the timezone Home Assistant is set to.
  const timezone = (await supervisor("/info"))?.timezone || process.env.TZ || "UTC";
  process.env.TZ = timezone;
  // Supervisor's ingress connects to this app's address on the port it chose (any free one on the host network).
  const self = await supervisor("/addons/self/info");
  process.env.OPF_INGRESS_PORT = String(self?.ingress_port || 8099);
  process.env.OPF_INGRESS_HOST = self?.ip_address || "0.0.0.0";
  process.env.OPF_DATA = dataDir;
  process.env.OPF_HA_ENABLED = "1";
  process.env.OPF_HA_NOTIFY_SERVICES = JSON.stringify(options.notify_services || []);
  process.env.OPF_HA_PERSISTENT = String(options.persistent_notifications !== false);
  process.env.OPF_HA_SENSORS = String(options.publish_sensors !== false);
  console.log(`Timezone ${timezone}.`);

  const farmFile = path.join(dataDir, "farm.json");
  const farm = fs.existsSync(farmFile) ? JSON.parse(fs.readFileSync(farmFile, "utf8")) : { version: 1, printers: [], settings: {} };
  farm.settings = { ...farm.settings, api: { enabled: true, port: 7878, token: code } };
  fs.writeFileSync(farmFile + ".tmp", JSON.stringify(farm, null, 2), { mode: 0o600 });
  fs.renameSync(farmFile + ".tmp", farmFile);
  process.argv.push("--lan");
  require("./out/main/server.js");
})().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
