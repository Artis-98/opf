import { useCallback, useEffect, useState } from "react";
import { FarmProvider, useFarm, useFarmMaybe } from "./state";
import { embedded, mini, opf, printerFromAddress, slicerTheme, toSlicer } from "./bridge";
import { MiniView } from "./views/Mini";
import { displayStatus, FarmView, STATUS_LABEL } from "./views/Farm";
import { TimelineView } from "./views/Timeline";
import { emptyPrep, newPlate, PrepareView, type PrepState } from "./views/Prepare";
import { PrinterDialog, SettingsDialog, WhatsNewDialog } from "./views/Dialogs";
import type { Change, UpdateInfo } from "../../preload/api";
import { Icon } from "./components/icons";
import { updateLabel } from "./format";
import { arrange, loadModel, placeholder, plateSize, type PlateObject } from "./models";
import { matchFilaments } from "../../core/filament";
import type { InboxItem, PlateJob, PrinterConfig } from "../../core/types";

type View = "farm" | "timeline" | "prepare";

/** OrcaSlicer's printer profile for a printer, so a new plate in OPF Slicer starts on the right printer. */
function machineProfile(p: PrinterConfig): string | null {
  const m = p.slicing?.machine;
  if (m) return m.split(/[\\/]/).pop()!.replace(/\.json$/i, "");
  // OrcaSlicer's own profiles: "<model> 0.4 nozzle" for these makers, "<model> (0.4 nozzle)" for Snapmaker and Creality.
  if (/^(Bambu Lab|Anycubic|Voron) /.test(p.model)) return `${p.model} 0.4 nozzle`;
  if (/^(Snapmaker|Creality) /.test(p.model)) return `${p.model} (0.4 nozzle)`;
  return null;
}

function readTheme(): string {
  if (slicerTheme) return slicerTheme;
  try {
    return localStorage.getItem("opf-theme") ?? "dark";
  } catch {
    return "dark";
  }
}

export default function App() {
  return (
    <FarmProvider>
      <Loaded />
    </FarmProvider>
  );
}

function Loaded() {
  const ctx = useFarmMaybe();
  if (!ctx?.snap) return <div className="welcome" role="status"><span className="opf-spinner large" /><h2>Starting OPF…</h2><p>Your farm will appear in a moment.</p></div>;
  return mini ? <MiniView /> : <Shell />;
}

