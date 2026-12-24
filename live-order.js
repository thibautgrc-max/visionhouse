import { ORDER_CONFIG as config } from "./live-order-config.js";
import {
  MAX_ITEMS, MAX_LINE_QTY, addLine, buildSubmission, euro, normalizeLine,
  parsePrice, reference, restoreCart, text, totals, validEndpoint, validReference
} from "./live-order-model.js";

const $ = id => document.getElementById(id);
const CART_KEY = "vision_house_live_requests_v1";
const PENDING_KEY = "vision_house_request_pending_v1";
const RECEIPT_KEY = "vision_house_request_receipt_v1";
const ID_PATTERN = /^VH-[A-Z0-9-]{10,60}$/;
const endpointReady = validEndpoint(config.endpoint);
function readStorage(storage,key) { try { return window[storage].getItem(key); } catch { return null; } }
function writeStorage(storage,key,value) { try { if (value === null) window[storage].removeItem(key); else window[storage].setItem(key,value); } catch {} }
function loadCart() { try { return restoreCart(JSON.parse(readStorage("localStorage",CART_KEY) || "[]")); } catch { return []; } }
function readId(key) { const id = readStorage("sessionStorage",key); return ID_PATTERN.test(id || "") ? id : null; }

const state = {
  cart: loadCart(), qty: 1, screen: "shop", shipping: "",
  pendingId: readId(PENDING_KEY), receipt: readId(RECEIPT_KEY),
  submitting: false, cooldown: 0, toastTimer: null
};
function node(tag,className,value) {
  const el=document.createElement(tag);
  if(className)el.className=className;
  if(value!==undefined)el.textContent=value;
  return el;
}
function action(label,className,handler,disabled=false) {
  const el=node("button",className,label); el.type="button"; el.disabled=disabled;
  el.addEventListener("click",handler); return el;
}
function persistCart() { writeStorage("localStorage",CART_KEY,JSON.stringify(state.cart)); }
function toast(message) {
  clearTimeout(state.toastTimer); $("toast").textContent=message; $("toast").hidden=false;
  state.toastTimer=setTimeout(()=>{$("toast").hidden=true;},3000);
}
function error(message="") { $("submitError").textContent=message; $("submitError").hidden=!message; }
function draftPresent() { return Boolean($("ref").value.trim() || $("price").value.trim() || $("variant").value.trim()); }
function lineDraft() {
  const ref = reference($("ref").value), price = parsePrice($("price").value);
  return normalizeLine({ref,price,variant:text($("variant").value,80),qty:state.qty});
}
function possibleDraft() {
  const line=lineDraft();
  if (!line) return null;
  try { return addLine(state.cart,line); } catch { return null; }
}
function selectedShipping() { return config.shipping[state.shipping] || null; }
function shippingPriceLabel(method) {
  if (Number.isSafeInteger(method.fixedPriceCents) && method.fixedPriceCents>=0) return euro(method.fixedPriceCents);
  return Number.isSafeInteger(method.fromCents) ? "Dès " + euro(method.fromCents) : "À confirmer";
}
function feedback() {
  const ref=reference($("ref").value), rawPrice=$("price").value.trim();
  if (ref && !validReference(ref)) return {message:"Référence invalide. Vérifiez le numéro annoncé.",bad:true};
  if (rawPrice && parsePrice(rawPrice)===null) return {message:"Saisissez un prix valide, par exemple 29,90.",bad:true};
  if (draftPresent() && !ref) return {message:"Indiquez la référence annoncée."};
  if (ref && !rawPrice) return {message:"Indiquez le prix unitaire annoncé."};
  const line=lineDraft();
  if (line) {
    try { addLine(state.cart,line); return {message:""}; }
    catch (e) { return {message:e.message,bad:true}; }
  }
  return {message:""};
}
function renderDraft() {
  const line = lineDraft(), proposed = possibleDraft(), pending=draftPresent();
  const status=feedback();
  $("draftMessage").textContent=status.message;
  $("draftMessage").classList.toggle("bad",Boolean(status.bad));
  $("ref").setAttribute("aria-invalid",String(Boolean($("ref").value.trim()&&!validReference(reference($("ref").value)))));
  $("price").setAttribute("aria-invalid",String(Boolean($("price").value.trim()&&parsePrice($("price").value)===null)));
  $("draftPreview").hidden=!line;
  if(line){
    $("draftRef").textContent=line.ref; $("draftName").textContent="Réf. "+line.ref;
    $("draftVariant").textContent=line.variant; $("draftVariant").hidden=!line.variant;
    $("draftUnit").textContent=euro(line.price)+" / unité";
  }
  $("draftQty").textContent=String(state.qty);
  $("draftMinus").disabled=state.qty<=1;
  let nextPossible=false;
  if(line && state.qty<MAX_LINE_QTY){
    try {addLine(state.cart,{...line,qty:state.qty+1});nextPossible=true;} catch {}
  }
  $("draftPlus").disabled=!nextPossible;
  $("entryTotal").hidden=!proposed;
  if(proposed) $("entryTotalValue").textContent=euro(totals(proposed).subtotal);
  $("continueDraft").disabled=state.submitting || (pending ? !proposed : !state.cart.length);
  $("addMore").hidden=!line;
  $("addMore").disabled=!proposed || state.submitting;
  $("clearDraft").hidden=!pending;
  $("cartCheckout").disabled=pending || !state.cart.length || state.submitting;
  $("stickyShop").hidden=state.screen!=="shop" || !state.cart.length || pending;
}
function clearDraft(shouldFocus=false) {
  $("articleForm").reset(); state.qty=1; renderDraft();
  if(shouldFocus){$("ref").focus({preventScroll:true});$("articleForm").scrollIntoView({block:"start",behavior:"smooth"});}
}
function commitDraft() {
  const proposed=possibleDraft();
  if(!proposed || state.submitting){renderDraft();return false;}
  const ref=lineDraft().ref;state.cart=proposed;
  state.receipt=null;writeStorage("sessionStorage",RECEIPT_KEY,null);persistCart();
  clearDraft();renderCart();toast("Réf. "+ref+" ajoutée à votre panier.");return true;
}
function changeQty(index,delta) {
  if(state.submitting)return;
  const item=state.cart[index];if(!item)return;
  const copy=state.cart.filter((_,i)=>i!==index);
  const qty=item.qty+delta;
  if(qty<=0){state.cart=copy;}
  else {
    try{
      const changed=addLine(copy,{...item,qty});
      // Conserver l’ordre visuel si l’acheteur modifie une quantité.
      const last=changed.pop(); changed.splice(index,0,last); state.cart=changed;
    } catch(e){toast(e.message);return;}
  }
  persistCart();renderCart();renderDraft();
}
function quantityControl(index,item) {
  const wrap=node("div","quantity");
  wrap.append(action("−","",()=>changeQty(index,-1),state.submitting),node("b","",String(item.qty)),action("+","",()=>changeQty(index,1),state.submitting||item.qty>=MAX_LINE_QTY||totals(state.cart).count>=MAX_ITEMS));
  wrap.firstElementChild.setAttribute("aria-label","Diminuer la quantité de "+item.ref);
  wrap.lastElementChild.setAttribute("aria-label","Augmenter la quantité de "+item.ref);
  return wrap;
}
function cartLine(item,index,editable) {
  const row=node("div","cart-line"),desc=node("div","cart-info"),amount=node("div","money-col");
  desc.append(node("strong","","Réf. "+item.ref));
  if(item.variant)desc.append(node("small","",item.variant));
  desc.append(node("small","",item.qty+" × "+euro(item.price)));
  amount.append(node("strong","",euro(item.qty*item.price)));
  if(editable){
    desc.append(action("Retirer","remove",()=>changeQty(index,-item.qty),state.submitting));
    amount.append(quantityControl(index,item));
  }
  row.append(desc,amount);return row;
}
function renderCart() {
  const sum=totals(state.cart);
  $("basket").hidden=!sum.count;
  $("cartCount").textContent=String(sum.count);
  $("basketCount").textContent=sum.count+(sum.count===1?" article":" articles");
  $("cartSubtotal").textContent=euro(sum.subtotal);
  $("stickyShopCount").textContent=sum.count+(sum.count===1?" article":" articles");
  $("stickyShopTotal").textContent=euro(sum.subtotal);
  $("cartItems").replaceChildren(...state.cart.map((item,index)=>cartLine(item,index,true)));
  $("summaryItems").replaceChildren(...state.cart.map((item,index)=>cartLine(item,index,false)));
  renderSummary();renderDraft();
}
function renderSummary() {
  const method=selectedShipping();
  const sum=totals(state.cart,method?.fixedPriceCents);
  $("summarySubtotal").textContent=euro(sum.subtotal);
  $("reviewLabel").textContent=sum.count+(sum.count===1?" article":" articles")+" · Voir le panier";
  $("reviewTotal").textContent=euro(sum.total??sum.subtotal);
  $("summaryFee").textContent=method?shippingPriceLabel(method):"À choisir";
  $("summaryTotalLabel").textContent=sum.total===null?"Articles hors livraison":"Total estimé TTC";
  $("summaryTotal").textContent=euro(sum.total??sum.subtotal);
  $("stickyLabel").textContent=sum.total===null?"Articles hors livraison":"Total estimé TTC";
  $("stickyTotal").textContent=euro(sum.total??sum.subtotal);
  $("summaryNote").textContent=sum.total===null?"Le montant final inclura les frais de livraison confirmés par Vision House.":"Prix, disponibilité et livraison à confirmer avant paiement.";
  const blocked=state.submitting||!endpointReady||!state.cart.length||Date.now()<state.cooldown;
  $("sendOrder").disabled=blocked;$("stickySend").disabled=blocked;
  $("sendOrder").textContent=state.submitting?"Transmission en cours…":"Envoyer ma demande";
  $("stickySend").textContent=state.submitting?"Envoi…":"Envoyer ma demande";
  $("stickyDelivery").hidden=state.screen!=="delivery";
  $("back").disabled=state.submitting;$("editCart").disabled=state.submitting;$("cartJump").disabled=state.submitting;
}
function renderShipping() {
  for(const id of ["mondial","chrono"]) $(id+"Price").textContent=shippingPriceLabel(config.shipping[id]);
  const method=selectedShipping();
  $("shippingNote").textContent=method?.estimateNote||"Choisissez votre mode de livraison. Les tarifs dépendent du colis.";
  $("ratesLink").hidden=!method?.ratesUrl;
  if(method?.ratesUrl)$("ratesLink").href=method.ratesUrl;
  $("relayPanel").hidden=state.shipping!=="mondial";
  const specified=state.shipping==="mondial"&&$("deliveryForm").elements.relayChoice.value==="specified";
  $("relayDetailsPanel").hidden=!specified;
  $("relayDetails").required=specified;
  $("relayDetails").disabled=!specified;
  renderSummary();
}
function show(screen) {
  state.screen=screen;
  for(const id of ["shop","delivery","confirmation"])$(id).hidden=id!==screen;
  renderDraft();renderSummary();
  window.scrollTo({top:0,behavior:"instant"});
  if(screen==="delivery")$("deliveryTitle").focus({preventScroll:true});
  if(screen==="confirmation")$("confirmation").focus({preventScroll:true});
}
function openDelivery() {
  if(state.submitting)return;
  if(draftPresent()&&!commitDraft())return;
  if(!state.cart.length){$("ref").focus();return;}
  error(endpointReady?"":"La réception des demandes n'est pas configurée. Aucun envoi ne sera simulé.");
  renderShipping();show("delivery");
}
function resetNew() {
  if(state.submitting)return;
  state.receipt=null;state.pendingId=null;
  writeStorage("sessionStorage",RECEIPT_KEY,null);writeStorage("sessionStorage",PENDING_KEY,null);
  $("deliveryForm").reset();state.shipping="";
  state.cart=[];persistCart();clearDraft();error();renderCart();renderShipping();show("shop");
}
function makeId() {
  const random=globalThis.crypto?.randomUUID?.();
  if(!random) throw new Error("Ouvrez ce tunnel dans un navigateur sécurisé HTTPS.");
  return "VH-"+random.toUpperCase();
}
function customerData(form) {
  return Object.fromEntries(["first","last","email","phone","address","extra","postal","city"].map(key=>[key,form.elements[key].value]));
}
async function submitOrder(event) {
  event.preventDefault();
  const form=$("deliveryForm");
  if(state.submitting||!endpointReady||Date.now()<state.cooldown||!form.reportValidity())return;
  error();
  if (!state.pendingId) {
    try {state.pendingId=makeId();} catch(e){error(e.message);return;}
  }
  let payload;
  try {
    payload=buildSubmission({id:state.pendingId,lines:state.cart,customer:customerData(form),shippingId:state.shipping,shipping:selectedShipping(),relayChoice:form.elements.relayChoice.value,relayDetails:$("relayDetails").value});
    if(form.elements._gotcha.value)throw new Error("Vérifiez les champs de la demande.");
  } catch(e){error(e.message);$("submitError").scrollIntoView({block:"center"});return;}
  state.submitting=true;
  writeStorage("sessionStorage",PENDING_KEY,state.pendingId);
  const controls=[...form.querySelectorAll("input,textarea")].map(el=>[el,el.disabled]);
  for(const [el] of controls)el.disabled=true;
  renderSummary();
  const controller=new AbortController();const timeout=setTimeout(()=>controller.abort(),20000);
  try{
    // Formspree documents the Accept: application/json AJAX submission flow.
    // Origin-only referrer supports the provider's domain restriction without
    // sending the current path, query, or any personal data in the referrer.
    const response=await fetch(config.endpoint,{
      method:"POST",body:payload,headers:{Accept:"application/json"},
      credentials:"omit",referrerPolicy:"origin",redirect:"error",signal:controller.signal
    });
    if(response.status===429){
      state.cooldown=Date.now()+60000;
      setTimeout(renderSummary,60000);
      error("Beaucoup de demandes arrivent en même temps. Patientez une minute, puis réessayez. Votre panier est conservé.");
      return;
    }
    const result=await response.json().catch(()=>null);
    if(!response.ok){
      if(response.status>=500)throw new Error("Réponse incertaine");
      error("La demande n’a pas été acceptée. Vérifiez vos coordonnées ou réessayez. Réf. "+state.pendingId);
      return;
    }
    // A provider response must be JSON and must not express failure.
    if(!result || typeof result!=="object" || result.ok===false || result.error || result.errors?.length) throw new Error("Confirmation non vérifiable");
    state.receipt=state.pendingId;state.pendingId=null;
    writeStorage("sessionStorage",RECEIPT_KEY,state.receipt);
    writeStorage("sessionStorage",PENDING_KEY,null);
    $("receiptRef").textContent=state.receipt;
    state.cart=[];persistCart();clearDraft();form.reset();state.shipping="";
    renderCart();show("confirmation");
  } catch {
    // No unattended retries; Formspree cannot enforce our request ID as an
    // idempotency key. Retain the same visible identifier on deliberate retry.
    error("Nous n’avons pas pu vérifier la réception. Votre demande n’est pas confirmée. Réf. "+state.pendingId+". Avant de réessayer, vérifiez auprès de Vision House si elle a été reçue.");
  } finally {
    clearTimeout(timeout);state.submitting=false;
    for(const [el,disabled] of controls)el.disabled=disabled;
    renderShipping();renderDraft();renderSummary();
    if(!$("submitError").hidden)$("submitError").scrollIntoView({block:"center",behavior:"smooth"});
  }
}
$("articleForm").addEventListener("submit",event=>{event.preventDefault();openDelivery();});
for (const id of ["ref","price","variant"]) $(id).addEventListener("input",()=>{state.qty=1;renderDraft();});
$("draftMinus").addEventListener("click",()=>{if(state.qty>1)state.qty--;renderDraft();});
$("draftPlus").addEventListener("click",()=>{if(!$("draftPlus").disabled)state.qty++;renderDraft();});
$("addMore").addEventListener("click",()=>{if(commitDraft())clearDraft(true);});
$("clearDraft").addEventListener("click",()=>clearDraft(true));
for(const id of ["cartCheckout","stickyCheckout"])$(id).addEventListener("click",openDelivery);
$("cartAdd").addEventListener("click",()=>{$("ref").focus({preventScroll:true});$("articleForm").scrollIntoView({block:"start",behavior:"smooth"});});
$("cartJump").addEventListener("click",()=>{if(state.submitting)return;if(state.screen==="confirmation"){resetNew();return;}show("shop");const target=state.cart.length?$("basket"):$("articleForm");target.scrollIntoView({block:"start",behavior:"smooth"});});
for(const id of ["back","editCart"])$(id).addEventListener("click",()=>{if(!state.submitting)show("shop");});
$("shipping").addEventListener("change",event=>{if(event.target.name==="shipping"){state.shipping=event.target.value;renderShipping();}});
$("relayPanel").addEventListener("change",()=>renderShipping());
$("deliveryForm").addEventListener("submit",submitOrder);
$("newOrder").addEventListener("click",resetNew);
const desktopLayout=matchMedia("(min-width: 768px)");
function adjustReview() { $("summaryPanel").open=desktopLayout.matches; }
adjustReview();
desktopLayout.addEventListener("change",adjustReview);
$("relayFinder").href=config.relayFinder;
if(/^https:\/\//.test(config.privacyUrl)){ $("privacyLink").href=config.privacyUrl;$("privacyLink").hidden=false; }
if(endpointReady)$("deliveryForm").action=config.endpoint;
const deepRef=reference(new URLSearchParams(location.search).get("ref"));
if(validReference(deepRef)) $("ref").value=deepRef;
renderCart();renderShipping();
if(state.receipt&&!state.cart.length&&!validReference(deepRef)){ $("receiptRef").textContent=state.receipt;show("confirmation"); }
else show("shop");
