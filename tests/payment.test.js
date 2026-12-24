import test from "node:test";
import assert from "node:assert/strict";
import Stripe from "stripe";
import { paymentMode, verifyStripeWebhook } from "../lib/payment.js";

test("Stripe rejects missing, tampered, expired or cross-mode webhook signatures", async () => {
  // Local cryptographic test only. No outbound Stripe call or real secret.
  const env = {STRIPE_MODE:"test", STRIPE_SECRET_KEY:"sk_test_fixture_00000000000000",STRIPE_WEBHOOK_SECRET:"whsec_fixture_00000000000000"};
  const previous = Object.fromEntries(Object.keys(env).map(key=>[key,process.env[key]]));
  Object.assign(process.env,env);
  try {
    assert.equal(paymentMode(),"test");
    const payload = JSON.stringify({id:"evt_fixture",object:"event",type:"checkout.session.completed",livemode:false,data:{object:{}}});
    const stripe = new Stripe(env.STRIPE_SECRET_KEY);
    const signature = stripe.webhooks.generateTestHeaderString({payload,secret:env.STRIPE_WEBHOOK_SECRET});
    assert.equal((await verifyStripeWebhook(Buffer.from(payload),signature)).id,"evt_fixture");
    await assert.rejects(verifyStripeWebhook(Buffer.from(payload),""));
    await assert.rejects(verifyStripeWebhook(Buffer.from(payload+" "),signature));
    const expired = stripe.webhooks.generateTestHeaderString({payload,secret:env.STRIPE_WEBHOOK_SECRET,timestamp:Math.floor(Date.now()/1000)-3600});
    await assert.rejects(verifyStripeWebhook(Buffer.from(payload),expired));
    const wrongMode = payload.replace('"livemode":false','"livemode":true');
    await assert.rejects(verifyStripeWebhook(Buffer.from(wrongMode),stripe.webhooks.generateTestHeaderString({payload:wrongMode,secret:env.STRIPE_WEBHOOK_SECRET})));
  } finally {for(const [key,value] of Object.entries(previous)){if(value===undefined)delete process.env[key];else process.env[key]=value;}}
});
