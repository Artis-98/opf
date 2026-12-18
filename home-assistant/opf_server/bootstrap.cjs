// Supervisor retains /data across restarts, upgrades and backups.
const fs = require("node:fs");
const path = require("node:path");

const dataDir = process.env.OPF_DATA || "/data";
const options = JSON.parse(fs.readFileSync(path.join(dataDir, "options.json"), "utf8"));
if (typeof options.access_code !== "string" || options.access_code.trim().length < 16) {
  throw new Error("Set an OPF access code of at least 16 characters in the app configuration, then start again.");
}
const timezone = options.timezone || process.env.TZ || "UTC";
try { new Intl.DateTimeFormat("en", { timeZone: timezone }).format(); }
catch { throw new Error("Choose a valid timezone, for example Europe/Riga, in the app configuration."); }
process.env.TZ = timezone;
process.env.OPF_DATA = dataDir;
process.env.OPF_HA_ENABLED = "1";
process.env.OPF_HA_NOTIFY_SERVICES = JSON.stringify(options.notify_services || []);
process.env.OPF_HA_PERSISTENT = String(options.persistent_notifications !== false);
process.env.OPF_HA_SENSORS = String(options.publish_sensors !== false);

const farmFile = path.join(dataDir, "farm.json");
const farm = fs.existsSync(farmFile) ? JSON.parse(fs.readFileSync(farmFile, "utf8")) : { version: 1, printers: [], settings: {} };
farm.settings.api = { enabled: true, port: 7878, token: options.access_code.trim() };
fs.writeFileSync(farmFile + ".tmp", JSON.stringify(farm, null, 2), { mode: 0o600 });
fs.renameSync(farmFile + ".tmp", farmFile);
process.argv.push("--lan");
require("./out/main/server.js");
