import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { randomUUID, randomBytes } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import pg from "pg";
import { store } from "../lib/store.js";
import { normalizeCart, publicOrder } from "../lib/domain.js";
import { getShippingMethods, createShippingLabel } from "../lib/shipping.js";
import { sendOrderConfirmation, dispatchNotificationEvents } from "../lib/notifications.js";
import gateway from "../api/gateway.js";

test("configuration absente : catalogue et routes sensibles fermés", async () => {
  delete process.env.DATABASE_URL;
  delete process.env.MONDIAL_CONTRACT_VERIFIED;
  delete process.env.CHRONO_CONTRACT_VERIFIED;
  assert.deepEqual(await getShippingMethods(), []);
  assert.equal((await gateway.fetch(new Request("https://example.invalid/api/gateway?action=admin"))).status,503);
  assert.equal((await gateway.fetch(new Request("https://example.invalid/api/gateway?action=unknown"))).status,404);
  assert.equal((await gateway.fetch(new Request("https://example.invalid/api/gateway?action=checkout"))).status,405);
  await assert.rejects(createShippingLabel({ status:"pending" },{}));
  assert.deepEqual(normalizeCart([{ref:"X",qty:1},{ref:"x",qty:2}]), [{ref:"X",qty:3}]);
});

test("PostgreSQL embarqué : migrations, stock, paiement et notifications", async () => {
  // Isolation totale : aucun serveur PostgreSQL ou Stripe externe n'est contacté.
  const db = new PGlite();
  const schemas = ["database/schema.sql","database/migrations/001_notifications.sql"];
  const originalConnect = pg.Pool.prototype.connect, originalQuery = pg.Pool.prototype.query;
  try {
    for (let i=0;i<2;i++) for (const path of schemas) await db.exec(await readFile(path,"utf8"));
    await db.exec("SET ROLE vh_app");
    const query = async (sql, params = []) => {
      const r = await db.query(sql, params);
      return { rows:r.rows, rowCount:r.rows.length || r.affectedRows || 0 };
    };
    pg.Pool.prototype.query = query;
    pg.Pool.prototype.connect = async () => ({ query, release() {} });
    process.env.DATABASE_URL = "postgresql://test:test@local.invalid/test";
    process.env.CUSTOMER_DATA_KEY = randomBytes(32).toString("base64url");
    process.env.NOTIFICATIONS_ENABLED = "1";
    process.env.NOTIFICATION_FROM_EMAIL = "test@example.invalid";
    process.env.NOTIFICATION_ADMIN_EMAILS = "admin@example.invalid";
    process.env.RESEND_API_KEY = "local-test-not-sent";
    const product = {ref:"TEST",name:"Test interne",variant:"",size:"",color:"",price:1500,stock:5,image:"",active:true};
    await store.saveProduct({product,expectedStock:null,actor:"thibaut"});
    const key = randomUUID();
    const input = {
      key,fingerprint:"a".repeat(64),items:[{ref:"TEST",qty:2}],
      customer:{first:"Test",last:"Client",email:"test@example.invalid",phone:"0612345678",address:"1 rue Test",extra:"",postal:"34000",city:"Montpellier"},
      shipping:{id:"chrono",name:"Chronopost",price:500,relay:false,point:null},
      expectedTotal:3500,acceptedAt:new Date().toISOString(),legalVersion:"test",legalUrl:"https://example.invalid/legal",checkoutOrigin:"https://example.invalid",checkoutExpiresAt:Math.floor(Date.now()/1000)+3600
    };
    await assert.rejects(store.reserveOrder({...input,expectedTotal:1}));
    const first = await store.reserveOrder(input);
    assert.equal(first.total,3500);
    assert.equal((await store.reserveOrder(input)).id,first.id);
    assert.equal((await store.getCatalog()).products[0].stock,3);
    await assert.rejects(store.reserveOrder({...input,key:randomUUID(),items:[{ref:"TEST",qty:4}],expectedTotal:6500}));
    await assert.rejects(store.setTracking({key,tracking:"TEST123",actor:"thibaut",shipped:true}));
    await assert.rejects(sendOrderConfirmation(first));
    const token = await store.claimPaymentCreation(key,{leaseSeconds:60,maxAgeSeconds:82800});
    assert.ok(token);
    assert.equal(await store.claimPaymentCreation(key,{leaseSeconds:60,maxAgeSeconds:82800}),null);
    const update={key,stripeId:"cs_live_testfixture",stripeStatus:"complete",stripeUrl:"",stripeExpiresAt:input.checkoutExpiresAt,amount:3500,currency:"eur",eventId:"evt_localfixture",transition:"paid"};
    const paid = await store.applyStripeUpdate(update);
    assert.equal(paid.status,"paid"); // store-only trusted-event fixture, never a real Stripe payment.
    assert.equal((await store.applyStripeUpdate(update)).status,"paid");
    const inventory=(await store.getCatalog()).products[0];
    assert.equal(inventory.stock,3); assert.equal(inventory.reservedStock,0);
    assert.equal(Object.hasOwn(publicOrder(paid),"customer"),false);
    assert.equal((await query("SELECT event_type FROM vh_notification_events")).rows[0].event_type,"paid");
    assert.equal((await dispatchNotificationEvents()).dispatched,1);
    assert.equal((await sendOrderConfirmation(paid)).duplicate,true);
    const outbox=await query("SELECT * FROM vh_notifications");
    assert.equal(outbox.rowCount,2);
    assert.ok(outbox.rows.every(r=>!JSON.stringify(r).includes("test@example.invalid")));
    await store.setTracking({key,tracking:"TEST123",label:"https://example.invalid/label",actor:"thibaut",shipped:false});
    assert.equal((await store.getOrder(key)).shipmentStatus,"label_created");
    await store.setTracking({key,tracking:"TEST123",actor:"thibaut",shipped:true});
    assert.equal((await store.getOrder(key)).shipmentStatus,"shipped");
    assert.equal((await dispatchNotificationEvents()).failed,0);
    await assert.rejects(query("UPDATE vh_orders SET status='failed' WHERE key=$1",[key]));
    assert.equal((await store.getOrder(key)).status,"paid");
  } finally {
    pg.Pool.prototype.connect=originalConnect; pg.Pool.prototype.query=originalQuery;
    for (const key of ["DATABASE_URL","CUSTOMER_DATA_KEY","NOTIFICATIONS_ENABLED","NOTIFICATION_FROM_EMAIL","NOTIFICATION_ADMIN_EMAILS","RESEND_API_KEY"]) delete process.env[key];
    await db.close();
  }
});
