/* ==========================================================
   VISION HOUSE — LIVE COMMERCE

   Gestion du catalogue, du live, du panier, de la livraison
   et du paiement sécurisé Stripe Checkout.

   API : /api/gateway?action=...

   Le serveur reste seul responsable des prix, des stocks,
   de l'idempotence et de la confirmation des paiements.
   Aucune clé privée ni transaction fictive dans ce fichier.
========================================================== */

const API = "/api/gateway";
const CART_KEY = "vision_house_cart_v3";
const ATTEMPT_KEY = "vision_house_checkout_v3";

const REFRESH_MS = 15000;
const MAX_REFS = 25;
const MAX_PER_REF = 25;
const MAX_ITEMS = 50;

const $ = id => document.getElementById(id);

const money = new Intl.NumberFormat("fr-FR", {
  style: "currency",
  currency: "EUR"
});

const euro = cents => money.format(cents / 100);

const refCode = value =>
  String(value ?? "").trim().toUpperCase();

const validRef = value =>
  /^[A-Z0-9][A-Z0-9_-]{0,23}$/.test(value);

const validKey = value =>
  typeof value === "string" &&
  /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value);

const clean = (value, limit = 120) =>
  typeof value === "string"
    ? value.trim().slice(0, limit)
    : "";


/* ==========================================================
   ÉTAT DE L'APPLICATION
========================================================== */

const state = {
  products: new Map(),
  shipping: [],

  live: {
    active: null,
    title: "",
    featured: ""
  },

  legal: {},
  cart: readCart(),
  attempt: readAttempt(),
  retryPayload: null,

  screen: "shop",
  selected: "",
  qty: 1,

  shippingId: "",
  pointId: "",
  pointAddress: "",
  points: [],
  pointRequest: 0,

  connected: false,
  checkoutReady: false,
  demo: false,
  submitting: false,
  catalogLoading: false,
  catalogSignature: "",

  toastTimer: null,
  orderTimer: null,
  orderKey: null,
  orderRequest: 0,
  pointLookupSignature: ""
};


/* ==========================================================
   CONSERVATION DU PANIER

   Stockage local des références et quantités uniquement.
   Aucun prix ni renseignement personnel n'est enregistré.
========================================================== */

function readCart() {
  const result = new Map();

  try {
    const raw = JSON.parse(
      localStorage.getItem(CART_KEY) || "[]"
    );

    if (!Array.isArray(raw)) return result;

    for (const item of raw) {
      const ref = refCode(item?.ref);

      if (
        !validRef(ref) ||
        !Number.isInteger(item?.qty) ||
        item.qty < 1
      ) continue;

      if (!result.has(ref) && result.size >= MAX_REFS) {
        continue;
      }

      const remaining =
        MAX_ITEMS -
        [...result.values()].reduce((a, b) => a + b, 0);

      if (remaining <= 0) break;

      result.set(
        ref,
        Math.min(
          MAX_PER_REF,
          (result.get(ref) || 0) +
          Math.min(item.qty, remaining)
        )
      );
    }
  } catch {
    // Certains navigateurs peuvent bloquer le stockage local.
  }

  return result;
}


function cartItems() {
  return [...state.cart.entries()]
    .map(([ref, qty]) => ({ ref, qty }))
    .sort((a, b) => a.ref.localeCompare(b.ref));
}


function saveCart() {
  try {
    localStorage.setItem(
      CART_KEY,
      JSON.stringify(cartItems())
    );
  } catch {}
}


function readAttempt() {
  try {
    const stored = JSON.parse(
      sessionStorage.getItem(ATTEMPT_KEY) || "null"
    );

    if (
      validKey(stored?.key) &&
      Number.isFinite(stored.created)
    ) {
      return stored;
    }
  } catch {}

  return null;
}


function saveAttempt(attempt) {
  state.attempt = attempt;

  try {
    if (attempt) {
      // Uniquement un identifiant aléatoire et sa date.
      sessionStorage.setItem(
        ATTEMPT_KEY,
        JSON.stringify(attempt)
      );
    } else {
      sessionStorage.removeItem(ATTEMPT_KEY);
    }
  } catch {}
}


function clearAttempt() {
  saveAttempt(null);
  state.retryPayload = null;
}


function requestId() {
  if (globalThis.crypto?.randomUUID) {
    return crypto.randomUUID();
  }

  if (!globalThis.crypto?.getRandomValues) {
    throw new Error(
      "Votre navigateur ne permet pas de sécuriser la commande."
    );
  }

  const bytes = crypto.getRandomValues(
    new Uint8Array(16)
  );

  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;

  const hex = [...bytes]
    .map(value => value.toString(16).padStart(2, "0"))
    .join("");

  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20)
  ].join("-");
}


/* ==========================================================
   COMMUNICATION AVEC LE SERVEUR
========================================================== */

class ApiError extends Error {
  constructor(message, status = 0) {
    super(message);
    this.status = status;
  }
}


async function api(
  action,
  {
    body,
    params = {},
    timeout = 15000
  } = {}
) {
  const url = new URL(API, location.origin);

  url.searchParams.set("action", action);

  for (const [key, value] of Object.entries(params)) {
    url.searchParams.set(key, String(value));
  }

  const controller = new AbortController();

  const timer = setTimeout(
    () => controller.abort(),
    timeout
  );

  try {
    const response = await fetch(url, {
      method: body === undefined ? "GET" : "POST",

      credentials: "same-origin",
      cache: "no-store",

      headers: body === undefined
        ? {
            Accept: "application/json"
          }
        : {
            Accept: "application/json",
            "Content-Type": "application/json"
          },

      body: body === undefined
        ? undefined
        : JSON.stringify(body),

      signal: controller.signal
    });

    let data;

    try {
      data = await response.json();
    } catch {
      throw new ApiError(
        "Service momentanément indisponible."
      );
    }

    if (!response.ok) {
      const message =
        response.status < 500 &&
        clean(data?.error, 200);

      throw new ApiError(
        message || "Service momentanément indisponible.",
        response.status
      );
    }

    return data;

  } catch (error) {
    if (error instanceof ApiError) {
      throw error;
    }

    throw new ApiError(
      error.name === "AbortError"
        ? "Le serveur met trop de temps à répondre."
        : "Connexion interrompue. Vérifiez votre réseau."
    );

  } finally {
    clearTimeout(timer);
  }
}


