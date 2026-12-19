#!/usr/bin/env node
// OPF for AI agents: a small MCP server over stdio (Claude Desktop, Claude Code, Codex, ...).
//
// It talks to OPF on this computer (http://127.0.0.1:7878, or OPF_URL) and can list the printers, put model
// files on a plate (arranged, sliced with OPF Slicer, queued), show and edit the queue. It never starts,
// pauses or stops a print: people do that in OPF.
//
// No packages needed: Node 18 or newer, or OPF's own farm program with ELECTRON_RUN_AS_NODE=1.
// The token comes from OPF_TOKEN, or from OPF's settings on this computer (farm.json).
"use strict";
const fs = require("fs");
const os = require("os");
const path = require("path");

const BASE = (process.env.OPF_URL || "http://127.0.0.1:7878").replace(/\/+$/, "");

function settingsDir() {
  if (process.env.OPF_DATA) return process.env.OPF_DATA;
  if (process.platform === "win32") return path.join(process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming"), "OPF");
  if (process.platform === "darwin") return path.join(os.homedir(), "Library", "Application Support", "OPF");
  return path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "OPF");
}

function token() {
  if (process.env.OPF_TOKEN) return process.env.OPF_TOKEN;
  try {
    return JSON.parse(fs.readFileSync(path.join(settingsDir(), "farm.json"), "utf8")).settings.api.token || "";
  } catch {
    return "";
  }
}

async function call(method, route, body) {
  const t = token();
  let r;
  try {
    r = await fetch(BASE + route, { method, body, headers: t ? { Authorization: `Bearer ${t}` } : {} });
  } catch {
    throw new Error(`OPF is not answering at ${BASE}. Open OPF on this computer and try again.`);
  }
  const text = await r.text();
  let json;
  try { json = JSON.parse(text); } catch { json = { error: text.slice(0, 300) }; }
  if (!r.ok || json.ok === false) {
    const err = new Error(json.error || `OPF answered ${r.status}.`);
    err.details = json;
    throw err;
  }
  return json;
}

const mins = (m) => (m >= 60 ? `${Math.floor(m / 60)} h ${String(Math.round(m % 60)).padStart(2, "0")} min` : `${Math.round(m)} min`);
const when = (iso) => new Date(iso).toLocaleString(undefined, { weekday: "short", hour: "2-digit", minute: "2-digit" });

