import type { UpdateInfo } from "../../preload/api";

const DAY = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/** "1h 05m", "42m", "30s" */
export function dur(sec: number | null | undefined): string {
  if (sec === null || sec === undefined) return "–";
  sec = Math.max(0, Math.round(sec));
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60);
  if (h) return `${h}h ${String(m).padStart(2, "0")}m`;
  if (m) return `${m}m`;
  return `${sec}s`;
}

/** "1:05:09" */
export function hms(sec: number | null | undefined): string {
  if (sec === null || sec === undefined) return "–:––:––";
  sec = Math.max(0, Math.round(sec));
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

/** "16:42" today, "Thu 09:40" on another day. */
export function clock(d: Date | null | undefined, now = new Date(), timeZone?: string): string {
  if (!d) return "–";
  if (timeZone) {
    const hm = d.toLocaleTimeString("en-GB", { timeZone, hour: "2-digit", minute: "2-digit" });
    return d.toLocaleDateString("en", { timeZone }) === now.toLocaleDateString("en", { timeZone }) ? hm : `${dayName(d, timeZone)} ${hm}`;
  }
  const hm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  return d.toDateString() === now.toDateString() ? hm : `${DAY[d.getDay()]} ${hm}`;
}

export function dayName(d: Date, timeZone?: string): string {
  if (timeZone) return d.toLocaleDateString("en", { timeZone, weekday: "short" });
  return DAY[d.getDay()];
}

export function shortDate(iso: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (isNaN(d.getTime())) return iso;
  return `${DAY[d.getDay()]} ${d.getDate()} ${d.toLocaleString("en", { month: "short" })}`;
}

/** What the one update button says. An installer closes OPF for a moment, so it does not say Restart. */
export function updateLabel(u: UpdateInfo): string {
  if (u.downloading) return "Downloading update…";
  if (u.download) return `${u.changes[0]?.subject ?? "A new OPF is out"} · Download`;
  if (u.installer) return "Update ready · Install";
  return u.ready ? "Update ready · Restart" : "Update available · Restart";
}
