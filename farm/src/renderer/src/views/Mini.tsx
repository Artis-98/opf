// The small OPF that opens from its icon by the clock: every printer at a glance, the buttons
// that are needed at the printer (the bed is clear, start the next plate, resume), and a way
// into the full OPF for everything else.

import { useEffect, useState } from "react";
import { opf } from "../bridge";
import { useFarm, useNow } from "../state";
import { displayStatus, farmSummary, STATUS_LABEL } from "../../../core/status";
import { filamentWarning } from "../../../core/filament";
import type { PrinterConfig, PrinterStatus } from "../../../core/types";
import type { UpdateInfo } from "../../../preload/api";
import { Icon } from "../components/icons";
import { clock, dur, updateLabel } from "../format";
import { schedule } from "./Farm";

// The printers that wait for someone come first.
const ORDER: Record<PrinterStatus, number> = { error: 0, stopped: 1, finished: 1, paused: 2, printing: 3, preparing: 3, sending: 3, idle: 4, offline: 5 };
const PILL: Partial<Record<PrinterStatus, string>> = { printing: "ok", preparing: "ok", sending: "ok", error: "err", finished: "warn", paused: "warn", stopped: "warn" };

export function MiniView() {
  const { snap } = useFarm();
  const [update, setUpdate] = useState<UpdateInfo | null>(null);
  useEffect(() => {
    // The same look as OPF's window, which keeps it in this page's storage.
    try { document.documentElement.dataset.theme = localStorage.getItem("opf-theme") ?? "dark"; } catch { /* dark */ }
    void opf.updateState().then(setUpdate);
    return opf.onUpdateReady(setUpdate);
  }, []);
  if (!snap) return null;

  const status = (p: PrinterConfig) => displayStatus(snap.live[p.id], snap.data.current[p.id]);
  const printers = [...snap.data.printers].sort((a, b) => ORDER[status(a)] - ORDER[status(b)] || a.name.localeCompare(b.name));

  return (
    <div className="mini">
      <header className="mini-head">
        <span className="brand">{Icon.logo}OPF</span>
        <span className="sum">{farmSummary(snap)}</span>
      </header>
      <div className="mini-list">
        {printers.map((p) => <MiniPrinter key={p.id} printer={p} status={status(p)} />)}
        {!printers.length && <p className="muted">No printers yet. Open OPF to add them.</p>}
      </div>
      <footer className="mini-foot">
        {update && update.behind > 0 && <button className="btn" disabled={update.downloading} title={update.changes.map((c) => `• ${c.subject}`).join("\n")} onClick={() => void opf.restart()}>{updateLabel(update)}</button>}
        <button className="btn pri" onClick={() => void opf.openFull?.()}>Open OPF</button>
      </footer>
    </div>
  );
}