/* ==========================================================
   CONSTRUCTION SÉCURISÉE DE L'INTERFACE

   Les contenus du serveur sont insérés avec textContent.
   Aucun contenu externe n'est interprété comme du HTML.
========================================================== */

function el(tag, className = "", text = "") {
  const node = document.createElement(tag);

  if (className) {
    node.className = className;
  }

  if (text !== "") {
    node.textContent = text;
  }

  return node;
}


function clear(node) {
  node.replaceChildren();
}


function button(
  text,
  className,
  action,
  disabled = false
) {
  const node = el("button", className, text);

  node.type = "button";
  node.disabled = disabled;

  node.addEventListener("click", action);

  return node;
}


function errorBox(id, message = "") {
  const box = $(id);

  box.textContent = message;
  box.hidden = !message;
}


function toast(message) {
  const box = $("toast");

  box.textContent = message;
  box.hidden = false;

  clearTimeout(state.toastTimer);

  state.toastTimer = setTimeout(() => {
    box.hidden = true;
  }, 2800);
}


function safeHttps(value) {
  try {
    const url = new URL(value);

    return (
      url.protocol === "https:" &&
      !url.username &&
      !url.password
    ) ? url.href : "";

  } catch {
    return "";
  }
}


function stripeUrl(value) {
  try {
    const url = new URL(value);

    return (
      url.protocol === "https:" &&
      url.hostname === "checkout.stripe.com" &&
      !url.port &&
      !url.username &&
      !url.password
    ) ? url.href : "";

  } catch {
    return "";
  }
}


/* ==========================================================
   VALIDATION DU CATALOGUE
========================================================== */

function normalizeCatalog(data) {
  if (
    !Array.isArray(data?.products) ||
    !Array.isArray(data?.shipping)
  ) {
    throw new ApiError(
      "Le catalogue n'est pas encore disponible."
    );
  }

  const products = new Map();

  for (const p of data.products) {
    const ref = refCode(p?.ref);

    if (
      !validRef(ref) ||
      !Number.isSafeInteger(p.price) ||
      p.price < 1 ||
      p.price > 10000000 ||
      !Number.isInteger(p.stock) ||
      p.stock < 0 ||
      p.active === false
    ) continue;

    products.set(ref, {
      ref,
      name: clean(p.name, 100) || "Référence " + ref,
      variant: clean(p.variant, 120),
      price: p.price,
      stock: p.stock,
      image: safeHttps(p.image)
    });
  }

  const shipping = data.shipping

    .filter(m =>
      ["mondial", "chrono"].includes(m?.id) &&
      Number.isSafeInteger(m.price) &&
      m.price >= 0 &&
      m.price <= 50000
    )

    .map(m => ({
      id: m.id,
      name: clean(m.name, 100),
      detail: clean(m.detail, 150),
      price: m.price,
      relay: m.relay === true
    }));

  const legal = {
    name: clean(data.legal?.name),
    url: safeHttps(data.legal?.url),
    contact: clean(data.legal?.contact, 180)
  };

  return {
    products,
    shipping,
    legal,

    demo: data.demo === true,

    checkoutReady:
      data.checkoutReady === true &&
      data.demo !== true &&
      Boolean(legal.name && legal.url && legal.contact) &&
      shipping.length > 0,

    live: {
      active:
        typeof data.live?.active === "boolean"
          ? data.live.active
          : null,

      title: clean(data.live?.title, 80),
      featured: refCode(data.live?.featured)
    }
  };
}


/* ==========================================================
   GESTION DU LIVE
========================================================== */

function renderLive() {
  const live = $("live");

  live.classList.toggle(
    "is-live",
    state.connected && state.live.active === true
  );

  clear(live);

  const dot = el("i");

  dot.setAttribute("aria-hidden", "true");

  live.append(
    dot,
    el(
      "span",
      "",
      !state.connected
        ? "Hors connexion"
        : state.live.active === true
          ? "En direct"
          : state.live.active === false
            ? "Hors live"
            : "Statut indisponible"
    )
  );

  $("sessionTitle").textContent = state.live.title;

  $("sessionTitle").hidden =
    !state.connected ||
    !state.live.active ||
    !state.live.title;


}


function renderLegal() {
  for (const id of ["legalLink", "footerLegal"]) {
    if (state.legal.url) {
      $(id).href = state.legal.url;
    } else {
      $(id).removeAttribute("href");
    }
  }

  $("footerLegal").hidden = !state.legal.url;

  $("legalContact").textContent =
    state.legal.contact || "";

  $("legalContact").hidden =
    !state.legal.contact;
}


/* ==========================================================
   ACTUALISATION AUTOMATIQUE DU CATALOGUE
========================================================== */

async function refreshCatalog() {
  if (
    state.catalogLoading ||
    state.submitting
  ) return;

  state.catalogLoading = true;

  try {
    const next = normalizeCatalog(
      await api("catalog")
    );

    const signature = JSON.stringify([
      [...next.products.values()],
      next.shipping,
      next.live,
      next.legal,
      next.checkoutReady,
      next.demo
    ]);

    const changed =
      !state.connected ||
      signature !== state.catalogSignature;

    Object.assign(state, next, {
      connected: true,
      catalogSignature: signature
    });

    $("demoBanner").hidden = !state.demo;
    $("retryCatalog").hidden = true;

    errorBox(
      "globalError",

      state.demo
        ? ""
        : !state.checkoutReady
          ? "Les commandes ne sont pas encore ouvertes."
          : ""
    );

    if (changed) {
      renderLive();
      renderLegal();
      lookup();
      renderCart();

      if (state.screen === "checkout") {
        renderShipping();
      }
    }

  } catch (error) {
    state.connected = false;
    state.checkoutReady = false;
    $("retryCatalog").hidden = false;

    renderLive();

    errorBox("globalError", error.message);

    lookup();
    renderCart();

  } finally {
    state.catalogLoading = false;
  }
}


/* ==========================================================
   FICHES PRODUITS
========================================================== */

function productTile(product) {
  const tile = el(
    "div",
    "product-tile",
    product.ref
  );

  if (product.image) {
    const image = el("img");

    image.src = product.image;
    image.alt = product.name;
    image.loading = "lazy";
    image.decoding = "async";
    image.referrerPolicy = "no-referrer";

    image.addEventListener(
      "error",
      () => image.remove(),
      { once: true }
    );

    tile.append(image);
  }

  return tile;
}


