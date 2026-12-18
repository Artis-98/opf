import { createHash } from "node:crypto";
import { farmNews, statuses, displayStatus, type FarmNews } from "../core/status";
import type { Snapshot, PrinterStatus } from "../core/types";
import type { Host } from "./host";

interface Options {
  token: string;
  services: string[];
  persistent: boolean;
  sensors: boolean;
  offlineSeconds: number;
  /** Overridden only in tests; production uses Supervisor's internal Core proxy. */
  api?: string;
}
type Pending = { news: FarmNews; delivered: Set<string>; key: string };

export function startHomeAssistant(host: Pick<Host, "snapshot" | "subscribe">, options: Options) {
  const api = options.api ?? "http://supervisor/core/api";
  const services = options.services.map(s => s.replace(/^notify\./, ""));
  if (services.some(s => !/^[a-z0-9_]+$/.test(s))) throw new Error("Use notification service names such as notify.mobile_app_my_phone.");
  let before: Record<string, PrinterStatus> = statuses(host.snapshot());
  let physical = Object.fromEntries(host.snapshot().data.printers.map(p => [p.id, host.snapshot().live[p.id]?.status ?? "offline"]));
  const offline = new Map<string, number>();
  const outbox = new Map<string, Pending>();
  const published = new Map<string, { json: string; at: number }>();
  let busy = false, stopped = false;
  const controller = new AbortController();
  const call = async (path: string, data?: unknown, method = "POST") => {
    const response = await fetch(api + path, { method, headers: { Authorization: `Bearer ${options.token}`, "Content-Type": "application/json" },
      ...(data === undefined ? {} : { body: JSON.stringify(data) }), signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]) });
    if (!response.ok && !(method === "DELETE" && response.status === 404)) throw new Error(`Home Assistant answered ${response.status}`);
  };
  const queue = (news: FarmNews, key: string) => {
    // Bound a long Home Assistant outage and replace older identical notices for a printer.
    if (outbox.size >= 100) outbox.delete(outbox.keys().next().value!);
    outbox.set(key, { news, key, delivered: new Set() });
  };
  const observe = (snapshot: Snapshot) => {
    const now = statuses(snapshot);
    for (const news of farmNews(before, snapshot)) queue(news, `${news.printerId}:${now[news.printerId]}`);
    for (const p of snapshot.data.printers) {
      // Use the physical connection, even if a stopped plate is waiting for its bed to be cleared.
      if (snapshot.live[p.id]?.status === "offline") {
        if (physical[p.id] && physical[p.id] !== "offline" && !offline.has(p.id)) offline.set(p.id, Date.now());
      } else offline.delete(p.id);
    }
    for (const id of offline.keys()) if (!snapshot.data.printers.some(p => p.id === id)) offline.delete(id);
    before = now;
    physical = Object.fromEntries(snapshot.data.printers.map(p => [p.id, snapshot.live[p.id]?.status ?? "offline"]));
  };
  const unsubscribe = host.subscribe(observe);
  async function flush() {
    if (busy || stopped) return;
    busy = true;
    try {
      const snap = host.snapshot();
      for (const [id, since] of offline) if (since !== Infinity && Date.now() - since >= options.offlineSeconds * 1000) {
        const printer = snap.data.printers.find(p => p.id === id);
        if (printer) queue({ printerId: id, title: `${printer.name} is offline`, body: "OPF lost contact with the printer. Check its power and network connection." }, `${id}:offline`);
        offline.set(id, Infinity);
      }
      for (const [key, pending] of outbox) {
        const targets = [...(options.persistent ? ["persistent_notification"] : []), ...services.map(s => `notify/${s}`)];
        for (const target of targets) {
          if (stopped) return;
          if (pending.delivered.has(target)) continue;
          const { title, body } = pending.news;
          try {
            await call(target === "persistent_notification" ? "/services/persistent_notification/create" : `/services/${target}`, {
              title, message: body,
              ...(target === "persistent_notification" ? { notification_id: `opf_${pending.news.printerId}` } : {}),
            });
            pending.delivered.add(target);
          } catch (e) { if (!stopped) console.error("OPF notification:", (e as Error).message); }
        }
        // A newer event might have replaced this one during an HTTP request.
        if (outbox.get(key) === pending && targets.every(t => pending.delivered.has(t))) outbox.delete(key);
      }
      if (options.sensors) {
        const active = new Set<string>();
        for (const printer of snap.data.printers) {
          const live = snap.live[printer.id], status = displayStatus(live, snap.data.current[printer.id]);
          const id = createHash("sha256").update(printer.id).digest("hex").slice(0, 12);
          const available = !!live && live.status !== "offline";
          const readings = {
            status: { state: status, attributes: { icon: "mdi:printer-3d", current_print: snap.data.current[printer.id]?.name ?? live?.jobName ?? null, error: live?.error ?? null } },
            progress: { state: available ? Math.round((live.progress ?? 0) * 100) : "unavailable", attributes: { unit_of_measurement: "%", icon: "mdi:progress-clock" } },
            remaining: { state: available && live.remainingSec !== null ? Math.ceil(live.remainingSec / 60) : "unavailable", attributes: { unit_of_measurement: "min", icon: "mdi:timer-outline" } },
            queue: { state: snap.data.queues[printer.id]?.length ?? 0, attributes: { icon: "mdi:playlist-play" } },
          };
          for (const [name, reading] of Object.entries(readings)) {
            if (stopped) return;
            const entity = `sensor.opf_${id}_${name}`;
            active.add(entity);
            const data = { ...reading, attributes: { ...reading.attributes, friendly_name: `${printer.name} ${name}`, source: "OPF" } };
            const json = JSON.stringify(data);
            const previous = published.get(entity);
            // Core's REST-created states disappear on a HA restart; refresh even unchanged readings.
            if (previous?.json !== json || Date.now() - previous.at >= 60_000) {
              await call(`/states/${entity}`, data); published.set(entity, { json, at: Date.now() });
            }
          }
        }
        for (const entity of published.keys()) if (!active.has(entity)) { await call(`/states/${entity}`, undefined, "DELETE"); published.delete(entity); }
      }
    } catch (e) {
      if (!stopped) console.error("OPF Home Assistant sync:", (e as Error).message);
    } finally { busy = false; }
  }
  const timer = setInterval(() => void flush(), 15_000);
  const ready = flush();
  return { ready, flush, stop() { stopped = true; clearInterval(timer); unsubscribe(); controller.abort(); } };
}
