import { useEffect, useState } from "react";
import { opf } from "../bridge";
import type { FarmConnectionInfo, FoundFarm } from "../../../preload/api";

/** How a found farm is called: Home Assistant, or the PC's name. */
export function farmLabel(f: FoundFarm): string {
  return f.kind === "home-assistant" ? "Home Assistant" : f.name ?? "OPF farm";
}

/** The shared farms on this PC's network; searched once when shown, and again on request. */
export function useFoundFarms(): { found: FoundFarm[] | null; search(): void } {
  const [found, setFound] = useState<FoundFarm[] | null>(null);
  const search = () => {
    if (!opf.findFarms) return setFound([]);
    setFound(null);
    void opf.findFarms().then(setFound, () => setFound([]));
  };
  useEffect(search, []);
  return { found, search };
}

export function FarmConnection() {
  const { found, search } = useFoundFarms();
  const [info, setInfo] = useState<FarmConnectionInfo | null>(null);
  const [client, setClient] = useState(false);
  const [share, setShare] = useState(false);
  const [address, setAddress] = useState("");
  const [token, setToken] = useState("");
  const [copyFarm, setCopyFarm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    if (!opf.farmConnection) return;
    void opf.farmConnection().then(value => {
      setInfo(value); setClient(value.mode === "client"); setShare(value.mode === "host"); setAddress(value.address); setToken(value.mode === "client" ? value.token : "");
    }).catch(() => setError("Open Settings in the OPF app on this computer to change its farm connection."));
  }, []);
  const save = async () => {
    if (!opf.configureFarm || !info) return;
    setBusy(true); setError("");
    try {
      const result = await opf.configureFarm({ mode: client ? "client" : share ? "host" : "local", address, token, copyFarm: client && copyFarm });
      if (!result.ok) throw new Error(result.error);
      // The desktop window reopens itself. Embedded Farm/Timeline pages reconnect through their local service.
      if (location.protocol !== "file:") {
        let attempts = 0;
        const timer = setInterval(async () => {
          try {
            const current = await opf.farmConnection!();
            if (current.runtimeId !== info.runtimeId) { clearInterval(timer); location.reload(); return; }
          } catch { /* the farm is restarting */ }
          if (++attempts >= 45) { clearInterval(timer); setBusy(false); setError("Open OPF again to finish restarting. Your saved connection will be used."); }
        }, 2000);
      }
    } catch (e) { setBusy(false); setError((e as Error).message); }
  };
  if (opf.isDemo) return null;
  return <section className="farm-connection">
    <div className="section-title">Shared farm</div>
    {error && <div className="banner err" role="alert">{error}</div>}
    {info && <>
      {opf.findFarms && <div className="fg found-farms">
        <label>Shared farms on your network</label>
        {found === null && <p className="help muted"><span className="opf-spinner" /> Searching your network…</p>}
        {found?.length === 0 && <p className="help muted">None found. <button type="button" className="btn ghost" onClick={search}>Search again</button></p>}
        {found?.map(f => <div key={f.address} className="found-farm">
          <span><b>{farmLabel(f)}</b> <span className="muted">{f.address}</span></span>
          {info.mode === "client" && info.address === f.address
            ? <span className="muted">Connected</span>
            : <button type="button" className="btn" disabled={busy} onClick={() => {
              setClient(true); setAddress(f.address); setToken("");
              setTimeout(() => document.getElementById("farm-access-code")?.focus(), 0);
            }}>Connect</button>}
        </div>)}
      </div>}
      <label className="check"><input type="radio" name="farm-location" checked={!client} disabled={busy} onChange={() => setClient(false)} />Use the farm on this computer</label>
      {!client && <>
        <label className="check"><input type="checkbox" checked={share} disabled={busy} onChange={e => setShare(e.target.checked)} />Share this farm on the local network</label>
        <p className="help muted">This choice is saved for every startup. Closing the window keeps the farm running by the clock. Quitting OPF or switching this PC off stops sharing. Use a Home Assistant OPF server if your PCs need to be switched off.</p>
        {info.mode === "host" && <>
          <div className="fg"><label>Main farm address</label>{info.addresses.map(value => <input key={value} className="input" aria-label="Shared farm address" readOnly value={value} onFocus={e => e.currentTarget.select()} />)}</div>
          <div className="fg"><label htmlFor="farm-share-code">Farm access code</label><input id="farm-share-code" className="input" readOnly value={info.token} onFocus={e => e.currentTarget.select()} /></div>
          <p className="help muted">Enter this address and access code on your other PCs. If Windows asks, allow OPF on your private network.</p>
        </>}
      </>}
      <label className="check"><input type="radio" name="farm-location" checked={client} disabled={busy} onChange={() => setClient(true)} />Connect to an existing farm</label>
      {client && <>
        <div className="fg"><label htmlFor="farm-address">Main farm address</label><input id="farm-address" className="input" placeholder="http://192.168.1.49:7878" value={address} disabled={busy} onChange={e => setAddress(e.target.value)} /></div>
        <div className="fg"><label htmlFor="farm-access-code">Farm access code</label><input id="farm-access-code" type="password" autoComplete="off" className="input" value={token} disabled={busy} onChange={e => setToken(e.target.value)} /></div>
        <p className="help muted">Use your main PC's shared farm or the OPF server on Home Assistant. The server owns the printers, queues and schedule. Prepare and Preview still run on this PC.</p>
        {info.mode !== "client" && info.localPrinters > 0 && <><label className="check"><input type="checkbox" checked={copyFarm} disabled={busy} onChange={e => setCopyFarm(e.target.checked)} />Copy this PC's printers, queues and files to the empty server</label><p className="help muted">The destination must be empty. This PC's saved farm is retained as a backup. Start with the PC that already has your printers; then connect the other PCs without copying.</p></>}
      </>}
      <button type="button" className="btn pri" disabled={busy} onClick={() => void save()}>{busy ? "Checking connection / restarting…" : "Save connection and restart OPF"}</button>
    </>}
  </section>;
}