function productCard(product) {
  const card = el("div", "product-card");
  const description = el("div", "product-text");

  description.append(
    el(
      "div",
      "product-ref",
      "Réf. " + product.ref
    ),

    el(
      "div",
      "product-name",
      product.name
    )
  );

  if (product.variant) {
    description.append(
      el("div", "variant", product.variant)
    );
  }

  description.append(
    el(
      "div",
      "product-price",
      euro(product.price)
    )
  );

  card.append(
    productTile(product),
    description
  );

  return card;
}


/* ==========================================================
   GESTION DES QUANTITÉS
========================================================== */

function itemCount() {
  return [...state.cart.values()]
    .reduce((sum, qty) => sum + qty, 0);
}


function remaining(product) {
  const current =
    state.cart.get(product.ref) || 0;

  return Math.max(
    0,

    Math.min(
      product.stock - current,
      MAX_PER_REF - current,
      MAX_ITEMS - itemCount()
    )
  );
}


function quantityControl(
  qty,
  decrease,
  increase,
  minDisabled,
  maxDisabled
) {
  const node = el("div", "quantity");

  const minus = button(
    "−",
    "",
    decrease,
    minDisabled
  );

  const plus = button(
    "+",
    "",
    increase,
    maxDisabled
  );

  minus.setAttribute(
    "aria-label",
    "Diminuer la quantité"
  );

  plus.setAttribute(
    "aria-label",
    "Augmenter la quantité"
  );

  node.append(
    minus,
    el("b", "", String(qty)),
    plus
  );

  return node;
}


/* ==========================================================
   RECHERCHE INSTANTANÉE PAR RÉFÉRENCE
========================================================== */

// Le prix saisi est une confirmation du prix annoncé, jamais un tarif
// envoyé au serveur ni une valeur utilisée pour calculer la commande.
function announcedPriceCents(value) {
  const match = String(value).trim().match(/^(\d{1,6})(?:[,.](\d{1,2}))?$/);
  if (!match) return null;
  const cents = Number(match[1]) * 100 + Number((match[2] || "").padEnd(2, "0"));
  return cents >= 1 && cents <= 10000000 ? cents : null;
}

function hasDraft() {
  return Boolean($("ref").value.trim() || $("announcedPrice").value.trim());
}

function draftSelection() {
  const ref = refCode($("ref").value);
  const enteredPrice = $("announcedPrice").value.trim();
  const product = state.connected && validRef(ref) ? state.products.get(ref) : null;
  const available = product ? remaining(product) : 0;
  const price = announcedPriceCents(enteredPrice);
  const qty = Math.max(1, Math.min(state.qty, available));
  const tooManyRefs = Boolean(product && !state.cart.has(ref) && state.cart.size >= MAX_REFS);

  let message = "";
  let error = false;
  let priceError = false;
  let valid = false;

  if (!ref) {
    if (enteredPrice) message = "Indiquez aussi la référence annoncée.";
  } else if (!validRef(ref)) {
    message = "Référence invalide.";
    error = true;
  } else if (!state.connected) {
    message = "Vérification indisponible. Réessayez dans quelques instants.";
    error = true;
  } else if (!product) {
    message = "Référence introuvable. Vérifiez le numéro annoncé.";
    error = true;
  } else if (!available) {
    message = product.stock === 0 ? "Cet article est épuisé."
      : "Quantité maximale disponible déjà dans votre panier.";
    error = true;
  } else if (tooManyRefs) {
    message = "Votre commande contient déjà 25 références.";
    error = true;
  } else if (!enteredPrice) {
    message = "Référence trouvée. Indiquez le prix annoncé.";
  } else if (price === null) {
    message = "Saisissez un montant valide, par exemple 29,90.";
    error = priceError = true;
  } else if (price !== product.price) {
    message = "Le prix saisi ne correspond pas au prix enregistré (" + euro(product.price) + "). Vérifiez auprès du live.";
    error = priceError = true;
  } else {
    message = "Référence et prix vérifiés · " + product.stock + " en stock";
    valid = true;
  }

  return { ref, product, available, qty, total: product ? product.price * qty : 0, message, error, priceError, valid };
}

function canAddDraft(selection = draftSelection()) {
  return selection.valid && !state.attempt && !state.submitting
    && cartInfo().subtotal + selection.total <= 99999999;
}

function canContinueDraft(selection = draftSelection()) {
  const cart = cartInfo();
  return canAddDraft(selection) && state.checkoutReady && !state.demo
    && (!cart.count || cart.valid);
}

function lookup() {
  const ref = refCode($("ref").value);
  if (state.selected !== ref) {
    state.selected = ref;
    state.qty = 1;
  }
  const selection = draftSelection();
  state.qty = selection.qty;
  const result = $("product");
  const msg = $("lookupMsg");
  clear(result);
  result.hidden = !selection.product;
  const cart = cartInfo();
  msg.textContent = selection.message + (selection.valid && cart.count && !cart.valid
    ? " · Ajustez les articles indisponibles de votre panier." : "");
  msg.classList.toggle("feedback-error", selection.error);
  msg.classList.toggle("feedback-valid", selection.valid);
  $("announcedPrice").setAttribute("aria-invalid", String(selection.priceError));
  $("ref").setAttribute("aria-invalid", String(Boolean(ref && (!validRef(ref) || (state.connected && !selection.product)))));

  if (selection.product) {
    result.append(productCard(selection.product));
    const actions = el("div", "actions live-quantity");
    const amount = el("div", "draft-amount");
    const cart = cartInfo();
    amount.append(
      el("small", "", cart.count ? "Total articles, panier inclus" : "Sous-total article"),
      el("strong", "", cart.known ? euro(cart.subtotal + selection.total) : "—")
    );
    const quantity = quantityControl(
      state.qty,
      () => { state.qty--; lookup(); },
      () => { state.qty++; lookup(); },
      state.qty <= 1 || Boolean(state.attempt),
      state.qty >= selection.available || Boolean(state.attempt)
    );
    const controls = el("div", "draft-quantity");
    controls.append(el("small", "", "Quantité"), quantity);
    actions.append(controls, amount);
    result.append(actions);
  }

  updateControls();
}