const TOOLS = [
  {
    name: "printers",
    description: "The printers in OPF: name, model, status and the filament loaded in each. Use the name or model as `printer` for make_plate.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    async run() {
      const list = await call("GET", "/api/v1/printers");
      const lines = list.map((p) => {
        const fil = p.filament.filter((f) => f.material).map((f) => `${f.material}${f.color ? ` ${f.color}` : ""}`).join(", ");
        return `- ${p.name} (${p.model}): ${p.status}${p.current ? `, printing ${p.current.name}` : ""}; ${p.queue.length} queued, free ${when(p.free_at)}${fil ? `; loaded: ${fil}` : ""} [id ${p.id}]`;
      });
      return { text: lines.join("\n") || "OPF has no printers yet." };
    },
  },
  {
    name: "make_plate",
    description: "Put model files (STL, OBJ or 3MF on this computer) on one plate: OPF arranges the copies, slices with OPF Slicer and queues the plate on a printer. Without `printer` OPF picks the one free first that the parts fit. If the parts do not fit the printer asked for, the answer says which printers they would fit: ask the person before using another.",
    inputSchema: {
      type: "object",
      properties: {
        files: {
          type: "array", minItems: 1,
          items: {
            type: "object",
            properties: { path: { type: "string", description: "Full path of the model file." }, copies: { type: "integer", minimum: 1, default: 1 } },
            required: ["path"], additionalProperties: false,
          },
        },
        printer: { type: "string", description: "Printer name, id or model, e.g. \"Namejs\" or \"A1 mini\". Leave out to let OPF pick." },
        material: { type: "string", description: "PLA, PETG, ABS, TPU ... Leave out for PLA." },
        name: { type: "string", description: "The plate's name in the queue. Leave out to name it after the part." },
      },
      required: ["files"], additionalProperties: false,
    },
    async run(args) {
      const form = new FormData();
      for (const f of args.files) {
        let bytes;
        try { bytes = fs.readFileSync(f.path); } catch { throw new Error(`Cannot read ${f.path}.`); }
        form.append("file", new Blob([bytes]), path.basename(f.path));
        form.append("copies", String(f.copies || 1));
      }
      for (const k of ["printer", "material", "name"]) if (args[k]) form.append(k, String(args[k]));
      try {
        const { value: v } = await call("POST", "/api/v1/plates/make", form);
        const text = `Queued "${v.job.name}" on ${v.printer.name} (${v.printer.model}): ${v.copies} part${v.copies === 1 ? "" : "s"}, ${mins(v.minutes)}, ${v.grams} g ${v.material}. Plate id ${v.job.id}.`;
        const m = /^data:(image\/\w+);base64,(.+)$/.exec(v.thumbnail || "");
        return { text, image: m && m[2].length > 100 ? { mimeType: m[1], data: m[2] } : null };
      } catch (e) {
        const fits = e.details && e.details.fits_on;
        if (fits && fits.length && !/would go on/.test(e.message)) e.message += ` It would go on ${fits.map((p) => `${p.name} (${p.model})`).join(", ")}.`;
        throw e;
      }
    },
  },
  {
    name: "queue",
    description: "What is printing and what is queued on each printer, with expected start and end times.",
    inputSchema: { type: "object", properties: { printer: { type: "string", description: "Only this printer (name or id)." } }, additionalProperties: false },
    async run(args) {
      let list = await call("GET", "/api/v1/printers");
      if (args.printer) {
        const a = args.printer.toLowerCase();
        list = list.filter((p) => p.id.toLowerCase() === a || p.name.toLowerCase() === a);
        if (!list.length) throw new Error(`No printer called "${args.printer}".`);
      }
      const out = list.map((p) => [
        `${p.name} (${p.model}): ${p.current ? `printing ${p.current.name}, ${Math.round(p.progress)}%` : p.status}`,
        ...p.queue.map((q, i) => `  ${i + 1}. ${q.name}: ${mins(q.minutes)}, ${q.grams} g, ${when(q.start)} to ${when(q.end)} [id ${q.id}]`),
        ...(p.queue.length ? [] : ["  (queue empty)"]),
      ].join("\n"));
      return { text: out.join("\n") };
    },
  },
  {
    name: "remove_plate",
    description: "Take a queued plate out of the queue, by its id (from queue or make_plate). A plate that is printing cannot be removed this way.",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"], additionalProperties: false },
    async run(args) {
      await call("DELETE", `/api/v1/queue/${encodeURIComponent(args.id)}`);
      return { text: `Removed plate ${args.id} from the queue.` };
    },
  },
  {
    name: "status",
    description: "How a printer is doing now: printing, idle, finished or offline, progress and time left.",
    inputSchema: { type: "object", properties: { printer: { type: "string", description: "Name or id; leave out for all." } }, additionalProperties: false },
    async run(args) {
      let list = await call("GET", "/api/v1/printers");
      if (args.printer) {
        const a = args.printer.toLowerCase();
        list = list.filter((p) => p.id.toLowerCase() === a || p.name.toLowerCase() === a);
        if (!list.length) throw new Error(`No printer called "${args.printer}".`);
      }
      return {
        text: list.map((p) => `${p.name}: ${p.status}${p.current ? `, ${p.current.name} at ${Math.round(p.progress)}%${p.remaining_sec ? `, ${mins(p.remaining_sec / 60)} left` : ""}` : ""}${p.error ? `, problem: ${p.error}` : ""}`).join("\n"),
      };
    },
  },
];

function reply(id, result) { process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n"); }
function fail(id, code, message) { process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }) + "\n"); }

async function handle(msg) {
  const { id, method, params } = msg;
  if (id === undefined || id === null) return; // a notification
  if (method === "initialize") {
    return reply(id, {
      protocolVersion: (params && params.protocolVersion) || "2025-06-18",
      capabilities: { tools: {} },
      serverInfo: { name: "opf", version: "0.3.1" },
      instructions: "OPF (Open Print Farm) queues 3D prints. Use make_plate to put model files on a printer's queue. Never claim a print has started: people start prints in OPF.",
    });
  }
  if (method === "ping") return reply(id, {});
  if (method === "tools/list") return reply(id, { tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) });
  if (method === "tools/call") {
    const tool = TOOLS.find((t) => t.name === (params && params.name));
    if (!tool) return fail(id, -32602, `Unknown tool ${params && params.name}`);
    try {
      const r = await tool.run((params && params.arguments) || {});
      const content = [{ type: "text", text: r.text }];
      if (r.image) content.push({ type: "image", data: r.image.data, mimeType: r.image.mimeType });
      return reply(id, { content });
    } catch (e) {
      return reply(id, { content: [{ type: "text", text: e.message }], isError: true });
    }
  }
  return fail(id, -32601, `Method not found: ${method}`);
}

let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let i;
  while ((i = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { fail(null, -32700, "Parse error"); continue; }
    handle(msg).catch((e) => fail(msg.id ?? null, -32603, e.message));
  }
});
process.stdin.on("end", () => process.exit(0));