function MiniPrinter({ printer: p, status: st }: { printer: PrinterConfig; status: PrinterStatus }) {
  const { snap, act, toast } = useFarm();
  const now = useNow();
  const live = snap!.live[p.id];
  const cur = snap!.data.current[p.id];
  const queue = snap!.data.queues[p.id] ?? [];
  const next = queue[0];
  const job = cur?.name ?? live?.jobName ?? "The print";
  // Asked first when the next plate's filament is not loaded.
  const [ask, setAsk] = useState<{ text: string; viaClearBed: boolean } | null>(null);
  const start = async (viaClearBed: boolean, anyFilament: boolean) => {
    setAsk(null);
    const r = viaClearBed ? await act("clearBed", p.id, true, { anyFilament }) : await act("startNext", p.id, { anyFilament });
    if (r !== undefined) toast(`${p.name} started ${next!.name}`);
  };
  const tryStart = (viaClearBed: boolean) => {
    const warn = next ? filamentWarning(next, live) : null;
    if (warn) setAsk({ text: `${warn}. Start ${next!.name} anyway?`, viaClearBed });
    else void start(viaClearBed, false);
  };
  const askBlock = ask && (
    <div className="confirm warn">{ask.text}
      <div className="row">
        <button className="btn sm pri" onClick={() => void start(ask.viaClearBed, true)}>Start anyway</button>
        <button className="btn sm" onClick={() => setAsk(null)}>Cancel</button>
      </div>
    </div>
  );

  let body: React.ReactNode;
  if (st === "sending") {
    const sent = live?.sending?.progress ?? null;
    body = (
      <>
        <div className="line">Sending {live?.sending?.job ?? "the plate"}{sent === null ? "…" : ` · ${Math.round(sent * 100)}%`}</div>
        <div className="bar"><i style={{ width: `${((sent ?? 0) * 100).toFixed(1)}%`, background: "var(--accent)" }} /></div>
      </>
    );
  } else if (st === "printing" || st === "preparing" || st === "paused") {
    const end = schedule(snap!, p.id, now)[0]?.end;
    body = (
      <>
        <div className="line">{job}</div>
        <div className="bar"><i style={{ width: `${((live?.progress ?? 0) * 100).toFixed(1)}%`, background: st === "paused" ? "var(--warn)" : "var(--accent)" }} /></div>
        <div className="time">
          <span>{st === "preparing" ? "Heating up" : `${dur(live?.remainingSec)} left`}</span>
          <span>done {clock(end, now)}</span>
        </div>
        {st === "paused" && <div className="row"><button className="btn sm pri" onClick={() => act("resume", p.id)}>Resume</button></div>}
      </>
    );
  } else if (st === "stopped" && cur?.stopped === "ask") {
    body = (
      <>
        <div className="line">{job} was stopped.</div>
        <div className="row">
          <button className="btn sm pri" onClick={() => act("afterStop", p.id, true)}>Print it again</button>
          <button className="btn sm" onClick={() => act("afterStop", p.id, false)}>Cancel it</button>
        </div>
      </>
    );
  } else if (st === "stopped") {
    const again = cur?.stopped === "again";
    const following = again || !!next;
    body = (
      <>
        <div className="line">{job} was stopped. Take the parts off.</div>
        <div className="row">
          {following && <button className="btn sm pri" onClick={() => act("clearBed", p.id, true)}>{again ? "Bed is clear, print it again" : `Bed is clear, start ${next!.name}`}</button>}
          <button className={`btn sm ${following ? "" : "pri"}`} onClick={() => act("clearBed", p.id, false)}>{following ? "Clear, don't start" : "Bed is clear"}</button>
        </div>
      </>
    );
  } else if (st === "finished") {
    body = (
      <>
        <div className="line">{job} is done. Take the parts off.</div>
        {askBlock || (
          <div className="row">
            {next && <button className="btn sm pri" onClick={() => tryStart(true)}>Bed is clear, start {next.name}</button>}
            <button className={`btn sm ${next ? "" : "pri"}`} onClick={() => act("clearBed", p.id, false)}>{next ? "Clear, don't start" : "Bed is clear"}</button>
          </div>
        )}
      </>
    );
  } else if (st === "error") {
    body = <div className="line err">{live?.error ?? "The printer stopped."} Check it, then open OPF to resume or stop.</div>;
  } else if (st === "idle") {
    body = next
      ? askBlock || (
        <div className="row" style={{ justifyContent: "space-between" }}>
          <span className="line">Next: {next.name}{queue.length > 1 ? ` +${queue.length - 1}` : ""}</span>
          <button className="btn sm pri" onClick={() => tryStart(false)}>Start</button>
        </div>
      )
      : <div className="line">Nothing queued.</div>;
  } else {
    body = <div className="line">{live?.error ?? "Not connected."}</div>;
  }

  return (
    <div className={`mini-p s-${st}`}>
      <div className="top">
        <b>{p.name}</b>
        {queue.length > 0 && st !== "idle" && <span className="q">{queue.length} queued</span>}
        <span className={`pill ${PILL[st] ?? ""}`}>{STATUS_LABEL[st]}</span>
      </div>
      {body}
    </div>
  );
}