function clearDraft() {
  $("ref").value = "";
  $("announcedPrice").value = "";
  state.selected = "";
  state.qty = 1;
  lookup();
}

function addDraft() {
  const selection = draftSelection();
  if (!canAddDraft(selection)) {
    lookup();
    return false;
  }
  const { ref, qty } = selection;
  state.cart.set(ref, (state.cart.get(ref) || 0) + qty);
  saveCart();
  clearDraft();
  renderCart();
  toast("Réf. " + ref + " ajoutée à votre commande.");
  return true;
}

function continueFromDraft() {
  if (state.attempt) return showOrder(state.attempt.key);
  if (!hasDraft()) return openCheckout();
  if (!canContinueDraft()) return lookup();
  if (addDraft()) openCheckout();
}

/* ==========================================================
   CALCUL DU PANIER

   Les prix affichés viennent exclusivement du catalogue.
   Le serveur recalculera les montants avant tout paiement.
========================================================== */

function cartInfo() {
  let subtotal = 0;
  let known = true;

  let valid =
    state.connected &&
    state.cart.size > 0;

  for (const [ref, qty] of state.cart) {
    const product = state.products.get(ref);

    if (!product) {
      known = false;
      valid = false;
      continue;
    }

    subtotal += product.price * qty;

    if (qty > product.stock) {
      valid = false;
    }
  }

  if (subtotal > 99999999) valid = false;
  return {
    subtotal,
    known,
    valid,
    count: itemCount()
  };
}


function updateQuantity(ref, delta) {
  if (state.attempt) {
    return toast(
      "Vérifiez votre commande en cours avant de modifier le panier."
    );
  }

  const current =
    state.cart.get(ref) || 0;

  const product =
    state.products.get(ref);

  if (
    delta > 0 &&
    (
      !state.connected ||
      !product ||
      remaining(product) < 1
    )
  ) return;

  const next = current + delta;

  if (next <= 0) {
    state.cart.delete(ref);
  } else {
    state.cart.set(ref, next);
  }

  saveCart();
  renderCart();
  renderLive();

  if (hasDraft()) lookup();
}


/* ==========================================================
   AFFICHAGE DU PANIER DYNAMIQUE
========================================================== */

function renderCart() {
  const info = cartInfo();

  const items = $("items");
  const checkoutItems = $("checkoutItems");

  clear(items);
  clear(checkoutItems);

  $("basket").hidden = !info.count;
  $("count").textContent =
    String(info.count);

  $("basketCount").textContent =
    info.count ? "(" + info.count + ")" : "";

  $("mobileCount").textContent =
    info.count +
    (info.count === 1 ? " article" : " articles");

  const amount = info.known
    ? euro(info.subtotal)
    : "—";

  $("subtotal").textContent = amount;
  $("checkSubtotal").textContent = amount;
  $("mobileTotal").textContent = amount;

  if (!info.count) {
    items.append(
      el("div", "empty", "Votre panier est vide.")
    );
  }

  for (const [ref, qty] of state.cart) {
    const p = state.products.get(ref);

    const product = p || {
      ref,
      name: "Référence indisponible",
      variant: "",
      image: ""
    };

    const row = el("div", "cart-row");
    const text = el("div", "product-text");

    text.append(

      el(
        "div",
        "product-ref",
        "Réf. " + ref
      ),

      el(
        "div",
        "product-name",
        product.name
      )
    );

    if (p?.variant) {
      text.append(
        el("div", "variant", p.variant)
      );
    }

    if (!p || qty > p.stock) {
      text.append(
        el(
          "p",
          "hint",
          p
            ? "Stock disponible : " + p.stock
            : "Article indisponible"
        )
      );
    }

    text.append(

      button(
        "Retirer",
        "remove",
        () => updateQuantity(ref, -qty),
        Boolean(state.attempt)
      )
    );

    const right = el("div", "cart-right");

    right.append(

      el(
        "strong",
        "",
        p ? euro(p.price * qty) : "—"
      ),

      quantityControl(

        qty,

        () => updateQuantity(ref, -1),
        () => updateQuantity(ref, 1),

        Boolean(state.attempt),

        !state.connected ||
        !p ||
        remaining(p) < 1 ||
        Boolean(state.attempt)
      )
    );

    row.append(
      productTile(product),
      text,
      right
    );

    items.append(row);

    const summaryRow = el("div", "cart-row");
    const summaryText = el("div", "product-text");

    summaryText.append(

      el(
        "div",
        "product-name",
        product.name
      ),

      el(
        "div",
        "variant",
        "Réf. " + ref + " · × " + qty
      )
    );

    summaryRow.append(
      summaryText,

      el(
        "b",
        "",
        p ? euro(p.price * qty) : "—"
      )
    );

    checkoutItems.append(summaryRow);
  }

  if (
    info.count &&
    !info.valid &&
    state.connected
  ) {
    items.append(
      el(
        "p",
        "error",
        "Ajustez les articles indisponibles avant de commander."
      )
    );
  }

  updateControls();
}


/* ==========================================================
   ACTUALISATION DES TOTAUX ET DES BOUTONS
========================================================== */

function currentShipping() {
  return state.shipping.find(
    m => m.id === state.shippingId
  );
}


function canCheckout() {
  return (
    state.connected &&
    state.checkoutReady &&
    !state.demo &&
    cartInfo().valid &&
    !state.submitting
  );
}


function amountForCart(info) { return info.known ? euro(info.subtotal) : "—"; }

function paymentBlocker() {
  if (state.submitting) return { text:"Préparation du paiement…", target:null };
  if (!canCheckout()) return { text:"Le panier ou les paiements ne sont pas disponibles.", target:"backBtn" };
  const form = $("checkoutForm");
  // Only test personal fields here; native form validation also runs at submit.
  const invalid = [...form.querySelectorAll(".fields input")].find(input => !input.validity.valid);
  if (invalid) return { text:"Complétez vos coordonnées.", field:invalid, target:null };
  const method = currentShipping();
  if (!method) return {text:"Choisissez votre mode de livraison.", target:"shipping"};
  if (method.relay && (!state.pointId || state.pointAddress !== addressSignature()))
    return {text:"Sélectionnez un point relais.", target:"relay"};
  if (!$("accepted").checked || !state.legal.url)
    return {text:"Acceptez les conditions générales avant de payer.", target:"accepted"};
  const total = cartInfo().subtotal + method.price;
  if (total < 50 || total > 99999999) return {text:"Le montant ne permet pas ce paiement.", target:"backBtn"};
  if (state.attempt && !state.retryPayload) return {text:"Vérifiez votre commande en cours.", target:"backBtn"};
  return null;
}

