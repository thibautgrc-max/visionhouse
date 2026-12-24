// Helpers indépendants du DOM. Les montants saisis par les clients restent
// des déclarations : aucune facturation et aucune confirmation de stock.
export const MAX_LINES = 25;
export const MAX_ITEMS = 50;
export const MAX_LINE_QTY = 25;
export const MAX_TOTAL = 99999999;
const formatter = new Intl.NumberFormat("fr-FR", { style: "currency", currency: "EUR" });
export const euro = cents => formatter.format(cents / 100);
export const text = (value, limit) => String(value ?? "").trim().slice(0, limit);
export const reference = value => text(value, 24).toUpperCase();
export const validReference = value => /^[A-Z0-9][A-Z0-9_-]{0,23}$/.test(value);
export const validCents = value => Number.isSafeInteger(value) && value >= 1 && value <= 10000000;
export function parsePrice(value) {
  const match = String(value ?? "").trim().match(/^(\d{1,6})(?:[,.](\d{1,2}))?$/);
  if (!match) return null;
  const cents = Number(match[1]) * 100 + Number((match[2] || "").padEnd(2, "0"));
  return validCents(cents) ? cents : null;
}
export function normalizeLine(raw) {
  const ref = reference(raw?.ref);
  const variant = text(raw?.variant, 80);
  const price = raw?.price;
  const qty = raw?.qty;
  if (!validReference(ref) || !validCents(price) || !Number.isInteger(qty) || qty < 1 || qty > MAX_LINE_QTY) return null;
  return { ref, variant, price, qty };
}
export function totals(lines, fixedFee = null) {
  const count = lines.reduce((acc, p) => acc + p.qty, 0);
  const subtotal = lines.reduce((acc, p) => acc + p.price * p.qty, 0);
  const fee = Number.isSafeInteger(fixedFee) && fixedFee >= 0 ? fixedFee : null;
  return { count, subtotal, fee, total: fee === null ? null : subtotal + fee };
}
const sameLine = (a,b) => a.ref === b.ref && a.variant === b.variant && a.price === b.price;
export function addLine(lines, raw) {
  const line = normalizeLine(raw);
  if (!line) throw new Error("Vérifiez la référence, le prix et la quantité.");
  const list = lines.map(item => ({...item}));
  const index = list.findIndex(item => sameLine(item,line));
  if (index >= 0) {
    list[index].qty += line.qty;
    if (list[index].qty > MAX_LINE_QTY) throw new Error("25 exemplaires maximum par article.");
  } else {
    if (list.length >= MAX_LINES) throw new Error("25 références ou variantes maximum par commande.");
    list.push(line);
  }
  const total = totals(list);
  if (total.count > MAX_ITEMS || total.subtotal > MAX_TOTAL)
    throw new Error("Votre commande dépasse la quantité ou le montant maximum.");
  return list;
}
export function restoreCart(raw) {
  let list = [];
  if (!Array.isArray(raw)) return list;
  for (const entry of raw.slice(0, MAX_LINES)) {
    try { list = addLine(list, entry); } catch { /* malformed or oversized local entry */ }
  }
  return list;
}
export function validEndpoint(value) {
  return typeof value === "string" && /^https:\/\/formspree\.io\/f\/[a-zA-Z0-9_-]{5,80}$/.test(value);
}
export function buildSubmission({ id, lines, customer, shippingId, shipping, relayChoice, relayDetails }) {
  if (!/^VH-[A-Z0-9-]{10,60}$/.test(id)) throw new Error("Identifiant de demande invalide.");
  if (!lines.length || !shipping || !["mondial","chrono"].includes(shippingId)) throw new Error("Sélectionnez vos articles et votre livraison.");
  const validated = lines.reduce((result, line) => addLine(result,line),[]);
  const result = totals(validated,shipping.fixedPriceCents);
  const first=text(customer.first,70),last=text(customer.last,70),email=text(customer.email,254),phone=text(customer.phone,30),address=text(customer.address,160),extra=text(customer.extra,100),postal=text(customer.postal,5),city=text(customer.city,80);
  if (!first || !last || !/^\S+@\S+\.\S+$/.test(email) || !/^[+0-9 .()-]{7,30}$/.test(phone) || !/^\d{7,15}$/.test(phone.replace(/\D/g,"")) || !address || !/^(?:0[1-9]|[1-8]\d|9[0-5])\d{3}$/.test(postal) || !city)
    throw new Error("Vérifiez vos coordonnées et votre adresse en France métropolitaine.");
  if (shippingId === "mondial" && !["nearest","specified"].includes(relayChoice))
    throw new Error("Indiquez votre préférence de point relais.");
  const relay = shippingId === "mondial"
    ? relayChoice === "nearest" ? "Point relais disponible le plus proche de l’adresse, à confirmer."
      : text(relayDetails,240) : "";
  if (shippingId === "mondial" && relayChoice === "specified" && !relay)
    throw new Error("Indiquez le nom et l’adresse du point relais souhaité.");
  const articles = validated.map(p => `${p.qty} × Réf. ${p.ref}${p.variant ? " / " + p.variant : ""} — ${euro(p.price)} chacune — ${euro(p.price*p.qty)}`).join("\n");
  const form = new FormData();
  const values = {
    _subject: "Vision House — Demande " + id + " · Réf. " + validated[0].ref,
    reference_commande:id, statut:"DEMANDE À VÉRIFIER — NON PAYÉE",
    prenom:first, nom:last, email, telephone:phone,
    adresse:address, complement_adresse:extra, code_postal:postal, ville:city, pays:"France",
    articles, articles_json:JSON.stringify(validated),
    nombre_articles:String(result.count), sous_total_articles_ttc:euro(result.subtotal),
    transporteur:shipping.name, mode_livraison:shippingId === "mondial" ? "Point relais ou Locker" : "Domicile",
    point_relais_souhaite:relay || "Sans objet",
    frais_livraison_ttc:result.fee === null ? "À confirmer selon le colis" : euro(result.fee),
    total_ttc:result.total === null ? euro(result.subtotal) + " hors livraison — à confirmer" : euro(result.total) + " — à confirmer",
    paiement:"Aucun paiement encaissé. Vérifier prix, stock et frais avant de demander le règlement."
  };
  for (const [key,value] of Object.entries(values)) form.append(key,value);
  return form;
}
