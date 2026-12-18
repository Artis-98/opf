import { afterEach, describe, expect, it, vi } from "vitest";
import { emptyFarm } from "../core/farm";
import { emptyLive } from "../core/driver";
import type { Snapshot } from "../core/types";
import { startHomeAssistant } from "./home-assistant";

const bridges: ReturnType<typeof startHomeAssistant>[] = [];
afterEach(() => { bridges.splice(0).forEach(b => b.stop()); vi.unstubAllGlobals(); vi.useRealTimers(); vi.restoreAllMocks(); });
function fixture(status: "printing" | "stopped" | "offline" = "printing", sensors = false) {
  const data = emptyFarm();
  data.printers = [{ id: "printer-1", name: "Mirdza", model: "A1", driver: "simulator" }];
  data.queues["printer-1"] = [];
  data.current["printer-1"] = null;
  const snap: Snapshot = { data, live: { "printer-1": { ...emptyLive(status), jobName: "Bracket", progress: 0.5, remainingSec: 120 } }, slicer: { found: false, name: null, path: null }, demo: false };
  let subscriber: ((s: Snapshot) => void) | null = null;
  const fetcher = vi.fn(async () => new Response("[]", { status: 200 }));
  vi.stubGlobal("fetch", fetcher);
  const bridge = startHomeAssistant({ snapshot: () => structuredClone(snap), subscribe: cb => { subscriber = cb; return () => { subscriber = null; }; } }, {
    token: "private-supervisor-token", services: ["notify.mobile_app_artiss_iphone"], persistent: true, sensors, offlineSeconds: 60,
  });
  bridges.push(bridge);
  return { snap, bridge, fetcher, change(status: Snapshot["live"][string]["status"]) { snap.live["printer-1"].status = status; subscriber?.(structuredClone(snap)); } };
}
describe("Home Assistant farm status and notifications", () => {
  it("does not announce startup, then sends a finished notice to the selected phone and HA once", async () => {
    const f = fixture(); await f.bridge.ready;
    expect(f.fetcher).not.toHaveBeenCalled();
    f.change("finished"); await f.bridge.flush();
    expect(f.fetcher).toHaveBeenCalledTimes(2);
    const requests = f.fetcher.mock.calls as unknown as [string, RequestInit][];
    expect(requests[0][0]).toBe("http://supervisor/core/api/services/persistent_notification/create");
    expect(requests[1][0]).toContain("/services/notify/mobile_app_artiss_iphone");
    expect(JSON.parse(requests[1][1].body as string)).toMatchObject({ title: "Mirdza finished", message: "Bracket is done. Clear the bed." });
    expect(requests[1][1].headers).toHaveProperty("Authorization", "Bearer private-supervisor-token");
    f.change("finished"); await f.bridge.flush();
    expect(f.fetcher).toHaveBeenCalledTimes(2);
  });
  it("waits for a sustained disconnect, suppresses brief ones, and notices offline even for a stopped job", async () => {
    vi.useFakeTimers();
    const f = fixture("stopped"); await f.bridge.ready;
    f.snap.data.current["printer-1"] = { id: "j", name: "Bracket", file: null, ref: null, createdAt: 0, minutes: 1, grams: 1, filaments: [], thumbnail: null, source: "estimate", stopped: "ask" };
    f.change("offline"); await vi.advanceTimersByTimeAsync(30_000);
    f.change("stopped"); await vi.advanceTimersByTimeAsync(60_000);
    expect(f.fetcher).not.toHaveBeenCalled();
    f.change("offline"); await vi.advanceTimersByTimeAsync(60_000);
    expect(f.fetcher).toHaveBeenCalledTimes(2);
    expect(JSON.parse((f.fetcher.mock.calls as unknown as [string, RequestInit][])[0][1].body as string).title).toBe("Mirdza is offline");
    await vi.advanceTimersByTimeAsync(120_000);
    expect(f.fetcher).toHaveBeenCalledTimes(2);
  });
  it("does not send an offline alert for printers already offline at startup", async () => {
    vi.useFakeTimers(); const f = fixture("offline"); await f.bridge.ready;
    f.change("offline"); await vi.advanceTimersByTimeAsync(120_000);
    expect(f.fetcher).not.toHaveBeenCalled();
  });
  it("retries failed phone delivery without repeating a delivered persistent notification", async () => {
    const f = fixture(); await f.bridge.ready;
    vi.spyOn(console, "error").mockImplementation(() => {});
    f.fetcher.mockResolvedValueOnce(new Response("[]")).mockResolvedValueOnce(new Response("unavailable", { status: 503 }));
    f.change("error"); await f.bridge.flush();
    await f.bridge.flush();
    expect(f.fetcher).toHaveBeenCalledTimes(3);
    expect((f.fetcher.mock.calls as unknown as [string, RequestInit][])[2][0]).toContain("mobile_app_artiss_iphone");
  });
  it("publishes dashboard sensors without printer credentials, updates changes and removes deleted printers", async () => {
    const f = fixture("printing", true); await f.bridge.ready;
    expect(f.fetcher).toHaveBeenCalledTimes(4);
    const requests = f.fetcher.mock.calls as unknown as [string, RequestInit][];
    expect(requests[0][0]).toMatch(/\/states\/sensor\.opf_[a-f0-9]+_status$/);
    expect(JSON.parse(requests[1][1].body as string).state).toBe(50);
    expect(JSON.parse(requests[2][1].body as string).state).toBe(2);
    expect(JSON.stringify(requests)).not.toContain(f.snap.data.settings.api.token);
    await f.bridge.flush(); expect(f.fetcher).toHaveBeenCalledTimes(4);
    f.snap.data.printers = []; await f.bridge.flush();
    expect(f.fetcher).toHaveBeenCalledTimes(8);
    expect((f.fetcher.mock.calls as unknown as [string, RequestInit][])[4][1].method).toBe("DELETE");
  });
});