function mobilePayAction() {
  if (state.submitting) return;
  if (state.attempt && !state.retryPayload) return showOrder(state.attempt.key);
  const blocker = paymentBlocker();
  if (!blocker) return $("checkoutForm").requestSubmit($("payBtn"));
  const target = blocker.field || $(blocker.target);
  if (!target) return;
  const focusable = target.matches("input,button") ? target : target.querySelector("input,button");
  target.scrollIntoView({block:"center",behavior:"smooth"});
  if (focusable) focusable.focus({preventScroll:true});
  if (blocker.field) blocker.field.reportValidity();
}

function updateControls() {
  const info = cartInfo();
  const method = currentShipping();

  const total = info.known && method
    ? info.subtotal + method.price
    : null;

  $("backBtn").disabled = state.submitting;
  $("editCart").disabled = state.submitting;
  $("cartJump").disabled = state.submitting;
  const draft = draftSelection();
  const pendingDraft = hasDraft();
  $("draftContinue").disabled = pendingDraft
    ? !canContinueDraft(draft)
    : !state.attempt && !canCheckout();
  $("draftAddMore").hidden = !draft.valid;
  $("draftAddMore").disabled = !canAddDraft(draft);
  $("clearDraft").hidden = !pendingDraft;
  $("clearDraft").disabled = state.submitting || Boolean(state.attempt);

  $("checkoutBtn").disabled =
    !state.attempt && (pendingDraft || !canCheckout());

  $("mobileCheckout").disabled =
    !state.attempt && (pendingDraft || !canCheckout());

  $("mobileCart").hidden =
    !info.count || pendingDraft || state.screen !== "shop";

  $("shippingFee").textContent =
    method ? euro(method.price) : "—";

  $("grandTotal").textContent =
    total === null ? "—" : euro(total);

  const blocker = paymentBlocker();
  $("payBtn").disabled = Boolean(blocker);
  $("payBtn").textContent = state.submitting
    ? "Préparation du paiement…"
    : total === null ? "Commander et payer"
      : "Commander et payer " + euro(total) + " →";
  $("paymentHint").textContent = blocker?.text || "";
  $("mobilePay").hidden = state.screen !== "checkout";
  $("mobilePayLabel").textContent = total === null ? "Articles · hors livraison" : "Total TTC";
  $("mobilePayTotal").textContent = total === null ? amountForCart(info) : euro(total);
  $("mobilePayBtn").disabled = state.submitting;
  $("mobilePayBtn").textContent = state.submitting ? "Patientez…" : blocker ? "Continuer" : "Commander et payer";

}


/* ==========================================================
   NAVIGATION ENTRE LES DEUX ÉTAPES
========================================================== */

function show(screen) {
  state.screen = screen;

  for (const id of [
    "shop",
    "checkout",
    "confirmation"
  ]) {
    $(id).hidden = id !== screen;
  }

  if (screen !== "confirmation") {
    clearTimeout(state.orderTimer);
    state.orderRequest++;
  }

  updateControls();

  window.scrollTo(0, 0);
}


function openCheckout() {
  if (state.attempt) {
    return showOrder(state.attempt.key);
  }

  // Do not silently omit a reference/price that the customer is entering.
  if (hasDraft() || !canCheckout()) return;

  show("checkout");
  renderShipping();
  maybeFindPoints();
  $("checkoutTitle").setAttribute("tabindex","-1");
  $("checkoutTitle").focus({preventScroll:true});

  errorBox("checkError");
}


function goShop() {
  if (state.submitting) return;
  if (state.attempt) {
    return showOrder(state.attempt.key);
  }

  show("shop");

  refreshCatalog();
}


/* ==========================================================
   GESTION DES TRANSPORTEURS
========================================================== */

function addressSignature() {
  const form = $("checkoutForm").elements;

  return (
    clean(form.postal.value, 5) +
    "|" +
    clean(form.city.value, 80).toLowerCase()
  );
}


function resetPoints(message = "") {
  state.pointRequest++;

  state.pointId = "";
  state.pointAddress = "";
  state.pointLookupSignature = "";
  state.points = [];

  $("points").textContent = message;

  $("findPoints").disabled = false;
}


function renderShipping() {
  const container = $("shipping");

  clear(container);

  if (!currentShipping()) {
    state.shippingId =
      state.shipping.length === 1
        ? state.shipping[0].id
        : "";

    resetPoints();
  }

  if (!state.shipping.length) {
    container.append(
      el(
        "p",
        "error",
        "Aucun mode de livraison disponible."
      )
    );
  }

  for (const method of state.shipping) {
    const label = el("label", "shipping-choice");
    const input = el("input");

    input.type = "radio";
    input.name = "shipping";
    input.value = method.id;
    input.checked = state.shippingId === method.id;
    input.required = true;

    const text = el("span", "product-text");

    text.append(
      el("b", "", method.name)
    );

    if (method.detail) {
      text.append(
        el("small", "", method.detail)
      );
    }

    const logo = el("img","carrier-logo");
    logo.src = "./assets/" + (method.id === "mondial" ? "mondial" : "chrono") + ".svg";
    logo.alt = "";
    logo.width = 68; logo.height = 30;
    label.append(input, logo, text, el("strong", "", euro(method.price)));

    container.append(label);
  }

  $("relay").hidden =
    !currentShipping()?.relay;

  updateControls();
}


/* ==========================================================
   RECHERCHE DES POINTS RELAIS
========================================================== */

function maybeFindPoints() {
  if (state.screen !== "checkout" || !state.connected || !currentShipping()?.relay) return;
  const fields = $("checkoutForm").elements;
  if (!/^\d{5}$/.test(fields.postal.value.trim()) || /^(97|98)/.test(fields.postal.value) || !fields.city.value.trim()) return;
  if (state.pointLookupSignature === addressSignature()) return;
  findPoints();
}