function Shell() {
  const { snap, toast } = useFarm();
  const [view, setView] = useState<View>(embedded ?? "farm");
  const [sel, setSel] = useState<string | null>(printerFromAddress);
  // A plate OPF Slicer just sent, to show in its printer's queue once it is there.
  const [shown, setShown] = useState<string | null>(null);
  const [flash, setFlash] = useState<string | null>(null);
  const [prep, setPrepState] = useState<PrepState>(() => emptyPrep(null));
  const [printerDialog, setPrinterDialog] = useState<{ id: string | null; place?: { shelfId: string; slot: number } } | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [theme, setTheme] = useState(readTheme);
  const [update, setUpdate] = useState<UpdateInfo | null>(null);
  const [restarting, setRestarting] = useState(false);
  const [whatsNew, setWhatsNew] = useState<Change[]>([]);

  useEffect(() => {
    void opf.updateState().then(setUpdate);
    void opf.whatsNew().then(setWhatsNew);
    return opf.onUpdateReady(setUpdate);
  }, []);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    if (slicerTheme) return; // the slicer's look, not a choice to remember
    try { localStorage.setItem("opf-theme", theme); } catch { /* not saved, still works */ }
  }, [theme]);

  // In OPF Slicer's Farm tab: Send to farm goes to the printer picked here.
  const selName = snap.data.printers.find((p) => p.id === sel)?.name ?? null;
  useEffect(() => {
    // The Timeline tab only says so when a printer is picked there; it starts with none.
    if (embedded === "farm" || (embedded === "timeline" && selName)) toSlicer({ command: "opf_target", printer: selName ? sel : null, name: selName });
  }, [sel, selName]);

  // In OPF Slicer: the farm's printers, so the slicer sets up each one's printer profile and a printer is
  // added only once, here. Sent again whenever the list of models changes; older slicers ignore it.
  const machines = JSON.stringify([...new Map(snap.data.printers
    .map((p) => ({ model: p.model, preset: machineProfile(p) }))
    .filter((m) => m.preset)
    .map((m) => [m.preset, m])).values()]);
  useEffect(() => {
    if (embedded === "farm") toSlicer({ command: "opf_printers", machines: JSON.parse(machines) });
  }, [machines]);

  // In OPF Slicer: the printers that can take a plate now, so with none picked the print button still names
  // the printer when only one of them fits the plate's printer profile. Older slicers ignore it.
  const online = JSON.stringify(snap.data.printers
    .filter((p) => snap.live[p.id] && snap.live[p.id].status !== "offline")
    .map((p) => ({ id: p.id, name: p.name, model: p.model })));
  // In OPF Slicer: every farm printer with its printer profile and state, for Prepare's printer list
  // (picking one there switches to its profile and sends plates to it). Older slicers ignore it.
  const farmPrinters = JSON.stringify(snap.data.printers.map((p) => ({ id: p.id, name: p.name, model: p.model, preset: machineProfile(p) ?? "",
    status: STATUS_LABEL[displayStatus(snap.live[p.id], snap.data.current[p.id])] })));
  useEffect(() => {
    if (embedded === "farm") toSlicer({ command: "opf_farm_printers", printers: JSON.parse(farmPrinters) });
  }, [farmPrinters]);
  useEffect(() => {
    if (embedded === "farm") toSlicer({ command: "opf_online", printers: JSON.parse(online) });
  }, [online]);

  useEffect(() => {
    window.opfShowJob = (id) => setShown(id);
    return () => { window.opfShowJob = undefined; };
  }, []);
  useEffect(() => {
    window.opfToast = (text, error) => toast(text, error);
    // OPF Slicer: a farm printer picked in Prepare's printer list is picked here too.
    window.opfPick = (id) => setSel(id);
    return () => { window.opfToast = undefined; window.opfPick = undefined; };
  }, [toast]);
  useEffect(() => {
    if (!shown) return;
    const printerId = Object.keys(snap.data.queues).find((id) => snap.data.queues[id].some((j) => j.id === shown));
    if (!printerId) return; // not in the snapshot yet
    const job = snap.data.queues[printerId].find((j) => j.id === shown)!;
    setSel(printerId);
    setShown(null);
    setFlash(job.id);
    const printer = snap.data.printers.find((p) => p.id === printerId)?.name;
    toast(printer ? `${job.name} is in ${printer}'s queue` : `${job.name} is queued`);
    const t = setTimeout(() => setFlash(null), 2600);
    return () => clearTimeout(t);
  }, [shown, snap, toast]);

  /** Open a queued plate's project in OPF Slicer's Prepare tab. */
  const editPlate = embedded ? (job: PlateJob) => toSlicer({ command: "opf_edit_plate", job: job.id, name: job.name, plate: job.plate ?? 1 }) : undefined;

  const setPrep = useCallback((fn: (p: PrepState) => PrepState) => setPrepState(fn), []);

  const live = snap.live;
  const sts = snap.data.printers.map((p) => displayStatus(live[p.id], snap.data.current[p.id]));
  const count = (s: string) => sts.filter((x) => x === s).length;
  const attention = sts.filter((s) => s === "error" || s === "finished" || s === "paused").length;

  // Plates are made in OPF Slicer. A plain browser (Home Assistant, a phone) has no slicer: no Prepare there.
  const canPrepare = !!window.opf || opf.isDemo;

  const addPlate = (printerId: string) => {
    const printer = snap.data.printers.find((p) => p.id === printerId);
    if (!embedded && !canPrepare) return toast("Add plates in OPF Slicer on your PC.");
    if (embedded && printer) {
      toSlicer({ command: "opf_new_plate", printer: printerId, name: printer.name, machine: machineProfile(printer) });
      return;
    }
    setPrepState((p) => {
      const sameTarget = p.target === printerId;
      const hasWork = p.plates.some((pl) => pl.objects.length);
      return hasWork && sameTarget ? p : { ...emptyPrep(printerId), layer: p.layer, infill: p.infill, walls: p.walls };
    });
    setView("prepare");
  };

  /** Lay an inbox item out on a plate, on the printer that has its filament loaded and is free soonest. */
  const prepareInbox = async (item: InboxItem) => {
    const want = { filaments: item.color ? [{ color: item.color, material: item.material ?? "PLA", grams: 0 }] : [] };
    const candidates = snap.data.printers.filter((p) => displayStatus(live[p.id], snap.data.current[p.id]) !== "offline");
    const hasIt = (id: string) => want.filaments.length > 0 && matchFilaments(want, live[id]).every((m) => m.slot);
    const selected = sel ? candidates.find((p) => p.id === sel) : undefined;
    const best = (selected && hasIt(selected.id) ? selected : undefined) ?? candidates.find((p) => hasIt(p.id)) ?? selected ?? candidates[0] ?? snap.data.printers[0];
    if (!embedded && !canPrepare) return toast("Prepare this in OPF Slicer on your PC.");
    if (embedded && best) {
      // OPF Slicer's Prepare tab does the plate: a new one for this printer.
      setSel(best.id);
      toSlicer({ command: "opf_new_plate", printer: best.id, name: best.name, machine: machineProfile(best) });
      // A model from this PC's queue folder: into the new plate, once Prepare has it ready.
      if (item.localFile && opf.openInSlicer) {
        const file = item.localFile;
        setTimeout(() => void opf.openInSlicer!([file]).catch((e) => toast((e as Error).message, true)), 1500);
        toast(`Opening ${item.name} in Prepare. Make ${item.qty > 1 ? `${item.qty} of them, ` : ""}then Send to ${best.name}.`);
        return;
      }
      toast(`Add ${item.name}${item.qty > 1 ? ` ×${item.qty}` : ""} to the plate in Prepare, then Send to ${best.name}.`);
      return;
    }
    const color = item.color ?? "#F1F1EE";
    const material = item.material?.split(" ")[0] ?? "PLA";
    let objs: PlateObject[] = [];
    if (item.fileUrl) {
      try {
        const res = await fetch(item.fileUrl);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const one = await loadModel(item.fileUrl.split("?")[0].split("/").pop() ?? "model.stl", new Uint8Array(await res.arrayBuffer()), color, material);
        for (let i = 0; i < item.qty; i++) objs.push(...one.map((o, k) => (i === 0 ? o : { ...o, id: `${o.id}c${i}${k}` })));
      } catch (e) {
        toast(`Could not download the model for ${item.name}: ${(e as Error).message}. Using placeholders.`, true);
      }
    }
    if (!objs.length) objs = Array.from({ length: item.qty }, (_, i) => placeholder(`${item.name} ${i + 1}`, color, material));
    const size = plateSize(best?.model ?? "");
    setPrepState((p) => ({
      ...emptyPrep(best?.id ?? null),
      layer: p.layer, infill: p.infill, walls: p.walls,
      ref: item.ref, inboxId: item.id,
      plates: [newPlate(`${item.name} ×${item.qty}`, arrange(objs, size))],
    }));
    setView("prepare");
  };

  return (
    <div className={`app ${embedded ? "embedded" : ""} ${snap.connection?.mode === "client" ? "shared-client" : ""}`}>
      {restarting && <div className="opf-restarting" role="status"><span className="opf-spinner large" /><h2>{update?.installer ? "Installing the new OPF…" : "Restarting OPF…"}</h2><p>{update?.installer ? "OPF closes and opens again by itself." : "Your farm will reconnect automatically."}</p></div>}
      <header className={`topbar ${embedded ? "embedded" : ""}`}>
        {!embedded && (
          <>
            <div className="brand">{Icon.logo}OPF</div>
            <button className={`mode ${view === "farm" ? "on" : ""}`} onClick={() => setView("farm")}>{Icon.farm}Farm</button>
            <button className={`mode ${view === "timeline" ? "on" : ""}`} onClick={() => setView("timeline")}>{Icon.timeline}Timeline</button>
            {canPrepare && <button className={`mode ${view === "prepare" ? "on" : ""}`} onClick={() => setView("prepare")}>{Icon.prepare}Prepare</button>}
          </>
        )}
        <div className="summary">
          {update && update.behind > 0 && (
            <button className="chip update" title={update.changes.map((c) => `• ${c.subject}`).join("\n")}
              disabled={update.downloading || restarting}
              onClick={() => {
                if (update.installer && !window.confirm("OPF closes, installs the new version and opens again. Windows asks you to allow the installer. Save your project in Prepare first.")) return;
                if (!update.download) setRestarting(true); void opf.restart().catch(() => { setRestarting(false); toast("OPF could not restart. Please try again."); }); }}>
              {update.downloading ? <><span className="opf-spinner" />{updateLabel(update)}</> : updateLabel(update)}
            </button>
          )}
          {update?.runningVersion && <span className="chip hide-md" title={`Installed OPF ${update.installedVersion}; running farm ${update.runningVersion}`}>Farm {update.runningVersion}</span>}
          {snap.connection && snap.connection.mode !== "local" && (
            <button className={`chip shared ${snap.connection.connected ? "" : "off"}`} onClick={() => setSettingsOpen(true)}
              title={snap.connection.mode === "host" ? "This farm is shared on your network. Settings → Shared farm"
                : snap.connection.connected ? `Connected to the shared farm at ${snap.connection.address}` : snap.connection.error}>
              <span className="dot" />{snap.connection.mode === "client" && !snap.connection.connected ? "Shared farm offline" : "Shared farm"}
            </button>
          )}
          {opf.isDemo && <span className="chip demo">Demo · simulated printers</span>}
          <span className="chip"><b>{count("printing") + count("preparing")}</b>printing</span>
          <span className="chip hide-md"><b>{count("idle")}</b>idle</span>
          {attention > 0 && <span className="chip err"><b>{attention}</b>need you</span>}
          <span className="chip hide-md"><b>{count("offline")}</b>offline</span>
          {!embedded && <button className="icon-btn" title="Light or dark" aria-label="Switch light or dark" onClick={() => setTheme(theme === "dark" ? "light" : "dark")}>{Icon.theme}</button>}
          <button className="icon-btn" title="Settings" aria-label="Settings" onClick={() => setSettingsOpen(true)}>{Icon.settings}</button>
        </div>
      </header>
      {/* Connected: the Shared farm chip says so. Lost: this says what is wrong, as well as the chip turning red. */}
      {snap.connection?.mode === "client" && !snap.connection.connected && <div className="banner err" role="status">{snap.connection.error}</div>}
      <div style={{ minHeight: 0 }}>
        {view === "farm" && (!snap.connection || snap.connection.connected || snap.data.printers.length > 0) && (
          <FarmView sel={sel} setSel={setSel} onAddPlate={addPlate} onPrepareInbox={prepareInbox} onEditPlate={editPlate} flash={flash}
            onAddPrinter={(place) => setPrinterDialog({ id: null, place })} onEditPrinter={(id) => setPrinterDialog({ id })} onOpenSettings={() => setSettingsOpen(true)} />
        )}
        {view === "timeline" && <TimelineView onPick={(id) => { setSel(id); if (!embedded) setView("farm"); }} />}
        {view === "prepare" && (
          <PrepareView prep={{ ...prep, target: prep.target ?? sel ?? snap.data.printers[0]?.id ?? null }} setPrep={setPrep} theme={theme}
            onQueued={(id) => { setSel(id); setView("farm"); }} />
        )}
      </div>
      {printerDialog && <PrinterDialog id={printerDialog.id} place={printerDialog.place} onClose={() => setPrinterDialog(null)} onSaved={(id) => setSel(id)} />}
      {settingsOpen && <SettingsDialog onClose={() => setSettingsOpen(false)} />}
      {whatsNew.length > 0 && <WhatsNewDialog changes={whatsNew} onClose={() => setWhatsNew([])} />}
    </div>
  );
}
