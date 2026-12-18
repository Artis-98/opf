import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { useFarm, useNow } from "../state";
import { displayStatus, schedule, STATUS_LABEL } from "./Farm";
import { clock, dayName } from "../format";
import { PlateThumb, printerPicture } from "../components/PrinterArt";

const LABEL = 160;
/** Hours shown at least; more when the queues run further. */
const MIN_HOURS = 48;
const ZOOM_MIN = 2, ZOOM_MAX = 120;
const ROW_MIN = 46, ROW_MAX = 220;
/** Rows this tall show each plate's picture. */
const ROW_PICTURES = 90;

const remember = (key: string, fallback: number) => {
  try { const v = Number(localStorage.getItem(key)); return Number.isFinite(v) && v > 0 ? v : fallback; } catch { return fallback; }
};
const keep = (key: string, v: number) => { try { localStorage.setItem(key, String(v)); } catch { /* not kept */ } };

/** A queued plate being dragged: where it comes from. */
interface Dragged { printerId: string; index: number; jobId: string }

export function TimelineView({ onPick }: { onPick: (id: string) => void }) {
  const { snap, act } = useFarm();
  const now = useNow(30_000);
  const s = snap.data.settings;
  const timeZone = snap.timeline?.timeZone;
  // Zoom (pixels per hour) and row height are remembered on this computer.
  const [pxh, setPxh] = useState(() => remember("opf-tl-zoom", 44));
  const [rowH, setRowH] = useState(() => remember("opf-tl-row", ROW_MIN));
  useEffect(() => keep("opf-tl-zoom", pxh), [pxh]);
  useEffect(() => keep("opf-tl-row", rowH), [rowH]);
  const [drag, setDrag] = useState<Dragged | null>(null);
  const [drop, setDrop] = useState<{ printerId: string; index: number; x: number } | null>(null);
  const scroller = useRef<HTMLDivElement>(null);

  const t0 = new Date(Math.floor(now.getTime() / 3600000) * 3600000);
  const hour = (date: Date) => Number(date.toLocaleTimeString("en-GB", { timeZone, hour: "2-digit", hourCycle: "h23" }));
  const working = (date: Date) => {
    if (s.workEnd <= s.workStart) return true;
    const day = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].indexOf(dayName(date, timeZone));
    return (s.workDays || "1111111").padEnd(7, "1")[day] === "1" && hour(date) >= s.workStart && hour(date) < s.workEnd;
  };

  // Every queued plate, however far ahead: the timeline runs until the last one finishes.
  const rows = snap.data.printers.map((p) => ({ p, slots: schedule(snap, p.id, now) }));
  const lastEnd = Math.max(now.getTime(), ...rows.flatMap((r) => r.slots.map((sl) => sl.end.getTime())));
  const HOURS = Math.max(MIN_HOURS, Math.ceil((lastEnd - t0.getTime()) / 3_600_000) + 6);
  const W = HOURS * pxh;
  const x = (d: Date) => ((d.getTime() - t0.getTime()) / 3_600_000) * pxh;

  // Shade every hour nobody is in the workshop, so "waits for morning" is visible.
  const closed: { l: number; w: number }[] = [];
  for (let h = 0; h < HOURS; h++) {
    const d = new Date(t0.getTime() + h * 3_600_000);
    if (!working(d)) {
      const last = closed[closed.length - 1];
      if (last && Math.abs(last.l + last.w - h * pxh) < 0.5) last.w += pxh;
      else closed.push({ l: h * pxh, w: pxh });
    }
  }
  // Labels as often as fits: every 2 hours close up, every day or week zoomed out.
  const step = [1, 2, 3, 6, 12, 24, 48, 168].find((h) => h * pxh >= 70) ?? 168;
  const ticks: Date[] = [];
  for (let h = 0; h <= HOURS; h += step) ticks.push(new Date(t0.getTime() + h * 3_600_000));
  const tickLabel = (d: Date) => step >= 24
    ? `${dayName(d, timeZone)} ${d.toLocaleDateString("en-GB", { timeZone, day: "numeric", month: "short" })}`
    : `${hour(d) < step ? `${dayName(d, timeZone)} ` : ""}${d.toLocaleTimeString("en-GB", { timeZone, hour: "2-digit", minute: "2-digit" })}`;

  /** Zoom around a point on the track, keeping that moment under the mouse. */
  const zoomTo = (next: number, atX?: number) => {
    const el = scroller.current;
    const z = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, next));
    if (el) {
      const anchor = atX ?? el.clientWidth / 2;
      const hoursAt = (el.scrollLeft + anchor - LABEL) / pxh;
      requestAnimationFrame(() => { el.scrollLeft = hoursAt * z + LABEL - anchor; });
    }
    setPxh(z);
  };
  // Plain wheel scrolls; Ctrl + wheel zooms. A listener of its own, so it may stop the page itself zooming.
  const zoomRef = useRef(zoomTo);
  zoomRef.current = zoomTo;
  const pxhRef = useRef(pxh);
  pxhRef.current = pxh;
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const wheel = (e: globalThis.WheelEvent) => {
      if (!e.ctrlKey) return;
      e.preventDefault();
      const rect = el.getBoundingClientRect();
      zoomRef.current(pxhRef.current * (e.deltaY < 0 ? 1.25 : 0.8), e.clientX - rect.left);
    };
    el.addEventListener("wheel", wheel, { passive: false });
    return () => el.removeEventListener("wheel", wheel);
  }, []);
  const fitAll = () => {
    const el = scroller.current;
    if (el) zoomTo((el.clientWidth - LABEL - 20) / Math.max(1, (lastEnd - t0.getTime()) / 3_600_000 + 5), 0);
  };

  // Rows taller or shorter: drag the handle under the last printer.
  const startResize = (e: ReactPointerEvent<HTMLDivElement>) => {
    const y0 = e.clientY, h0 = rowH;
    const move = (ev: PointerEvent) => setRowH(Math.min(ROW_MAX, Math.max(ROW_MIN, h0 + (ev.clientY - y0) / Math.max(1, rows.length))));
    const up = () => { window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", up); };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  /** Where in a printer's queue a plate dropped at this x goes: before the first queued plate starting after it. */
  const placeAt = (printerId: string, px: number) => {
    const queued = (rows.find((r) => r.p.id === printerId)?.slots ?? []).filter((sl) => !sl.current);
    let index = queued.findIndex((sl) => (x(sl.start) + x(sl.end)) / 2 > px);
    if (index < 0) index = queued.length;
    const at = index < queued.length ? x(queued[index].start) : queued.length ? x(queued[queued.length - 1].end) : Math.max(0, x(now));
    return { index, x: at };
  };
  // Dragging a plate: by pointer, so mouse, pen and touch all work. A press that does not move is a click.
  const moved = useRef(false);
  const startDrag = (printerId: string, index: number, jobId: string) => (e: ReactPointerEvent<HTMLButtonElement>) => {
    if (e.button !== 0) return;
    const x0 = e.clientX, y0 = e.clientY;
    moved.current = false;
    let spot: { printerId: string; index: number; x: number } | null = null;
    const move = (ev: PointerEvent) => {
      if (!moved.current && Math.hypot(ev.clientX - x0, ev.clientY - y0) < 6) return;
      if (!moved.current) { moved.current = true; setDrag({ printerId, index, jobId }); }
      setGhost({ x: ev.clientX, y: ev.clientY });
      const track = (document.elementFromPoint(ev.clientX, ev.clientY) as HTMLElement | null)?.closest<HTMLElement>(".tl-track[data-printer]");
      spot = track ? { printerId: track.dataset.printer!, ...placeAt(track.dataset.printer!, ev.clientX - track.getBoundingClientRect().left) } : null;
      setDrop(spot);
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      const was = moved.current;
      setDrag(null); setDrop(null); setGhost(null);
      if (was && spot) void place({ printerId, index, jobId }, spot);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };
  const [ghost, setGhost] = useState<{ x: number; y: number } | null>(null);
  const place = async (from: Dragged, to: { printerId: string; index: number }) => {
    const printerId = to.printerId;
    if (from.printerId === printerId) {
      // Within one queue: the dragged plate itself no longer counts before its new place.
      const target = to.index > from.index ? to.index - 1 : to.index;
      if (target !== from.index) await act("reorder", printerId, from.index, target);
    } else {
      await act("transfer", from.printerId, from.index, printerId, to.index); // a plate sliced for another model is refused, with a message
    }
  };

  const pictures = rowH >= ROW_PICTURES;
  return (
    <div className="tl">
      <div className="tl-head">
        <h2>Timeline</h2>
        {timeZone && <span className="muted">Workshop time · {timeZone}</span>}
        <span className="muted">Every queued plate, every printer. Prints run unattended{s.overnightOk ? " through the night" : " only until closing; a plate that would run into the night waits for the morning"} ({String(s.workStart).padStart(2, "0")}:00–{String(s.workEnd).padStart(2, "0")}:00). Drag a plate to move it, Ctrl + wheel to zoom.</span>
        <div className="tl-zoom">
          <button className="btn sm" title="Zoom out" onClick={() => zoomTo(pxh * 0.7)}>−</button>
          <button className="btn sm" title="Show every queued plate" onClick={fitAll}>All</button>
          <button className="btn sm" title="Zoom in" onClick={() => zoomTo(pxh * 1.4)}>+</button>
        </div>
        <div className="legend">
          <span><i className="sw" style={{ background: "var(--accent)" }} />Printing</span>
          <span><i className="sw" style={{ background: "color-mix(in srgb, var(--accent) 35%, var(--panel-3))" }} />Queued</span>
          <span><i className="sw" style={{ background: "var(--long)" }} />Longer than the day</span>
          <span><i className="sw" style={{ background: "var(--err)" }} />Stopped</span>
          <span><i className="sw" style={{ background: "var(--night)" }} />Nobody in</span>
        </div>
      </div>
      <div className="tl-scroll" ref={scroller}>
        <div className="tl-grid" style={{ width: W + LABEL }}>
          <div className="tl-row tl-axis">
            <div className="tl-label"><span>Printer</span></div>
            <div className="tl-track">
              {ticks.map((d, i) => (
                <span key={i} className={`tick ${step >= 24 || hour(d) < step ? "day" : ""}`} style={{ left: x(d) }}>{tickLabel(d)}</span>
              ))}
            </div>
          </div>
          {rows.map(({ p, slots }) => {
            const st = displayStatus(snap.live[p.id], snap.data.current[p.id]);
            const q = snap.data.queues[p.id]?.length ?? 0;
            const picture = printerPicture(p.model);
            let queuedIndex = -1;
            return (
              <div key={p.id} className="tl-row" style={{ height: rowH }}>
                <button className={`tl-label ${picture ? "with-pic" : ""}`} onClick={() => onPick(p.id)}>
                  {picture && <img src={picture} alt="" />}
                  <span className="tl-text"><b>{p.name}</b><span>{STATUS_LABEL[st]}{q ? ` · ${q} queued` : ""}</span></span>
                </button>
                <div className={`tl-track ${drop?.printerId === p.id ? "drop" : ""}`} data-printer={p.id}>
                  {closed.map((c, i) => <div key={i} className="night" style={{ left: c.l, width: c.w }} />)}
                  {st === "offline" && <button className="blk off" style={{ left: 4, width: 260 }} onClick={() => onPick(p.id)}>Offline{q ? ` · ${q} plate${q > 1 ? "s" : ""} waiting` : ""}</button>}
                  {(st === "finished" || st === "stopped") && <button className="blk wait" style={{ left: Math.max(0, x(now)), width: 84 }} onClick={() => onPick(p.id)}>{st === "stopped" ? "Stopped" : "Clear bed"}</button>}
                  {st !== "offline" && slots.map((sl) => {
                    if (!sl.current) queuedIndex++;
                    const index = queuedIndex;
                    const l = Math.max(0, x(sl.start));
                    const r = Math.min(W, x(sl.end));
                    if (r <= l) return null;
                    const cls = sl.current ? (st === "error" ? "err" : st === "paused" ? "paused" : "cur") : sl.tooLong ? "next long" : "next";
                    const dragging = drag?.jobId === sl.job.id;
                    return (
                      <button key={sl.job.id} className={`blk ${cls} ${pictures ? "tall" : ""} ${dragging ? "dragging" : ""}`}
                        style={{ left: l, width: Math.max(4, r - l - 2), cursor: sl.current ? undefined : "grab" }}
                        onClick={() => { if (!moved.current) onPick(p.id); }}
                        draggable={false} onDragStart={(e) => e.preventDefault()}
                        onPointerDown={sl.current ? undefined : startDrag(p.id, index, sl.job.id)}
                        title={`${sl.job.name} · ${clock(sl.start, now, timeZone)} → ${clock(sl.end, now, timeZone)}${sl.tooLong ? " · longer than the working day: it runs into the night" : ""}`}>
                        {pictures && <PlateThumb job={sl.job} />}
                        <span className="blk-text">{sl.job.name}<small>{clock(sl.end, now, timeZone)}</small></span>
                      </button>
                    );
                  })}
                  {drop?.printerId === p.id && <div className="tl-drop" style={{ left: drop.x }} />}
                </div>
              </div>
            );
          })}
          <div className="tl-resize" onPointerDown={startResize} title="Drag down for taller rows with each plate's picture">
            <span />
          </div>
          <div className="nowline" style={{ left: LABEL + x(now) }} />
          {ghost && drag && <div className="tl-ghost" style={{ left: ghost.x + 12, top: ghost.y + 8 }}>{rows.flatMap((r) => r.slots).find((sl) => sl.job.id === drag.jobId)?.job.name}</div>}
        </div>
      </div>
    </div>
  );
}