async function findPoints() {
  if (
    !state.connected ||
    !currentShipping()?.relay
  ) return;

  const fields = $("checkoutForm").elements;

  const postal = clean(
    fields.postal.value,
    5
  );

  const city = clean(
    fields.city.value,
    80
  );

  if (
    !/^\d{5}$/.test(postal) ||
    /^(97|98)/.test(postal) ||
    !city
  ) {
    $("points").textContent =
      "Renseignez un code postal et une ville de France métropolitaine.";

    return;
  }

  resetPoints();

  const request = ++state.pointRequest;
  const signature = addressSignature();
  state.pointLookupSignature = signature;

  $("findPoints").disabled = true;

  $("points").textContent =
    "Recherche des points relais…";

  updateControls();

  try {
    const data = await api("points", {
      params: {
        postal,
        city
      }
    });

    if (
      request !== state.pointRequest ||
      signature !== addressSignature() ||
      !currentShipping()?.relay
    ) return;

    state.points = Array.isArray(data.points)

      ? data.points

        .map(p => ({
          id: clean(p.id, 60),
          name: clean(p.name, 100),
          address: clean(p.address, 160),
          postal: clean(p.postal, 5),
          city: clean(p.city, 80)
        }))

        .filter(p =>
          p.id &&
          p.name &&
          p.address
        )

      : [];

    clear($("points"));

    if (!state.points.length) {
      $("points").textContent =
        "Aucun point relais disponible.";

      return;
    }

    state.pointAddress = signature;

    for (const p of state.points) {
      const label = el("label", "point-choice");
      const input = el("input");

      input.type = "radio";
      input.name = "point";
      input.value = p.id;

      const text = el("span", "product-text");

      text.append(

        el(
          "b",
          "",
          p.name
        ),

        el(
          "small",
          "",
          p.address +
          " · " +
          p.postal +
          " " +
          p.city
        )
      );

      label.append(input, text);

      $("points").append(label);
    }

  } catch (error) {
    if (request === state.pointRequest) {
      $("points").textContent = error.message;
    }

  } finally {
    if (request === state.pointRequest) {
      $("findPoints").disabled = false;
      updateControls();
    }
  }
}


/* ==========================================================
   VALIDATION DES COORDONNÉES CLIENT
========================================================== */

function checkoutPayload() {
  const form = $("checkoutForm");
  const fields = new FormData(form);

  const customer = {
    first: clean(fields.get("first"), 70),
    last: clean(fields.get("last"), 70),
    email: clean(fields.get("email"), 254),
    phone: clean(fields.get("phone"), 30),
    address: clean(fields.get("address"), 160),
    extra: clean(fields.get("extra"), 100),
    postal: clean(fields.get("postal"), 5),
    city: clean(fields.get("city"), 80)
  };

  if (
    !customer.first ||
    !customer.last ||
    !customer.address ||
    !customer.city ||

    !/^\S+@\S+\.\S+$/.test(customer.email) ||

    !/^[+0-9 .()-]{7,30}$/.test(customer.phone) ||

    !/^\d{5}$/.test(customer.postal) ||

    /^(97|98)/.test(customer.postal)
  ) {
    throw new Error(
      "Vérifiez vos coordonnées et votre adresse de livraison."
    );
  }

  const method = currentShipping();

  if (
    !method ||

    (
      method.relay &&
      (
        !state.pointId ||
        state.pointAddress !== addressSignature()
      )
    )
  ) {
    throw new Error(
      "Sélectionnez un mode de livraison et votre point relais si nécessaire."
    );
  }

  if (
    !$("accepted").checked ||
    !state.legal.url
  ) {
    throw new Error(
      "Veuillez accepter les conditions générales de vente."
    );
  }

  const info = cartInfo();
  const expectedTotal = info.subtotal + method.price;

  if (expectedTotal < 50 || expectedTotal > 99999999) throw new Error("Le montant ne permet pas ce paiement.");

  if (
    !info.valid ||
    !state.checkoutReady ||
    state.demo
  ) {
    throw new Error(
      "La commande n'est pas disponible actuellement."
    );
  }

  return {
    items: cartItems(),
    customer,

    shipping: method.id,

    point: method.relay
      ? state.pointId
      : null,

    accepted: true,

    expectedTotal
  };
}


/* ==========================================================
   CRÉATION DE LA SESSION DE PAIEMENT

   Un identifiant unique est réutilisé après une erreur
   pour éviter la création de plusieurs commandes.
========================================================== */

async function submitCheckout(event) {
  event.preventDefault();

  if (
    state.submitting ||
    !$("checkoutForm").reportValidity()
  ) return;

  errorBox("checkError");

  try {
    const payload = checkoutPayload();

    if (state.attempt) {

      if (
        !state.retryPayload ||

        JSON.stringify(payload) !==
        JSON.stringify(state.retryPayload)
      ) {
        return showOrder(
          state.attempt.key
        );
      }

    } else {

      saveAttempt({
        key: requestId(),
        created: Date.now()
      });

      // Les coordonnées restent uniquement en mémoire.
      state.retryPayload = payload;
    }

    await sendCheckout(
      state.retryPayload,
      state.attempt.key
    );

  } catch (error) {
    errorBox("checkError", error.message);
  }
}


/* ==========================================================
   REDIRECTION VERS STRIPE CHECKOUT
========================================================== */

async function sendCheckout(payload, key) {
  if (state.submitting) return;

  let refreshAfterFailure = false;

  state.submitting = true;

  updateControls();

  errorBox("checkError");

  try {
    const response = await api("checkout", {
      body: {
        ...payload,
        request: key
      },

      timeout: 30000
    });

    const destination = stripeUrl(
      response.url
    );

    if (destination) {
      location.assign(destination);
      return;
    }

    // Le serveur peut renvoyer vers une commande existante.
    const url = new URL(
      response.url,
      location.origin
    );

    if (
      url.origin === location.origin &&
      url.pathname === "/" &&
      url.searchParams.get("order") === key
    ) {
      await showOrder(key);
      return;
    }

    throw new ApiError(
      "Lien de paiement indisponible ou non autorisé."
    );

  } catch (error) {

    // En cas d'incertitude, vérifier la même commande
    // avant toute nouvelle tentative de paiement.

    try {
      const data = await api("order", {
        params: { key }
      });

      if (data?.order) {
        await showOrder(key);
        return;
      }

    } catch (verificationError) {

      if (
        verificationError.status === 404 &&
        error.status >= 400 &&
        error.status < 500
      ) {
        clearAttempt();
      }

    }

    if (state.screen === "confirmation") {

      if (state.attempt) {
        await showOrder(key);

      } else {
        history.replaceState(null, "", "/");
        show("shop");
        errorBox("globalError", error.message);
      }

    } else {

      errorBox(

        "checkError",

        state.attempt
          ? "La commande doit être vérifiée. Réessayez sans modifier votre panier ni vos coordonnées."
          : error.message
      );

      if (state.attempt) {
        $("checkError").append(

          button(
            "Vérifier ma commande",
            "secondary wide",
            () => showOrder(key)
          )

        );
      }
    }

    refreshAfterFailure = !state.attempt;

  } finally {

    state.submitting = false;

    updateControls();

    if (refreshAfterFailure) {
      await refreshCatalog();
    }
  }
}


