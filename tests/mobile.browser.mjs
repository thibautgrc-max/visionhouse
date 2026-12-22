// Browser acceptance test. Everything under /api/gateway is a local fixture:
// never connects to payment, carrier, database or production.
import { chromium } from "playwright";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";

execFileSync(process.execPath, ["scripts/build.mjs"], {stdio:"inherit"});
const mime = {html:"text/html",js:"text/javascript",css:"text/css",webp:"image/webp",png:"image/png",svg:"image/svg+xml"};
const server = createServer(async (req,res) => {
  const name = new URL(req.url,"http://localhost").pathname;
  const path = name === "/" ? "/index.html" : name;
  if (!/^\/(?:[\w.-]+|assets\/[\w.-]+)$/.test(path)) {res.writeHead(404).end();return;}
  try { const file=await readFile(join("dist",path));res.writeHead(200,{"content-type":mime[path.split(".").at(-1)]||"application/octet-stream"}).end(file); }
  catch {res.writeHead(404).end();}
});
await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
const origin = "http://127.0.0.1:"+server.address().port;
let browser;
try {
  browser = await chromium.launch({headless:true,...(process.env.CHROMIUM_EXECUTABLE_PATH?{executablePath:process.env.CHROMIUM_EXECUTABLE_PATH}:{}),args:["--no-sandbox","--disable-dev-shm-usage"]});
  const products=[{ref:"53",name:"Ensemble de test",variant:"M · Noir",price:2990,stock:3,active:true},{ref:"54",name:"Article de test",price:1290,stock:1,active:true}];
  const catalog={products,shipping:[{id:"mondial",name:"Mondial Relay",detail:"Point relais",price:450,relay:true},{id:"chrono",name:"Chronopost",detail:"À domicile",price:650,relay:false}],legal:{name:"Test interne",url:"https://example.invalid/cgv",contact:"test@example.invalid"},checkoutReady:true,demo:false,live:{active:true,title:"Live de test",featured:"53"}};
  let offline=false, paid=false, checkoutPayload, checkoutCalls=0;
  const errors=[];
  const page=await browser.newPage({viewport:{width:390,height:844},isMobile:true,hasTouch:true,deviceScaleFactor:1});
  page.on("pageerror",error=>errors.push(error.message));
  await page.route("**/api/gateway?*",async route=>{
    const url=new URL(route.request().url()),action=url.searchParams.get("action");
    let body;
    if(action==="catalog"){if(offline)return route.fulfill({status:503,json:{error:"Catalogue indisponible"}});body=catalog;}
    else if(action==="points")body={points:[{id:"000001",name:"Relais de test",address:"1 rue de test",postal:"34000",city:"Montpellier"}]};
    else if(action==="checkout"){checkoutCalls++;checkoutPayload=route.request().postDataJSON();body={url:"/?order="+checkoutPayload.request};}
    else if(action==="order"){body={order:{id:"VH-TEST",status:paid?"paid":"pending",lines:[{ref:"53",name:"Ensemble de test",price:2990,qty:2},{ref:"54",name:"Article de test",price:1290,qty:1}],deliveryPrice:450,total:7720,tracking:""}};}
    else return route.fulfill({status:404,json:{error:"Route non prévue dans le test"}});
    return route.fulfill({status:200,json:body});
  });
  const visible=async selector=>{await page.locator(selector).first().waitFor({state:"visible"});};
  const noOverflow=async()=>assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),"Horizontal overflow");
  const screenshot=async name=>{if(process.env.MOBILE_SCREENSHOT_DIR)await page.screenshot({path:join(process.env.MOBILE_SCREENSHOT_DIR,name),fullPage:true});};
  // Outage and controlled retry.
  offline=true;
  await page.goto(origin+"/?ref=53");
  await visible("#retryCatalog");assert(await page.locator("#checkoutBtn").isDisabled());
  offline=false;await page.locator("#retryCatalog").click();
  await visible("#product .actions");await noOverflow();
  assert(await page.locator(".hero-logo").evaluate(img=>img.complete&&img.naturalWidth>0));
  await screenshot("vh-mobile-shop.png");
  // No catalogue browsing or featured product: the live supplies the reference.
  assert.equal(await page.locator("#catalogPanel, #featuredPanel").count(),0);
  assert(await page.locator("#draftContinue").isDisabled());
  await page.locator("#ref").fill("5");
  await page.getByText("Référence introuvable. Vérifiez le numéro annoncé.").waitFor();
  await page.locator("#ref").fill("53");
  await page.locator("#announcedPrice").fill("19,90");
  await page.getByText(/Le prix saisi ne correspond pas/).waitFor();
  assert(await page.locator("#draftContinue").isDisabled());
  assert(await page.locator("#draftAddMore").isDisabled());
  assert.equal(await page.locator("#count").textContent(),"0");

  // Add a first product, then enter another and go straight to delivery.
  await page.locator("#ref").fill("54");
  await page.locator("#announcedPrice").fill("12.90");
  await page.locator("#draftAddMore").click();
  await visible("#mobileCart");assert.equal(await page.locator("#count").textContent(),"1");
  assert.equal(await page.locator("#ref").inputValue(),"");
  assert.equal(await page.locator("#announcedPrice").inputValue(),"");
  await page.locator("#ref").fill("53");
  await page.locator("#announcedPrice").fill("29,90");
  await page.getByText(/Référence et prix vérifiés/).waitFor();
  assert(await page.locator("#checkoutBtn").isDisabled(),"Pending draft must not be silently omitted");
  await page.locator("#product").getByRole("button",{name:"Augmenter la quantité"}).click();
  await noOverflow();await screenshot("vh-live-price.png");
  await page.locator("#draftContinue").click();
  await visible("#checkoutForm");assert(await page.locator("#payBtn").isDisabled());
  await page.locator("#mobilePayBtn").click();assert.equal(await page.evaluate(()=>document.activeElement.name),"first");
  for(const [name,value] of Object.entries({first:"Test",last:"Interne",email:"test@example.invalid",phone:"0600000000",address:"1 rue de test",postal:"34000",city:"Montpellier"}))await page.locator('[name="'+name+'"]').fill(value);
  await page.locator('[name="shipping"][value="mondial"]').check();
  await visible('#points input[name="point"]');await page.locator('#points input[name="point"]').check();
  assert(await page.locator("#payBtn").isDisabled());
  await page.locator("#accepted").check();
  assert.equal((await page.locator("#grandTotal").textContent()).replace(/\s/g,""),"77,20€");
  assert.equal((await page.locator("#mobilePayTotal").textContent()).replace(/\s/g,""),"77,20€");
  // A changed postal code invalidates the previously selected point.
  await page.locator('[name="postal"]').fill("34001");assert(await page.locator("#payBtn").isDisabled());
  await page.locator('[name="postal"]').fill("34000");await page.locator("#findPoints").click();await visible('#points input[name="point"]');await page.locator('#points input[name="point"]').check();
  await noOverflow();await screenshot("vh-mobile-checkout.png");
  await page.locator("#mobilePayBtn").click();await visible("#confirmation");
  await page.getByRole("heading",{name:"Paiement en attente"}).waitFor();
  assert.equal(checkoutCalls,1);assert.equal(checkoutPayload.expectedTotal,7720);assert.equal(checkoutPayload.shipping,"mondial");assert.equal(checkoutPayload.point,"000001");assert.deepEqual(checkoutPayload.items,[{ref:"53",qty:2},{ref:"54",qty:1}]);
  paid=true;await page.getByRole("button",{name:"Actualiser le statut"}).click();
  await page.getByRole("heading",{name:"Merci pour votre commande !"}).waitFor();
  await page.getByRole("button",{name:"Retour à la boutique"}).click();
  await visible("#shop");assert.equal(await page.locator("#count").textContent(),"0");
  assert.deepEqual(errors,[]);
  for(const width of [320,375,430,1280]){
    await page.setViewportSize({width,height:844});await page.goto(origin+"/?ref=54");await visible("#product .actions");await page.locator("#announcedPrice").fill("12,90");assert.equal(await page.locator("#draftContinue").isEnabled(),true);await noOverflow();
  }
  console.log("OK — référence et prix annoncé, rejet du prix erroné, ajout multiple, accès direct livraison, relais, total, confirmation et tailles 320/375/390/430/1280 px.");
} finally {await browser?.close();await new Promise(resolve=>server.close(resolve));}
