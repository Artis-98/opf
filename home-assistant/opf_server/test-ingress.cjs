const assert = require("node:assert/strict");
const gateway = "http://127.0.0.1:18099";
const prefix = gateway + "/api/hassio_ingress/ci-test/";
async function until(test) {
  for (let i=0;i<80;i++) { if(await test())return; await new Promise(r=>setTimeout(r,500)); }
  throw new Error("Home Assistant sync timed out");
}
async function action(name,args) {
  const result=await (await fetch(prefix+"api/v1/ui/act",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({name,args})})).json();
  assert.equal(result.ok,true,result.error);return result.value;
}
(async()=>{
  // Direct clients cannot become ingress by supplying the gateway's headers.
  const refused=await fetch("http://127.0.0.1:8099/",{headers:{"X-Ingress-Path":"/fake","X-Forwarded-For":"172.30.32.2"}});
  assert.equal(refused.status,403);
  const page=await fetch(prefix);assert.equal(page.status,200);
  const html=await page.text(), asset=/src="([^"]+\.js)"/.exec(html)[1];
  const script=await fetch(new URL(asset,prefix));assert.equal(script.status,200);
  assert.match(script.headers.get("content-type"),/javascript/);
  assert.equal((await fetch(prefix+"api/v1/ui/snapshot")).status,200);
  assert.equal((await fetch(prefix+"api/v1/ui/network")).status,403);
  const id=await action("addPrinter",[{name:"Notification test printer",model:"A1",driver:"simulator"}]);
  await action("enqueue",[id,{name:"Alert test",ref:null,minutes:30,grams:5,filaments:[],file:null,thumbnail:null,source:"estimate"}]);
  await action("startNext",[id]);
  await new Promise(r=>setTimeout(r,1000));
  await action("stop",[id]);
  await until(async()=>{
    const data=await (await fetch(gateway+"/summary")).json();
    return Object.keys(data.states).length>=8 && data.notifications.some(n=>n.path.endsWith("/notify/mobile_app_ci_phone")&&n.body.title==="Notification test printer stopped") && data.notifications.some(n=>n.path.endsWith("/persistent_notification/create"));
  });
  console.log("Authenticated ingress, nested assets, printer sensors and phone notifications passed.");
})().catch(error=>{console.error(error);process.exitCode=1});