/* ==========================================================
   CONFIRMATION DU PAIEMENT

   Seul le statut renvoyé par le véritable serveur
   permet d'afficher une confirmation de commande.
========================================================== */

function renderOrder(data, key) {
  const order = data.order;
  const panel = $("confirmation");

  clear(panel);

  const demo = data.demo === true;

  const paid =
    !demo &&
    order.status === "paid";

  const failed = [
    "expired",
    "failed",
    "cancelled",
    "canceled",
    "refused"
  ].includes(order.status);

  panel.append(
    el(
      "div",
      "eyebrow",
      clean(order.id, 80)
    )
  );

  if (demo) {

    panel.append(

      el(
        "h2",
        "",
        "Commande de démonstration"
      ),

      el(
        "p",
        "hint",
        "Aucun paiement réel n'a été effectué."
      )
    );

  } else if (paid) {

    panel.append(

      el(
        "h2",
        "",
        "Merci pour votre commande !"
      ),

      el(
        "p",
        "hint",
        order.shipmentStatus === "delivered" ? "Votre paiement est confirmé. Votre colis est livré."
          : order.shipmentStatus === "shipped" ? "Votre paiement est confirmé. Votre colis a été remis au transporteur."
          : "Votre paiement est confirmé. Nous préparons votre colis."
      )
    );

  } else if (failed) {

    panel.append(

      el(
        "h2",
        "",
        "Paiement non finalisé"
      ),

      el(
        "p",
        "hint",
        "Votre commande n'a pas été confirmée comme payée."
      )
    );

  } else {

    panel.append(

      el(
        "h2",
        "",
        "Paiement en attente"
      ),

      el(
        "p",
        "hint",
        "Nous attendons la confirmation de Stripe. Ne payez pas une seconde fois."
      )
    );
  }

  for (const line of Array.isArray(order.lines)
    ? order.lines
    : []) {

    if (
      !Number.isSafeInteger(line.price) ||
      !Number.isInteger(line.qty) ||
      line.qty < 1
    ) continue;

    const row = el("div", "cart-row");
    const text = el("div", "product-text");

    text.append(

      el(
        "div",
        "product-name",
        clean(line.name, 100)
      ),

      el(
        "div",
        "variant",
        "Réf. " +
        clean(line.ref, 24) +
        " · × " +
        line.qty
      )
    );

    row.append(
      text,
      el(
        "b",
        "",
        euro(line.price * line.qty)
      )
    );

    panel.append(row);
  }


  /* Récapitulatif final */

  if (Number.isSafeInteger(order.total)) {
    const total = el("div", "summary");

    if (Number.isSafeInteger(order.deliveryPrice)) {

      const delivery = el("div", "summary-line");

      delivery.append(

        el("span", "", "Livraison"),

        el(
          "strong",
          "",
          euro(order.deliveryPrice)
        )
      );

      total.append(delivery);
    }

    const line = el(
      "div",
      "summary-line total"
    );

    line.append(
      el("span", "", "Total TTC"),
      el("strong", "", euro(order.total))
    );

    total.append(line);

    panel.append(total);
  }


  /* Suivi du colis */

  if (paid && clean(order.tracking)) {
    panel.append(

      el(
        "p",
        "hint",
        "Numéro de suivi : " + clean(order.tracking)
      )
    );
  }


  /* Gestion des commandes finalisées */

  if (paid || failed || demo) {

    if (state.attempt?.key === key) {

      // Retirer une seule fois les articles effectivement payés.

      if (paid) {

        for (const line of Array.isArray(order.lines)
          ? order.lines
          : []) {

          const ref = refCode(line.ref);

          if (
            !Number.isInteger(line.qty) ||
            line.qty < 1
          ) continue;

          const qty =
            (state.cart.get(ref) || 0) -
            line.qty;

          if (qty > 0) {
            state.cart.set(ref, qty);
          } else {
            state.cart.delete(ref);
          }
        }

        saveCart();
      }

      clearAttempt();
      renderCart();
    }

    panel.append(

      button(
        "Retour à la boutique",
        "secondary wide",

        () => {
          history.replaceState(null, "", "/");
          goShop();
        }
      )
    );

    return;
  }


  /* Commande en attente de confirmation */

  if (!state.attempt) {
    saveAttempt({
      key,
      created: Date.now()
    });
  }

  const resume = stripeUrl(data.resume);

  if (resume) {

    panel.append(

      button(
        "Reprendre mon paiement",
        "primary wide",
        () => location.assign(resume)
      )

    );

  } else if (
    state.attempt?.key === key &&
    state.retryPayload
  ) {

    panel.append(

      button(
        "Reprendre l'ouverture du paiement",
        "primary wide",

        () => sendCheckout(
          state.retryPayload,
          key
        )
      )

    );
  }

  panel.append(

    button(
      "Actualiser le statut",
      "secondary wide",
      () => showOrder(key)
    )
  );

  state.orderTimer = setTimeout(() => {

    if (
      state.screen === "confirmation" &&
      !document.hidden
    ) {
      showOrder(key);
    }

  }, 10000);
}


/* ==========================================================
   VÉRIFICATION DU STATUT DE COMMANDE
========================================================== */

