import test from "node:test";
import assert from "node:assert/strict";
import { parsePrice, addLine, totals, buildSubmission, restoreCart, validEndpoint } from "../live-order-model.js";
import { ORDER_CONFIG } from "../live-order-config.js";

test("Montants décimaux français calculés en centimes et limites du panier",()=>{
  assert.equal(parsePrice("29,90"),2990);assert.equal(parsePrice("29.9"),2990);assert.equal(parsePrice("29"),2900);
  for(const price of ["", "0", "-1", "29,999", "1e2", "1 000", "NaN", "100001.00"])assert.equal(parsePrice(price),null);
  const a=addLine([],{ref:"53",price:2990,variant:"M",qty:1});
  const b=addLine(a,{ref:"53",price:2990,variant:"M",qty:2});
  const c=addLine(b,{ref:"53",price:2990,variant:"L",qty:1});
  assert.equal(c.length,2);assert.equal(totals(c).subtotal,11960);assert.equal(totals(c).total,null);
  assert.equal(totals(c,415).total,12375);
  assert.throws(()=>addLine(c,{ref:"53",price:2990,variant:"M",qty:25}));
  assert.deepEqual(restoreCart([{ref:"bad ref",price:0,qty:1},...c]),c);
});
test("Une demande Formspree contient les articles, le client et la livraison sans prétendre au paiement",()=>{
  const customer={first:"Test",last:"Interne",email:"test@example.invalid",phone:"0600000000",address:"Test uniquement",postal:"34000",city:"Montpellier"};
  const input={id:"VH-TEST-LOCAL-123",lines:[{ref:"53",variant:"M",qty:2,price:2990}],customer,shippingId:"mondial",shipping:ORDER_CONFIG.shipping.mondial,relayChoice:"nearest"};
  const result=Object.fromEntries(buildSubmission(input));
  assert.equal(result.statut,"DEMANDE À VÉRIFIER — NON PAYÉE");
  assert.equal(JSON.parse(result.articles_json)[0].price,2990);
  assert.equal(result.transporteur,"Mondial Relay");
  assert.match(result.point_relais_souhaite,/plus proche/);
  assert.match(result.total_ttc,/hors livraison/);
  assert.equal(result.email,customer.email);
  assert.throws(()=>buildSubmission({...input,relayChoice:"specified",relayDetails:""}));
  assert.equal(Object.fromEntries(buildSubmission({...input,relayChoice:"specified",relayDetails:"Relais de test, Montpellier"})).point_relais_souhaite,"Relais de test, Montpellier");
  assert.throws(()=>buildSubmission({...input,customer:{...customer,postal:"97100"}}));
  assert(validEndpoint(ORDER_CONFIG.endpoint));assert(!validEndpoint("https://unknown.example/f/mrpkopwl"));
});
