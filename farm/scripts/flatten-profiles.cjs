#!/usr/bin/env node
// Flattens OPF Slicer's own printer profiles into one self-contained file per printer model, so the farm can
// slice a plate for a printer that has no slicing profile of its own (POST /api/v1/plates/make).
// The installed slicer keeps its profiles packed; the command line takes a profile with no "inherits" as it is.
//
//   node scripts/flatten-profiles.cjs        reads ../resources/profiles, writes resources/profiles/<model>.json
//
// Each file: { model, machine, process, filament }, every one a complete profile (inherits and include resolved),
// for the 0.4 nozzle and the machine's default process and first default filament.
const fs = require("fs");
const path = require("path");

const SRC = path.join(__dirname, "..", "..", "resources", "profiles");
const OUT = path.join(__dirname, "..", "resources", "profiles");
// The makers OPF drives. Filaments may come from OrcaFilamentLibrary.
const VENDORS = ["BBL", "Anycubic"];
const LIBRARY = "OrcaFilamentLibrary";

function index(vendor) {
  const byName = new Map();
  const dir = path.join(SRC, vendor);
  if (!fs.existsSync(dir)) return byName;
  for (const sub of ["machine", "process", "filament"]) {
    const walk = (d) => {
      if (!fs.existsSync(d)) return;
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) walk(p);
        else if (e.name.endsWith(".json")) {
          try {
            const j = JSON.parse(fs.readFileSync(p, "utf8"));
            if (j.name) byName.set(`${sub}:${j.name}`, j);
          } catch { /* not a profile */ }
        }
      }
    };
    walk(path.join(dir, sub));
  }
  return byName;
}

const META = new Set(["inherits", "include", "instantiation", "from", "filament_id", "type", "name", "description"]);

function resolve(indexes, sub, name, seen = new Set()) {
  if (seen.has(name)) throw new Error(`${sub} ${name}: inherits itself`);
  seen.add(name);
  const j = indexes.map((ix) => ix.get(`${sub}:${name}`)).find(Boolean);
  if (!j) throw new Error(`${sub} profile "${name}" not found`);
  const out = j.inherits ? resolve(indexes, sub, j.inherits, seen) : {};
  for (const inc of j.include ?? []) Object.assign(out, strip(resolve(indexes, sub, inc, new Set(seen))));
  Object.assign(out, strip(j));
  return out;
}
const strip = (j) => Object.fromEntries(Object.entries(j).filter(([k]) => !META.has(k)));

function complete(type, name, settings) {
  return { type, name, from: "User", instantiation: "true", ...settings };
}

fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });
const library = index(LIBRARY);
let n = 0;
for (const vendor of VENDORS) {
  const ix = index(vendor);
  const indexes = [ix, library];
  for (const [key, j] of ix) {
    if (!key.startsWith("machine:") || j.instantiation !== "true") continue;
    if (!/ 0\.4 nozzle\)?$/.test(j.name)) continue;
    try {
      const machine = resolve(indexes, "machine", j.name);
      const model = machine.printer_model;
      const procName = String(machine.default_print_profile ?? "").split(";")[0];
      const filName = (machine.default_filament_profile ?? [])[0];
      if (!model || !procName || !filName) continue;
      const process = resolve(indexes, "process", procName);
      // One filament per material (PLA, PETG, ...): the machine's default first, then the maker's own plain
      // one ("Bambu PETG Basic", "Anycubic PETG"), then Generic, then the shortest name.
      const brand = filName.split(" ")[0];
      const filaments = {};
      const typeOf = (f) => String([].concat(f.filament_type ?? [""])[0]).toUpperCase();
      const def = resolve(indexes, "filament", filName);
      filaments[typeOf(def)] = complete("filament", filName, def);
      const rank = (name, type) => {
        const t = type.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        if (new RegExp(`^${brand} ${t}( Basic)? @`, "i").test(name)) return 0;
        if (new RegExp(`^Generic ${t} @`, "i").test(name)) return 1;
        return 2;
      };
      const best = {};
      for (const [k, f] of ix) {
        if (!k.startsWith("filament:") || f.instantiation !== "true") continue;
        if (!(f.compatible_printers ?? []).includes(j.name)) continue;
        let r;
        try { r = resolve(indexes, "filament", f.name); } catch { continue; }
        const type = typeOf(r);
        if (!type || filaments[type]) continue;
        const score = [rank(f.name, type), f.name.length];
        const cur = best[type];
        if (!cur || score[0] < cur.score[0] || (score[0] === cur.score[0] && score[1] < cur.score[1])) best[type] = { score, name: f.name, r };
      }
      for (const [type, b] of Object.entries(best)) filaments[type] = complete("filament", b.name, b.r);
      const file = {
        model,
        machine: complete("machine", j.name, machine),
        process: complete("process", procName, process),
        filament: typeOf(def),
        filaments,
      };
      fs.writeFileSync(path.join(OUT, `${model.replace(/[^A-Za-z0-9 ._-]/g, "_")}.json`), JSON.stringify(file));
      n++;
    } catch (e) {
      console.warn(`skipped ${j.name}: ${e.message}`);
    }
  }
}
console.log(`${n} printer models written to ${OUT}`);
