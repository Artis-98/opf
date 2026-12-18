const assert = require("node:assert/strict");
const base = process.env.OPF_SERVER_TEST_URL || "http://127.0.0.1:7878";
const headers = { Authorization: "Bearer ci-test-access-code", "Content-Type": "application/json" };
async function action(name, args) {
  const result = await (await fetch(base + "/api/v1/ui/act", { method: "POST", headers, body: JSON.stringify({ name, args }) })).json();
  assert.equal(result.ok, true, result.error);
  return result.value;
}
(async () => {
  assert.equal((await fetch(base + "/api/v1/ui/snapshot", { headers: { Authorization: "Bearer wrong" } })).status, 401);
  assert.equal((await fetch(base + "/", { headers: { Authorization: "Bearer wrong" } })).status, 401);
  const page = await fetch(base + "/?token=ci-test-access-code");
  assert.equal(page.status, 200);
  const html = await page.text();
  const asset = /src="([^"]+\.js)"/.exec(html)[1];
  const script = await fetch(new URL(asset, base + "/"), { headers: { Authorization: "Bearer wrong" } });
  assert.equal(script.status, 200);
  assert.match(script.headers.get("content-type"), /javascript/);
  if (!process.argv.includes("--restored")) {
    const id = await action("addPrinter", [{ name: "CI test printer", model: "A1", driver: "simulator" }]);
    await action("enqueue", [id, { name: "CI shared plate", ref: null, minutes: 30, grams: 5, filaments: [], file: null, thumbnail: null, source: "estimate" }]);
  }
  const snapshot = await (await fetch(base + "/api/v1/ui/snapshot", { headers })).json();
  assert.equal(snapshot.connection.mode, "host");
  assert.equal(snapshot.data.printers[0].name, "CI test printer");
  assert.equal(snapshot.data.queues[snapshot.data.printers[0].id][0].name, "CI shared plate");
  console.log("Shared farm, assets, authentication and saved queue checked.");
})().catch(error => { console.error(error); process.exitCode = 1; });
