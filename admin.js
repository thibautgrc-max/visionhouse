const $ = id => document.getElementById(id);
const money = cents => (Number(cents)/100).toLocaleString("fr-FR", { style:"currency", currency:"EUR" });
let cursor = null, expectedStock = null, busy = false;
function el(tag, text) {
  const node = document.createElement(tag);
  if (text != null) node.textContent = text;
  return node;
}
function inform(message) { $("message").textContent = message; }
async function api(action, body, params = {}) {
  const query = new URLSearchParams({action, ...params});
  const response = await fetch("/api/gateway?" + query, {
    method: body === undefined ? "GET" : "POST",
    credentials: "same-origin", cache: "no-store",
    ...(body === undefined ? {} : {headers: {"Content-Type":"application/json"}, body: JSON.stringify(body)}),
    signal: AbortSignal.timeout(60000)
  });
  const result = await response.json();
  if (!response.ok) {
    if (response.status === 401) showLogin();
    throw new Error(result.error || "Opération indisponible.");
  }
  return result;
}
function showLogin() {
  $("dashboard").hidden = true; $("logout").hidden = true; $("loginForm").hidden = false;
  $("products").replaceChildren(); $("orders").replaceChildren();
}
function editProduct(product) {
  const f = $("productForm");
  expectedStock = product ? product.stock : null;
  f.reset();
  f.elements.ref.readOnly = !!product;
  $("productTitle").textContent = product ? "Modifier " + product.ref : "Nouveau produit";
  if (product) for (const name of ["ref","name","variant","size","color","price","stock","image"]) f.elements[name].value = product[name] ?? "";
  f.elements.active.checked = product ? product.active : true;
}
function button(label, fn) {
  const b = el("button", label); b.type = "button";
  b.addEventListener("click", () => perform(fn)); return b;
}
function renderOrders(orders, append, automaticLabels) {
  if (!append) $("orders").replaceChildren();
  for (const order of orders) {
    const card = el("article"); card.className = "admin-order";
    card.append(el("h3", order.id + " · " + money(order.total)), el("p", order.status + " · " + order.shipmentStatus));
    if (order.paymentConflict) card.append(el("p", "⚠ Paiement à vérifier : " + order.paymentConflict));
    for (const line of order.lines ?? []) card.append(el("p", line.qty + " × " + line.ref + " — " + line.name));
    const customer = order.customer ?? {};
    card.append(el("p", [customer.first, customer.last, customer.email, customer.phone].filter(Boolean).join(" · ")));
    const point = order.shipping?.point;
    card.append(el("p", point ? [point.name, point.address, point.postal, point.city].filter(Boolean).join(" · ") : [customer.address, customer.extra, customer.postal, customer.city].filter(Boolean).join(" · ")));
    if (order.tracking) card.append(el("p", "Suivi : " + order.tracking));
    if (order.label) {
      try { const url = new URL(order.label); if(url.protocol === "https:" && !url.username && !url.password) {
        const a = el("a", "Ouvrir le bordereau"); a.href = url.href; a.target = "_blank"; a.rel = "noopener noreferrer"; card.append(a);
      }} catch {}
    }
    if (order.status === "pending") card.append(button("Vérifier le paiement", async () => { await api("reconcile", {key:order.key}); await load(); }));
    if (order.status === "paid" && !order.paymentConflict && !["shipped","delivered","creating"].includes(order.shipmentStatus)) {
      if (automaticLabels && order.shipmentStatus === "unshipped") card.append(button("Créer le bordereau", async () => { await api("label", {key:order.key}); await load(); }));
      const form = el("form"), tracking = el("input"), label = el("input"), shipped = el("input");
      tracking.required = true; tracking.placeholder = "Numéro de suivi réel"; tracking.setAttribute("aria-label","Numéro de suivi réel"); tracking.value = order.tracking || "";
      label.type = "url"; label.placeholder = "URL HTTPS du bordereau (facultatif)"; label.setAttribute("aria-label","URL du bordereau"); label.value = order.label || "";
      shipped.type = "checkbox"; const confirmation = el("label","Remis au transporteur (confirmation manuelle) "); confirmation.prepend(shipped);
      form.append(tracking,label,confirmation,el("button","Enregistrer le suivi"));
      form.addEventListener("submit", e => { e.preventDefault(); perform(async () => { await api("tracking",{key:order.key,tracking:tracking.value,label:label.value,shipped:shipped.checked}); await load(); }); });
      card.append(form);
    }
    $("orders").append(card);
  }
  if (!orders.length && !append) $("orders").append(el("p","Aucune commande."));
}
async function load(append = false) {
  const params = {status:$("status").value};
  if (append && cursor) params.cursor = cursor;
  const data = await api("admin", undefined, params);
  $("loginForm").hidden = true; $("dashboard").hidden = false; $("logout").hidden = false;
  $("actor").textContent = "Connecté : " + data.actor;
  const stats = data.stats;
  $("metrics").replaceChildren(...[
    ["Commandes payées",stats.paidOrders],["En attente",stats.pendingOrders],["Ventes brutes",money(stats.grossPaidCents)],["Conflits",stats.paymentConflicts]
  ].map(([label,value]) => { const tile = el("div"); tile.append(el("strong",String(value)),el("span",label)); return tile; }));
  const n = data.notifications;
  $("notifications").textContent = n?.enabled ? "Notifications : " + (n.counts?.pending ?? 0) + " en attente, " + (n.businessEventsPending ?? 0) + " événements à traiter, " + (n.counts?.failed ?? 0) + " échouées, " + (n.counts?.unknown ?? 0) + " incertaines." : "Notifications désactivées ou non configurées.";
  if (!append) {
    $("products").replaceChildren(...data.products.map(p => {
      const row = el("div"); row.className = "admin-product";
      row.append(el("span",p.ref+" · "+p.name+" · "+money(p.price)+" · "+p.stock+" disponible(s), "+p.reservedStock+" réservé(s)"),button("Modifier",async()=>editProduct(p)));
      if (p.active && p.stock > 0) row.append(button("Copier le lien du live",async()=> {
        const link = new URL("/",location.origin); link.searchParams.set("ref",p.ref);
        if (!navigator.clipboard?.writeText) throw new Error("Copie indisponible sur ce navigateur.");
        await navigator.clipboard.writeText(link.href); inform("Lien de la référence " + p.ref + " copié.");
      }));
      return row;
    }));
    const live = $("liveForm").elements; live.active.checked = data.live.active; live.title.value = data.live.title; live.featured.value = data.live.featured;
  }
  renderOrders(data.orders,append,data.automaticLabels); cursor=data.nextCursor; $("more").hidden=!cursor;
}
async function perform(fn) {
  if (busy) return;
  busy = true; inform("");
  try { await fn(); } catch(e) { inform(e.message || "Opération indisponible."); }
  finally { busy = false; }
}
$("loginForm").addEventListener("submit",e=>{e.preventDefault();perform(async()=>{ const f=e.currentTarget || $("loginForm"); const body=Object.fromEntries(new FormData(f)); try {await api("login",body); await load();} finally {f.elements.password.value="";} });});
$("logout").addEventListener("click",()=>perform(async()=>{await api("logout",{});showLogin();}));
$("refresh").addEventListener("click",()=>perform(()=>load()));
$("status").addEventListener("change",()=>perform(()=>load()));
$("more").addEventListener("click",()=>perform(()=>load(true)));
$("newProduct").addEventListener("click",()=>editProduct(null));
$("productForm").addEventListener("submit",e=>{e.preventDefault();const f=e.currentTarget;perform(async()=>{const body=Object.fromEntries(new FormData(f));body.price=Number(body.price);body.stock=Number(body.stock);body.active=f.elements.active.checked;body.expectedStock=expectedStock;await api("product",body);editProduct(null);await load();});});
$("liveForm").addEventListener("submit",e=>{e.preventDefault();const f=e.currentTarget;perform(async()=>{await api("live",{active:f.elements.active.checked,title:f.elements.title.value,featured:f.elements.featured.value});await load();});});
perform(()=>load());
