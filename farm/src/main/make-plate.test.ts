import { afterAll, afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { strToU8, zipSync } from "fflate";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { emptyFarm, FarmService } from "../core/farm";
import { SimulatedPrinter } from "../core/simulator";
import { startApi } from "./api";
import { fitProblem, modelSize, type SliceJob } from "./make-plate";

const tmp = mkdtempSync(join(tmpdir(), "opf-make-"));
const uploads = join(tmp, "uploads");
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
// OPF's own flattened profiles, as shipped (scripts/flatten-profiles.cjs).
const profilesDir = join(__dirname, "..", "..", "resources", "profiles");

/** A binary STL box of w x d x h mm. */
function box(w: number, d: number, h: number): Buffer {
  const v = [[0, 0, 0], [w, 0, 0], [w, d, 0], [0, d, 0], [0, 0, h], [w, 0, h], [w, d, h], [0, d, h]];
  const f = [[0, 2, 1], [0, 3, 2], [4, 5, 6], [4, 6, 7], [0, 1, 5], [0, 5, 4], [1, 2, 6], [1, 6, 5], [2, 3, 7], [2, 7, 6], [3, 0, 4], [3, 4, 7]];
  const b = Buffer.alloc(84 + f.length * 50);
  b.writeUInt32LE(f.length, 80);
  f.forEach((t, i) => t.forEach((k, j) => v[k].forEach((c, a) => b.writeFloatLE(c, 84 + i * 50 + 12 + j * 12 + a * 4))));
  return b;
}

let server: Server | null = null;
let farm: FarmService;
let sliced: SliceJob[] = [];

async function setup(opts: { slicer?: boolean } = {}) {
  sliced = [];
  const data = emptyFarm();
  data.settings.api = { enabled: true, port: 0, token: "secret" };
  farm = new FarmService(data, (cfg, emit) => new SimulatedPrinter(cfg, emit, { status: "idle" }), { persist: () => {}, slicer: () => ({ found: false, name: null, path: null }) });
  farm.start();
  server = startApi(farm, {
    uploads,
    act: async (name, args) => {
      try { return { ok: true, value: await farm.act(name, args) }; } catch (e) { return { ok: false, error: (e as Error).message }; }
    },
    make: {
      slicerPath: () => (opts.slicer === false ? null : "OPF.exe"),
      profilesDir,
      workDir: join(tmp, "work"),
      // Stands in for OPF Slicer: a sliced plate for the profile's printer, 10 minutes and 3 g a part.
      slice: async (job) => {
        sliced.push(job);
        const machine = job.profile.machine as Record<string, unknown>;
        const n = job.inputs.length;
        const plate = zipSync({
          "Metadata/slice_info.config": strToU8(`<config><plate><metadata key="index" value="1"/><metadata key="prediction" value="${600 * n}"/><metadata key="weight" value="${3 * n}"/><filament id="1" type="${job.profile.material}" color="#00AE42" used_g="${3 * n}"/></plate></config>`),
          "Metadata/plate_1.gcode": strToU8("G28"),
          "Metadata/plate_1.png": new Uint8Array([137, 80, 78, 71]),
          "Metadata/project_settings.config": strToU8(JSON.stringify({ printer_model: machine.printer_model })),
        });
        const file = join(job.dir, "plate.gcode.3mf"), project = join(job.dir, "project.3mf");
        writeFileSync(file, plate);
        writeFileSync(project, "project");
        return { file, project };
      },
    },
  })!;
  const listening = new Promise<string>((r) => server!.on("listening", () => r(`http://127.0.0.1:${(server!.address() as AddressInfo).port}`)));
  const a1 = farm.addPrinter({ name: "Mirdza", model: "Bambu Lab A1", driver: "simulator" });
  const mini = farm.addPrinter({ name: "Namejs", model: "Bambu Lab A1 mini", driver: "simulator" });
  await new Promise((r) => setTimeout(r, 50));
  const base = await listening;
  return { base, a1, mini };
}

afterEach(() => {
  server?.close();
  farm?.shutdown();
});

function form(parts: { name: string; stl: Buffer; copies?: number }[], fields: Record<string, string> = {}) {
  const f = new FormData();
  for (const p of parts) {
    f.append("file", new Blob([new Uint8Array(p.stl)]), p.name);
    f.append("copies", String(p.copies ?? 1));
  }
  for (const [k, v] of Object.entries(fields)) f.append(k, v);
  return f;
}

type Answer = { ok: boolean; code?: string; error?: string; fits_on?: { id: string; name: string }[]; value?: { job: { id: string; name: string }; printer: { id: string; name: string }; minutes: number; grams: number; material: string; copies: number; thumbnail: string | null } };
const post = async (base: string, body: FormData) => {
  const r = await fetch(`${base}/api/v1/plates/make`, { method: "POST", body });
  return { status: r.status, body: (await r.json()) as Answer };
};

describe("POST /api/v1/plates/make", () => {
  it("arranges three copies on the A1 asked for, slices with its profile and queues the plate with its project", async () => {
    const { base, a1 } = await setup();
    const r = await post(base, form([{ name: "Bracket.stl", stl: box(40, 30, 10), copies: 3 }], { printer: "Mirdza" }));
    expect(r.status).toBe(200);
    expect(r.body.value).toMatchObject({ printer: { id: a1, name: "Mirdza" }, minutes: 30, grams: 9, material: "PLA", copies: 3, job: { name: "Bracket x3" } });
    expect(r.body.value!.thumbnail).toMatch(/^data:image\/png;base64,/);
    expect(sliced[0].inputs).toHaveLength(3);
    expect((sliced[0].profile.machine as Record<string, unknown>).printer_model).toBe("Bambu Lab A1");
    const q = farm.view().data.queues[a1];
    expect(q.map((j) => j.name)).toEqual(["Bracket x3"]);
    expect(q[0].project).toBeTruthy();
    expect(q[0].slicedFor).toBe("Bambu Lab A1");
  });

  it("picks a printer when none is named, and finds one by model", async () => {
    const { base, mini } = await setup();
    const picked = await post(base, form([{ name: "Clip.stl", stl: box(10, 10, 5) }]));
    expect(picked.status).toBe(200);
    const byModel = await post(base, form([{ name: "Clip.stl", stl: box(10, 10, 5) }], { printer: "A1 mini", material: "petg" }));
    expect(byModel.body.value).toMatchObject({ printer: { id: mini }, material: "PETG" });
  });

  it("says a part does not fit the A1 mini, and that it would go on the A1", async () => {
    const { base, a1, mini } = await setup();
    const r = await post(base, form([{ name: "Tray.stl", stl: box(220, 200, 20) }], { printer: "Namejs" }));
    expect(r.status).toBe(422);
    expect(r.body.code).toBe("does_not_fit");
    expect(r.body.error).toBe("Tray.stl (220 x 200 x 20 mm) does not fit on Namejs's bed (180 x 180 x 180 mm). It would go on Mirdza.");
    expect(r.body.fits_on).toEqual([{ id: a1, name: "Mirdza", model: "Bambu Lab A1" }]);
    expect(farm.view().data.queues[mini]).toEqual([]);
    expect(sliced).toHaveLength(0);
  });

  it("says too many copies for one plate", async () => {
    const { base } = await setup();
    const r = await post(base, form([{ name: "Coaster.stl", stl: box(100, 100, 4), copies: 9 }], { printer: "Mirdza" }));
    expect(r.status).toBe(422);
    expect(r.body.code).toBe("too_many");
    expect(r.body.error).toMatch(/About 4 fit on one plate/);
  });

  it("says when a printer has no profile, and when a material has none", async () => {
    const { base } = await setup();
    farm.addPrinter({ name: "Voron", model: "Home-built Voron", driver: "simulator" });
    const none = await post(base, form([{ name: "Clip.stl", stl: box(10, 10, 5) }], { printer: "Voron" }));
    expect(none.status).toBe(422);
    expect(none.body.code).toBe("no_profile");
    expect(none.body.error).toMatch(/^OPF has no slicing profile for Voron \(Home-built Voron\)\. .* It would go on Mirdza, Namejs\.$/);
    const mat = await post(base, form([{ name: "Clip.stl", stl: box(10, 10, 5) }], { printer: "Namejs", material: "ABS" }));
    expect(mat.body.code).toBe("no_profile");
    expect(mat.body.error).toMatch(/^OPF has no ABS profile for the Bambu Lab A1 mini\. It has PLA, PETG/);
  });

  it("refuses an unknown printer, a non-model file, and slicing without OPF Slicer", async () => {
    const { base } = await setup({ slicer: false });
    const unknown = await post(base, form([{ name: "Clip.stl", stl: box(10, 10, 5) }], { printer: "Bob" }));
    expect(unknown.status).toBe(404);
    expect(unknown.body.error).toMatch(/^OPF has no printer called "Bob"/);
    const txt = await post(base, form([{ name: "notes.txt", stl: Buffer.from("hi") }]));
    expect(txt.status).toBe(400);
    const noSlicer = await post(base, form([{ name: "Clip.stl", stl: box(10, 10, 5) }]));
    expect(noSlicer.status).toBe(501);
    expect(noSlicer.body.code).toBe("no_slicer");
  });

  it("needs the token from another computer", async () => {
    const { base } = await setup();
    const r = await fetch(`${base}/api/v1/plates/make`, { method: "POST", body: form([{ name: "Clip.stl", stl: box(10, 10, 5) }]), headers: { Authorization: "Bearer wrong" } });
    expect(r.status).toBe(401);
  });

  it("removes a queued plate, never one that is printing", async () => {
    const { base, a1 } = await setup();
    const made = await post(base, form([{ name: "Clip.stl", stl: box(10, 10, 5) }], { printer: "Mirdza" }));
    const id = made.body.value!.job.id;
    const del = await fetch(`${base}/api/v1/queue/${id}`, { method: "DELETE", headers: { Authorization: "Bearer secret" } });
    expect(del.status).toBe(200);
    expect(farm.view().data.queues[a1]).toEqual([]);
    expect((await fetch(`${base}/api/v1/queue/${id}`, { method: "DELETE", headers: { Authorization: "Bearer secret" } })).status).toBe(404);
  });
});

describe("model sizes and beds", () => {
  it("reads binary and ASCII STL sizes", () => {
    const dir = join(tmp, "sizes");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "b.stl"), box(12, 34, 56));
    writeFileSync(join(dir, "a.stl"), "solid x\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 5 0 0\nvertex 0 7 2\nendloop\nendfacet\nendsolid x\n");
    expect(modelSize(join(dir, "b.stl"))).toEqual({ w: 12, d: 34, h: 56 });
    expect(modelSize(join(dir, "a.stl"))).toEqual({ w: 5, d: 7, h: 2 });
  });
  it("turns a part that fits only sideways", () => {
    expect(fitProblem([{ name: "Rail", size: { w: 100, d: 250, h: 10 }, copies: 1 }], { w: 256, d: 200, h: 256 }, "A1")).toBeNull();
    expect(fitProblem([{ name: "Tall", size: { w: 10, d: 10, h: 300 }, copies: 1 }], { w: 256, d: 256, h: 256 }, "A1")?.code).toBe("does_not_fit");
  });
});