async function showOrder(key) {
  if (!validKey(key)) return;

  clearTimeout(state.orderTimer);

  const alreadyVisible =
    state.screen === "confirmation" &&
    state.orderKey === key;

  if (!alreadyVisible) {
    show("confirmation");
  }

  const request = ++state.orderRequest;

  state.orderKey = key;

  const panel = $("confirmation");

  if (!alreadyVisible || !panel.childElementCount) {

    clear(panel);

    panel.append(
      el(
        "h2",
        "",
        "Vérification de votre commande…"
      )
    );
  }

  try {
    const data = await api("order", {
      params: { key }
    });

    if (
      request !== state.orderRequest ||
      state.screen !== "confirmation"
    ) return;

    if (
      !data?.order ||
      typeof data.order.status !== "string"
    ) {
      throw new ApiError(
        "Statut de commande indisponible."
      );
    }

    renderOrder(data, key);

  } catch (error) {

    if (
      request !== state.orderRequest ||
      state.screen !== "confirmation"
    ) return;

    clear(panel);

    panel.append(

      el(
        "h2",
        "",
        "Statut à vérifier"
      ),

      el(
        "p",
        "hint",
        error.message
      )
    );

    // Autoriser la reprise uniquement après une absence
    // de commande confirmée par le serveur et un délai.

    if (
      error.status === 404 &&
      ((!state.attempt) || (state.attempt?.key === key && Date.now() - state.attempt.created > 90000))
    ) {

      clearAttempt();

      panel.append(

        button(
          "Retour à la boutique",
          "secondary wide",

          () => {
            history.replaceState(null, "", "/");
            goShop();
          }
        )
      );

    } else {

      panel.append(

        button(
          "Actualiser le statut",
          "secondary wide",
          () => showOrder(key)
        )
      );

      if (
        state.attempt?.key === key &&
        state.retryPayload &&
        error.status === 404
      ) {

        panel.append(

          button(
            "Réessayer le même paiement",
            "primary wide",

            () => sendCheckout(
              state.retryPayload,
              key
            )
          )
        );
      }
    }
  }
}


/* ==========================================================
   CONNEXION DES ÉVÉNEMENTS À L'INTERFACE
========================================================== */

$("lookup").addEventListener("submit", event => {
  event.preventDefault();
  continueFromDraft();
});

for (const id of ["ref", "announcedPrice"])
  $(id).addEventListener("input", lookup);

$("draftAddMore").addEventListener("click", () => {
  if (addDraft()) {
    $("ref").focus({preventScroll:true});
    $("lookup").scrollIntoView({block:"start",behavior:"smooth"});
  }
});

$("clearDraft").addEventListener("click", () => {
  clearDraft();
  $("ref").focus({preventScroll:true});
});

$("cartJump").addEventListener(
  "click",

  () => {

    if (state.attempt) {
      return showOrder(state.attempt.key);
    }

    if (state.screen !== "shop") {
      show("shop");
    }

    const target = $("basket").hidden ? $("lookup") : $("basket");
    target.scrollIntoView({block:"start",behavior:"smooth"});
    if ($("basket").hidden) $("ref").focus({preventScroll:true});
  }
);


$("continueBtn").addEventListener(
  "click",

  () => {

    $("ref").focus({
      preventScroll: true
    });

    $("lookup").scrollIntoView({
      block: "center",
      behavior: "smooth"
    });
  }
);


$("checkoutBtn").addEventListener(
  "click",
  openCheckout
);


$("mobileCheckout").addEventListener(
  "click",
  openCheckout
);


$("backBtn").addEventListener("click", goShop);
$("editCart").addEventListener("click", () => { goShop(); if (!state.attempt) $("basket").scrollIntoView({block:"start"}); });
$("mobilePayBtn").addEventListener("click", mobilePayAction);
$("retryCatalog").addEventListener("click", refreshCatalog);
$("checkoutForm").addEventListener("focusout", event => {
  if (["city","postal"].includes(event.target.name) && !["city","postal"].includes(event.relatedTarget?.name)) maybeFindPoints();
});


$("checkoutForm").addEventListener(
  "submit",
  submitCheckout
);


/* Sélection du transporteur */

$("shipping").addEventListener(
  "change",

  event => {

    if (event.target.name !== "shipping") {
      return;
    }

    state.shippingId = event.target.value;

    resetPoints();

    $("relay").hidden = !currentShipping()?.relay;
    updateControls();
    maybeFindPoints();
  }
);


/* Recherche du point relais */

$("findPoints").addEventListener(
  "click",
  findPoints
);


$("points").addEventListener(
  "change",

  event => {

    if (event.target.name !== "point") {
      return;
    }

    state.pointId = event.target.value;

    updateControls();
  }
);


/* Actualisation de l'adresse */

$("checkoutForm").addEventListener(
  "input",

  event => {

    if (
      ["postal", "city"].includes(
        event.target.name
      ) &&
      currentShipping()?.relay
    ) {

      resetPoints(
        "Recherchez les points relais pour votre adresse."
      );
    }

    updateControls();
  }
);


/* Acceptation des conditions générales de vente */

$("accepted").addEventListener(
  "change",
  updateControls
);


/* ==========================================================
   GESTION DE LA CONNEXION ET DES MISES EN VEILLE
========================================================== */

document.addEventListener(
  "visibilitychange",

  () => {

    if (document.hidden) return;

    if (
      state.screen === "confirmation" &&
      state.orderKey
    ) {
      showOrder(state.orderKey);

    } else {
      refreshCatalog();
    }
  }
);


window.addEventListener(
  "online",
  refreshCatalog
);


window.addEventListener(
  "offline",

  () => {

    state.connected = false;
    state.checkoutReady = false;
    $("retryCatalog").hidden = false;

    renderLive();
    lookup();
    renderCart();

    errorBox(
      "globalError",
      "Vous êtes hors connexion."
    );

    updateControls();
  }
);


/* ==========================================================
   INITIALISATION DE VISION HOUSE
========================================================== */

async function init() {
  renderCart();

  const orderKey = new URLSearchParams(
    location.search
  ).get("order");

  if (validKey(orderKey)) {
    await showOrder(orderKey);
    return;
  }

  if (state.attempt) {
    await showOrder(state.attempt.key);
    return;
  }

  const ref = refCode(new URLSearchParams(location.search).get("ref"));
  if (validRef(ref)) $("ref").value = ref;
  await refreshCatalog();
  if (validRef(ref)) lookup();
}


init();


/* ==========================================================
   ACTUALISATION RÉGULIÈRE PENDANT LES LIVES
========================================================== */

setInterval(() => {

  if (
    !document.hidden &&
    state.screen !== "confirmation" &&
    !state.submitting
  ) {
    refreshCatalog();
  }

}, REFRESH_MS);
