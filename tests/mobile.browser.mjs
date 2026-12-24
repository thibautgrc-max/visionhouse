// Local Chromium browser test. The actual configured Formspree endpoint is
// intercepted with fixtures; no real email, address or order leaves the test.
import { chromium } from "playwright";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { ORDER_CONFIG } from "../live-order-config.js";

execFileSync(process.execPath, ["scripts/build.mjs"], {stdio:"inherit"});
const mime={html:"text/html",js:"text/javascript",css:"text/css",webp:"image/webp",png:"image/png",svg:"image/svg+xml"};
const config=JSON.parse(await readFile("vercel.json","utf8"));
const securityHeaders=Object.fromEntries(config.headers[0].headers.map(x=>[x.key,x.value]));
const server=createServer(async(req,res)=>{
  const name=new URL(req.url,"http://localhost").pathname;
  const path=name==="/" ? "/index.html":name;
  if(!/^\/(?:[\w.-]+|assets\/[\w.-]+)$/.test(path)){res.writeHead(404).end();return;}
  try{const file=await readFile(join("dist",path));res.writeHead(200,{...securityHeaders,"content-type":mime[path.split(".").at(-1)]||"application/octet-stream"}).end(file);}
  catch{res.writeHead(404).end();}
});
await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
const origin="http://127.0.0.1:"+server.address().port;
let browser;
try{
  browser=await chromium.launch({headless:true,...(process.env.CHROMIUM_EXECUTABLE_PATH?{executablePath:process.env.CHROMIUM_EXECUTABLE_PATH}:{}),args:["--no-sandbox","--disable-dev-shm-usage"]});
  const page=await browser.newPage({viewport:{width:390,height:844},isMobile:true,hasTouch:true,deviceScaleFactor:1});
  const errors=[];const submissions=[];let respond=500, unexpectedApi=0;
  page.on("pageerror",error=>errors.push(error.message));
  await page.route("**/api/**",route=>{unexpectedApi++;return route.abort();});
  await page.route(ORDER_CONFIG.endpoint,async route=>{
    const req=route.request();
    assert.equal(req.method(),"POST");submissions.push(req.postData());
    // Simulate a slow response to exercise guard against a duplicate click.
    await new Promise(resolve=>setTimeout(resolve,200));
    await route.fulfill({status:respond,headers:{"access-control-allow-origin":origin},json:respond===200?{ok:true}:{error:"Erreur locale simulée"}});
  });
  const visible=async selector=>page.locator(selector).first().waitFor({state:"visible"});
  const noOverflow=async()=>assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),"Horizontal overflow");
  const screenshot=async name=>{if(process.env.MOBILE_SCREENSHOT_DIR)await page.screenshot({path:join(process.env.MOBILE_SCREENSHOT_DIR,name),fullPage:true});};
  const field=name=>page.locator('#deliveryForm [name="'+name+'"]');
  await page.goto(origin+"/");
  assert(await page.locator("#continueDraft").isDisabled());
  assert(await page.locator(".hero img").evaluate(img=>img.complete&&img.naturalWidth>0));
  await noOverflow();await screenshot("vh-formspree-home.png");
  await page.locator("#ref").fill("53");
  await page.locator("#price").fill("abc");
  await page.getByText("Saisissez un prix valide, par exemple 29,90.").waitFor();
  assert(await page.locator("#continueDraft").isDisabled());
  await page.locator("#price").fill("29,90");await page.locator("#variant").fill("M Noir");
  await page.locator("#draftPlus").click();await visible("#draftPreview");
  assert.equal((await page.locator("#entryTotalValue").textContent()).replace(/\s/g,""),"59,80€");
  await screenshot("vh-formspree-draft.png");
  await page.locator("#addMore").click();await visible("#basket");
  assert.equal(await page.locator("#cartCount").textContent(),"2");
  await page.locator("#ref").fill("54");await page.locator("#price").fill("12.90");
  await page.locator("#continueDraft").click();await visible("#deliveryForm");
  await page.locator("#summaryPanel summary").click();
  assert.equal((await page.locator("#summarySubtotal").textContent()).replace(/\s/g,""),"72,70€");
  await page.locator("#summaryPanel summary").click();
  await field("shipping").first().check();
  await visible("#relayPanel");
  await field("relayChoice").nth(1).check();await visible("#relayDetailsPanel");
  await field("relayDetails").fill("Relais de test, Montpellier");
  for(const [name,value] of Object.entries({first:"Test",last:"Interne",email:"test@example.invalid",phone:"0600000000",address:"Adresse test",postal:"34000",city:"Montpellier"}))await field(name).fill(value);
  await noOverflow();await screenshot("vh-formspree-delivery.png");
  await page.locator("#stickySend").click();
  await page.getByText(/Nous n’avons pas pu vérifier la réception/).waitFor();
  assert.equal(submissions.length,1);assert.equal(await page.locator("#cartCount").textContent(),"3");
  assert.equal(await field("first").inputValue(),"Test");
  const firstPayload=submissions[0];assert(firstPayload.includes("DEMANDE À VÉRIFIER — NON PAYÉE"));assert(firstPayload.includes("M Noir"));assert(firstPayload.includes("Relais de test, Montpellier"));
  const requestId=firstPayload.match(/VH-[A-Z0-9-]{36}/)?.[0];assert(requestId);
  respond=200;await page.locator("#stickySend").click();
  assert(await page.locator("#stickySend").isDisabled());
  await page.getByRole("heading",{name:"Demande transmise !"}).waitFor();
  assert.equal(submissions.length,2);
  assert(submissions[1].includes(requestId));assert.equal(await page.locator("#cartCount").textContent(),"0");
  assert.equal(await page.locator("#receiptRef").textContent(),requestId);
  await page.reload();await visible("#confirmation");
  await page.locator("#newOrder").click();await visible("#shop");assert.equal(await page.locator("#cartCount").textContent(),"0");
  for(const width of [320,375,430,1280]){
    await page.setViewportSize({width,height:844});await page.goto(origin+"/?ref=54");
    assert.equal(await page.locator("#ref").inputValue(),"54");await page.locator("#price").fill("12,90");await visible("#draftPreview");await noOverflow();
  }
  assert.equal(unexpectedApi,0,"The order request must work without the gateway or database");
  assert.deepEqual(errors,[]);
  console.log("OK — 5 tailles d'écran, prix manuel, quantités, panier multiple, livraison et relais, Formspree simulé, reprise après erreur et confirmation uniquement après succès.");
}finally{await browser?.close();await new Promise(resolve=>server.close(resolve));}
