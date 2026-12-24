/* ============================================================
   VISION HOUSE — API GATEWAY
   Fichier : api/gateway.js

   Architecture : Node.js / Vercel / PostgreSQL / Stripe

   Ce fichier orchestre les futurs modules serveur :
   - lib/store.js
   - lib/domain.js
   - lib/payment.js
   - lib/shipping.js

   Ces modules, les migrations de base de données et les variables
   d'environnement devront être configurés avant la mise en service.

   Syntaxe JavaScript vérifiée.
   Aucune transaction Stripe réelle n'a encore été effectuée.

   Documentation :
   https://vercel.com/docs/functions/runtimes/node-js
   https://docs.stripe.com/webhooks/signature
   https://docs.stripe.com/checkout/fulfillment
============================================================ */

import {
  createHmac,
  randomBytes,
  randomUUID,
  timingSafeEqual,
  scrypt as scryptCallback
} from "node:crypto";

import { promisify } from "node:util";

import { store } from "../lib/store.js";

import {
  AppError,
  normalizeCart,
  normalizeCustomer,
  normalizeProduct,
  normalizeLive,
  publicProduct,
  publicOrder
} from "../lib/domain.js";

import {
  paymentMode,
  createCheckoutSession,
  retrieveCheckoutSession,
  recoverCheckoutSession,
  verifyStripeWebhook
} from "../lib/payment.js";

import {
  getShippingMethods,
  findRelayPoints,
  createShippingLabel
} from "../lib/shipping.js";


import { dispatchNotificationEvents, processPendingNotifications, getNotificationStatus } from "../lib/notifications.js";

/* ============================================================
   01 — CONFIGURATION GÉNÉRALE
============================================================ */

const scrypt = promisify(scryptCallback);

const ADMIN_COOKIE = "vh_admin";
const ADMIN_SESSION_SECONDS = 8 * 60 * 60;

const MAX_JSON_BYTES = 64 * 1024;
const MAX_WEBHOOK_BYTES = 1024 * 1024;

const RESERVATION_SECONDS = 60 * 60;
const STRIPE_RETRY_SECONDS = 23 * 60 * 60;

const FOUNDERS = new Set([
  "thibaut",
  "colin"
]);

const PAYMENT_EVENTS = new Set([
  "checkout.session.completed",
  "checkout.session.async_payment_succeeded",
  "checkout.session.async_payment_failed",
  "checkout.session.expired"
]);

const ROUTES = {
  catalog: "GET",
  points: "GET",
  checkout: "POST",
  order: "GET",
  webhook: "POST",
  login: "POST",
  logout: "POST",
  admin: "GET",
  product: "POST",
  live: "POST",
  tracking: "POST",
  label: "POST",
  reconcile: "POST",
  cron: "GET",
  notifications: "GET"
};


/* ============================================================
   02 — CONTRAT DES FUTURS MODULES SERVEUR

   store.js :

   isConfigured()
   getCatalog()
   getOrder(key)

   reserveOrder(input)
   Transaction SQL atomique :
   - Verrouillage des références.
   - Vérification des disponibilités.
   - Calcul des prix.
   - Réservation des stocks.
   - Création d'une commande unique.
   - Vérification de l'idempotence.

   claimPaymentCreation(key, options)
   releasePaymentCreation(key, token)
   claimPaymentSync(key, options)

   Ces méthodes doivent utiliser des verrous persistants.
   Une première tentative Stripe ne doit pas être autorisée après
   expiration de la réservation.
   Toute tentative doit conserver la même clé d'idempotence.

   applyStripeUpdate(input)
   Transaction idempotente vérifiant le montant, la devise,
   la session Stripe et l'identifiant de l'événement.

   Une commande payée ne doit jamais redevenir impayée.
   Un stock ne doit jamais être libéré deux fois.
   Tout conflit terminal doit être signalé à l'administration,
   notamment un paiement tardif après libération des stocks.

   expireUnstartedReservations()
   Libère uniquement les réservations expirées pour lesquelles
   aucune création de session Stripe n'a été tentée.

   listPendingOrders(limit)
   takeRateLimit(bucket, limit, windowSeconds)

   createAdminSession(input)
   getAdminSession(hash)
   revokeAdminSession(hash)

   listAdminData(options)
   saveProduct(input)
   setLive(input)
   setTracking(input)
   claimShipment(input)
   completeShipment(input)
   markShipmentUnknown(input)

   claimShipment ne doit accepter que des commandes payées,
   compatibles avec allowedShippingIds, sans bordereau existant
   ni opération logistique dans un état incertain.

   payment.js :

   paymentMode() : "live", "test" ou null.
   createCheckoutSession(order)
   retrieveCheckoutSession(id)
   recoverCheckoutSession(order)
   verifyStripeWebhook(rawBuffer, signature)

   La création Stripe doit réutiliser les mêmes paramètres et
   la clé d'idempotence "vh_checkout_" + order.key.

   shipping.js :

   getShippingMethods()
   findRelayPoints({ postal, city })
   createShippingLabel(order, options)

   Seuls les transporteurs réellement disponibles sont retournés.
   automaticLabel doit être true uniquement lorsque la génération
   réelle de bordereaux est configurée.

   Aucun stockage métier ne doit être conservé uniquement dans
   la mémoire temporaire d'une fonction Vercel.
============================================================ */


/* ============================================================
   03 — UTILITAIRES
============================================================ */

function fail(message, status = 400) {
  throw new AppError(message, status);
}

function clean(value, max = 120) {
  return typeof value === "string"
    ? value.trim().slice(0, max)
    : "";
}

function isInteger(value, min, max) {
  return (
    Number.isSafeInteger(value) &&
    value >= min &&
    value <= max
  );
}

function orderKey(value) {
  const key = clean(value, 36).toLowerCase();

  if (
    typeof value !== "string" ||
    value.length !== 36 ||
    !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(key)
  ) {
    fail("Commande introuvable.", 404);
  }

  return key;
}

function httpsUrl(value) {
  if (
    typeof value !== "string" ||
    value.length > 2000
  ) {
    return "";
  }

  try {
    const url = new URL(value);

    return (
      url.protocol === "https:" &&
      !url.username &&
      !url.password
    )
      ? url.href
      : "";
  } catch {
    return "";
  }
}

function stripeUrl(value) {
  const valid = httpsUrl(value);

  if (!valid) return "";

  const url = new URL(valid);

  return (
    url.hostname === "checkout.stripe.com" &&
    !url.port
  )
    ? url.href
    : "";
}

function appOrigin() {
  const valid = httpsUrl(process.env.APP_URL);

  if (!valid) return "";

  const url = new URL(valid);

  return (
    url.pathname === "/" &&
    !url.search &&
    !url.hash
  )
    ? url.origin
    : "";
}

function hasSecret() {
  return Buffer.byteLength(
    process.env.APP_SECRET || "",
    "utf8"
  ) >= 32;
}

function keyedHash(purpose, value) {
  if (!hasSecret()) {
    fail(
      "Configuration serveur incomplète.",
      503
    );
  }

  return createHmac(
    "sha256",
    process.env.APP_SECRET
  )
    .update(purpose + "\0" + value)
    .digest("hex");
}

function safeEqual(a, b) {
  if (
    typeof a !== "string" ||
    typeof b !== "string"
  ) {
    return false;
  }

  const left = Buffer.from(a);
  const right = Buffer.from(b);

  return (
    left.length === right.length &&
    timingSafeEqual(left, right)
  );
}

function legalConfig() {
  return {
    name: clean(process.env.LEGAL_NAME, 150),
    url: httpsUrl(process.env.LEGAL_URL),
    contact: clean(process.env.LEGAL_CONTACT, 180),
    version: clean(process.env.LEGAL_VERSION, 80)
  };
}

function requireDatabase() {
  if ((process.env.VERCEL_ENV && process.env.VERCEL_ENV !== "production" &&
       process.env.ALLOW_NONPRODUCTION_DATABASE !== "1") || !store.isConfigured()) {
    fail(
      "Base de données non configurée.",
      503
    );
  }
}


/* ============================================================
   04 — DISPONIBILITÉ DES TRANSPORTEURS
============================================================ */

async function availableShipping() {
  const methods = await getShippingMethods();

  if (!Array.isArray(methods)) {
    fail(
      "Livraison momentanément indisponible.",
      503
    );
  }

  const seen = new Set();

  return methods
    .filter(method => {
      if (
        !["mondial", "chrono"].includes(method?.id) ||
        !clean(method.name, 100) ||
        !isInteger(method.price, 0, 50000) ||
        typeof method.relay !== "boolean" ||
        seen.has(method.id)
      ) {
        return false;
      }

      seen.add(method.id);

      return true;
    })
    .map(method => ({
      id: method.id,
      name: clean(method.name, 100),
      detail: clean(method.detail, 150),
      price: method.price,
      relay: method.relay,
      automaticLabel: method.automaticLabel === true
    }));
}

function checkoutEnabled(
  shipping,
  legal = legalConfig()
) {
  return (
    process.env.CHECKOUT_ENABLED === "1" &&
    store.isConfigured() &&
    hasSecret() &&
    Boolean(appOrigin()) &&
    paymentMode() === "live" &&
    Boolean(
      legal.name &&
      legal.url &&
      legal.contact &&
      legal.version
    ) &&
    shipping.length > 0
  );
}


/* ============================================================
   05 — RÉPONSES HTTP SÉCURISÉES
============================================================ */

function json(data, status = 200, extra = {}) {
  return new Response(
    JSON.stringify(data),
    {
      status,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "private, no-store, max-age=0",
        "X-Content-Type-Options": "nosniff",
        "X-Frame-Options": "DENY",
        "Referrer-Policy": "no-referrer",
        "Content-Security-Policy":
          "default-src 'none'; frame-ancestors 'none'",
        ...extra
      }
    }
  );
}

function requireOrigin(request) {
  const origin = appOrigin();

  if (!origin) {
    fail(
      "Domaine de la boutique non configuré.",
      503
    );
  }

  if (request.headers.get("origin") !== origin) {
    fail("Origine non autorisée.", 403);
  }

  if (
    request.headers.get("sec-fetch-site") === "cross-site"
  ) {
    fail("Origine non autorisée.", 403);
  }
}

async function rawBody(request, limit) {
  const declared = request.headers.get(
    "content-length"
  );

  if (
    declared !== null &&
    !/^\d+$/.test(declared)
  ) {
    fail("Taille de requête invalide.", 400);
  }

  if (
    declared !== null &&
    Number(declared) > limit
  ) {
    fail("Requête trop volumineuse.", 413);
  }

  if (!request.body) {
    return Buffer.alloc(0);
  }

  const reader = request.body.getReader();
  const chunks = [];

  let size = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();

      if (done) break;

      size += value.byteLength;

      if (size > limit) {
        try {
          await reader.cancel();
        } catch {}

        fail("Requête trop volumineuse.", 413);
      }

      chunks.push(Buffer.from(value));
    }

    return Buffer.concat(chunks, size);

  } finally {
    reader.releaseLock();
  }
}

async function jsonBody(request) {
  const type =
    request.headers.get("content-type") || "";

  if (!/^application\/json(?:\s*;|$)/i.test(type)) {
    fail("Format JSON obligatoire.", 415);
  }

  const raw = await rawBody(
    request,
    MAX_JSON_BYTES
  );

  let body;

  try {
    body = JSON.parse(raw.toString("utf8"));
  } catch {
    fail("Requête JSON invalide.", 400);
  }

  if (
    !body ||
    typeof body !== "object" ||
    Array.isArray(body)
  ) {
    fail("Objet JSON attendu.", 400);
  }

  return body;
}


/* ============================================================
   06 — PROTECTION CONTRE LES ABUS
============================================================ */

function clientIdentity(request) {
  if (process.env.VERCEL === "1") {
    return clean(
      request.headers.get("x-vercel-forwarded-for") ||
      request.headers.get("x-forwarded-for") ||
      "unknown",
      100
    )
      .split(",")[0]
      .trim();
  }

  return "local";
}

async function rateLimit(
  scope,
  identity,
  limit,
  seconds
) {
  const bucket = keyedHash(
    "rate:" + scope,
    String(identity)
  );

  const allowed = await store.takeRateLimit(
    bucket,
    limit,
    seconds
  );

  if (!allowed) {
    fail(
      "Trop de tentatives. Réessayez dans quelques instants.",
      429
    );
  }
}


/* ============================================================
   07 — AUTHENTIFICATION DES FONDATEURS

   Variables d'environnement :

   ADMIN_THIBAUT_PASSWORD_HASH
   ADMIN_COLIN_PASSWORD_HASH

   Format :
   scrypt$sel_base64url$hash_base64url

   Paramètres :
   N = 16384
   r = 8
   p = 1
   Longueur du hash : 64 octets.
============================================================ */

function storedPassword(user) {
  if (user === "thibaut") {
    return process.env.ADMIN_THIBAUT_PASSWORD_HASH;
  }

  if (user === "colin") {
    return process.env.ADMIN_COLIN_PASSWORD_HASH;
  }

  return "";
}

function decodePasswordHash(encoded) {
  const parts = String(encoded || "").split("$");

  if (
    parts.length !== 3 ||
    parts[0] !== "scrypt" ||
    !/^[A-Za-z0-9_-]+$/.test(parts[1]) ||
    !/^[A-Za-z0-9_-]+$/.test(parts[2])
  ) {
    return null;
  }

  const salt = Buffer.from(parts[1], "base64url");
  const derived = Buffer.from(parts[2], "base64url");

  if (
    salt.length < 16 ||
    salt.length > 64 ||
    derived.length !== 64
  ) {
    return null;
  }

  return { salt, derived };
}

async function checkPassword(user, password) {
  const parsed = decodePasswordHash(
    storedPassword(user)
  );

  const salt =
    parsed?.salt || Buffer.alloc(16, 1);

  const target =
    parsed?.derived || Buffer.alloc(64);

  const derived = await scrypt(
    password,
    salt,
    64,
    {
      N: 16384,
      r: 8,
      p: 1,
      maxmem: 64 * 1024 * 1024
    }
  );

  return (
    timingSafeEqual(derived, target) &&
    FOUNDERS.has(user) &&
    Boolean(parsed)
  );
}

function cookieValue(request) {
  const values = (
    request.headers.get("cookie") || ""
  )
    .split(";")
    .map(value => value.trim())
    .filter(value =>
      value.startsWith(ADMIN_COOKIE + "=")
    );

  if (values.length !== 1) return "";

  const token = values[0].slice(
    ADMIN_COOKIE.length + 1
  );

  return /^[A-Za-z0-9_-]{43}$/.test(token)
    ? token
    : "";
}

function adminCookie(token, age) {
  return (
    ADMIN_COOKIE + "=" + token +
    "; Path=/api" +
    "; HttpOnly" +
    "; Secure" +
    "; SameSite=Strict" +
    "; Max-Age=" + age
  );
}

async function requireAdmin(request) {
  const token = cookieValue(request);

  if (!token) {
    fail(
      "Connexion administrateur requise.",
      401
    );
  }

  const session = await store.getAdminSession(
    keyedHash("admin-session", token)
  );

  if (
    !session ||
    !FOUNDERS.has(session.actor) ||
    !Number.isFinite(
      Date.parse(session.expiresAt)
    ) ||
    Date.parse(session.expiresAt) <= Date.now()
  ) {
    fail(
      "Session administrateur expirée.",
      401
    );
  }

  return session.actor;
}

async function login(request, body) {
  const ip = clientIdentity(request);

  const user = clean(
    body.username,
    30
  ).toLowerCase();

  const password =
    typeof body.password === "string"
      ? body.password
      : "";

  await rateLimit(
    "login-ip",
    ip,
    8,
    900
  );

  if (FOUNDERS.has(user)) {
    await rateLimit(
      "login-account",
      user,
      15,
      900
    );
  }

  if (
    password.length > 200 ||
    password.length < 1
  ) {
    fail("Identifiants incorrects.", 401);
  }

  if (!(await checkPassword(user, password))) {
    fail("Identifiants incorrects.", 401);
  }

  const previous = cookieValue(request);

  if (previous) {
    await store.revokeAdminSession(
      keyedHash("admin-session", previous)
    );
  }

  const token = randomBytes(32).toString(
    "base64url"
  );

  await store.createAdminSession({
    hash: keyedHash("admin-session", token),
    actor: user,
    expiresAt: new Date(
      Date.now() +
      ADMIN_SESSION_SECONDS * 1000
    ).toISOString()
  });

  return json(
    {
      ok: true,
      actor: user
    },
    200,
    {
      "Set-Cookie": adminCookie(
        token,
        ADMIN_SESSION_SECONDS
      )
    }
  );
}

async function logout(request) {
  const token = cookieValue(request);

  if (token) {
    await store.revokeAdminSession(
      keyedHash("admin-session", token)
    );
  }

  return json(
    { ok: true },
    200,
    {
      "Set-Cookie": adminCookie("", 0)
    }
  );
}


/* ============================================================
   08 — CATALOGUE PUBLIC ET LIVE SHOPPING
============================================================ */

async function catalog() {
  const snapshot = await store.getCatalog();
  const shipping = await availableShipping();
  const legal = legalConfig();

  const products = snapshot.products
    .map(publicProduct)
    .filter(Boolean);

  /*
    Le statut est enregistré par l'équipe Vision House
    ou par un futur connecteur officiel de diffusion.

    Aucune simulation de live ni d'audience.
  */

  const active = snapshot.live?.active === true;

  const live = {
    active,

    title: active
      ? clean(snapshot.live?.title, 80)
      : "",

    featured: active
      ? clean(snapshot.live?.featured, 24)
      : ""
  };

  return json({
    demo: paymentMode() === "test",

    products,
    live,
    shipping,

    legal: {
      name: legal.name,
      url: legal.url,
      contact: legal.contact
    },

    checkoutReady: checkoutEnabled(
      shipping,
      legal
    )
  });
}


/* ============================================================
   09 — RECHERCHE DES POINTS RELAIS
============================================================ */

async function relayPoints(postal, city) {
  if (
    typeof postal !== "string" ||
    !/^\d{5}$/.test(postal) ||
    /^(97|98)/.test(postal) ||
    typeof city !== "string" ||
    !city.trim() ||
    city.length > 80
  ) {
    fail(
      "Vérifiez votre code postal et votre ville."
    );
  }

  const methods = await availableShipping();

  if (!methods.some(method => method.relay)) {
    fail(
      "La livraison en point relais est indisponible.",
      503
    );
  }

  const points = await findRelayPoints({
    postal,
    city: city.trim()
  });

  if (!Array.isArray(points)) {
    fail(
      "Recherche de points relais indisponible.",
      503
    );
  }

  return points
    .slice(0, 50)
    .map(point => ({
      id: clean(point.id, 60),
      name: clean(point.name, 100),
      address: clean(point.address, 160),
      postal: clean(point.postal, 5),
      city: clean(point.city, 80)
    }))
    .filter(point =>
      point.id &&
      point.name &&
      point.address
    );
}


/* ============================================================
   10 — VALIDATION DES PAIEMENTS STRIPE
============================================================ */

function verifySession(order, session) {
  if (
    !session ||
    session.livemode !== true ||
    session.mode !== "payment" ||

    typeof session.id !== "string" ||
    !session.id.startsWith("cs_live_") ||

    session.client_reference_id !== order.id ||

    session.metadata?.order_key !== order.key ||
    session.metadata?.order_id !== order.id ||

    session.currency !== "eur" ||
    session.amount_total !== order.total ||

    (
      order.stripeId &&
      order.stripeId !== session.id
    )
  ) {
    fail(
      "Incohérence de la session de paiement.",
      502
    );
  }
}

async function applySession(
  order,
  session,
  event = null
) {
  verifySession(order, session);

  let transition = null;

  if (
    session.status === "complete" &&
    session.payment_status === "paid"
  ) {
    transition = "paid";

  } else if (
    session.status === "expired" &&
    session.payment_status !== "paid"
  ) {
    transition = "expired";

  } else if (
    event?.type === "checkout.session.async_payment_failed" &&
    session.payment_status === "unpaid"
  ) {
    transition = "failed";
  }

  return store.applyStripeUpdate({
    key: order.key,

    stripeId: session.id,
    stripeStatus: session.status,

    stripeUrl: session.status === "open"
      ? stripeUrl(session.url)
      : "",

    stripeExpiresAt: isInteger(
      session.expires_at,
      1,
      Number.MAX_SAFE_INTEGER
    )
      ? session.expires_at
      : null,

    amount: session.amount_total,
    currency: session.currency,
    eventId: event?.id || null,
    transition
  });
}

function resumableUrl(order) {
  return (
    order.status === "pending" &&
    order.stripeStatus === "open" &&
    Number.isFinite(order.stripeExpiresAt) &&
    order.stripeExpiresAt > Date.now() / 1000
  )
    ? stripeUrl(order.stripeUrl)
    : "";
}


/* ============================================================
   11 — CRÉATION IDEMPOTENTE DU PAIEMENT
============================================================ */

async function ensureCheckoutSession(order) {
  if (
    order.status !== "pending" ||
    order.stripeId ||
    paymentMode() !== "live" ||
    process.env.CHECKOUT_ENABLED !== "1"
  ) {
    return order;
  }

  const age =
    Date.now() - Date.parse(order.createdAt);

  /*
    Une réponse réseau perdue ne permet pas de conclure
    qu'aucune session Stripe n'a été créée.

    Au-delà de la fenêtre d'idempotence, une réconciliation
    est obligatoire avant toute nouvelle opération.
  */

  if (
    !Number.isFinite(age) ||
    age < 0 ||
    age >= STRIPE_RETRY_SECONDS * 1000
  ) {
    return order;
  }

  const claim = await store.claimPaymentCreation(
    order.key,
    {
      leaseSeconds: 45,
      maxAgeSeconds: STRIPE_RETRY_SECONDS
    }
  );

  if (!claim) {
    return (
      await store.getOrder(order.key)
    ) || order;
  }

  try {
    const fresh = await store.getOrder(
      order.key
    );

    if (
      !fresh ||
      fresh.status !== "pending" ||
      fresh.stripeId
    ) {
      return fresh || order;
    }

    /*
      payment.js doit utiliser impérativement :
      "vh_checkout_" + fresh.key

      Aucun changement de montant ou de paramètres
      sur une session déjà demandée.
    */

    const session = await createCheckoutSession(
      fresh
    );

    return await applySession(
      fresh,
      session
    );

  } finally {
    await store.releasePaymentCreation(
      order.key,
      claim
    );
  }
}

async function synchronizeOrder(
  order,
  {
    allowCreate = false,
    force = false
  } = {}
) {
  if (
    !order ||
    order.status !== "pending" ||
    paymentMode() !== "live"
  ) {
    return order;
  }

  if (order.stripeId) {
    const allowed = await store.claimPaymentSync(
      order.key,
      {
        minIntervalSeconds: force ? 3 : 15
      }
    );

    if (!allowed) {
      return (
        await store.getOrder(order.key)
      ) || order;
    }

    const session = await retrieveCheckoutSession(
      order.stripeId
    );

    return applySession(order, session);
  }

  if (allowCreate) {
    return ensureCheckoutSession(order);
  }

  /*
    Récupération d'une session potentiellement créée
    avant une interruption de la fonction serverless.

    Une recherche sans résultat ne constitue jamais
    une preuve certaine d'échec du paiement.
  */

  const claimed = await store.claimPaymentSync(
    order.key,
    {
      minIntervalSeconds: force ? 3 : 30
    }
  );

  if (!claimed) {
    return (
      await store.getOrder(order.key)
    ) || order;
  }

  const recovered = await recoverCheckoutSession(
    order
  );

  return recovered
    ? applySession(order, recovered)
    : order;
}


/* ============================================================
   12 — CRÉATION ET RÉSERVATION DES COMMANDES
============================================================ */

async function checkout(request, body) {
  await rateLimit(
    "checkout-ip",
    clientIdentity(request),
    60,
    60
  );

  const key = orderKey(body.request);

  if (body.accepted !== true) {
    fail(
      "Veuillez accepter les conditions générales de vente."
    );
  }

  const items = normalizeCart(body.items);

  const customer = normalizeCustomer(
    body.customer
  );

  const shippingId = clean(
    body.shipping,
    24
  );

  const pointId =
    clean(body.point, 60) || null;

  if (!["mondial", "chrono"].includes(shippingId)) {
    fail("Mode de livraison invalide.");
  }

  if (
    !isInteger(
      body.expectedTotal,
      50,
      99999999
    )
  ) {
    fail("Montant de commande invalide.");
  }

  /*
    Empreinte de la commande permettant de garantir
    qu'une clé d'idempotence ne peut pas être réutilisée
    pour un panier différent.
  */

  const fingerprint = keyedHash(
    "checkout-fingerprint",
    JSON.stringify({
      items,
      customer,
      shippingId,
      pointId,
      expectedTotal: body.expectedTotal
    })
  );

  const existing = await store.getOrder(key);

  if (existing) {
    if (
      !safeEqual(
        existing.fingerprint,
        fingerprint
      )
    ) {
      fail(
        "Cette commande correspond à un autre panier. Vérifiez son statut.",
        409
      );
    }

    if (existing.status !== "pending") {
      return json({
        url: "/?order=" + key
      });
    }

    const order = await synchronizeOrder(
      existing,
      {
        allowCreate: true
      }
    );

    return json({
      url:
        resumableUrl(order) ||
        "/?order=" + key
    });
  }

  await rateLimit(
    "checkout",
    clientIdentity(request),
    18,
    600
  );

  await rateLimit(
    "checkout-customer",
    customer.email.toLowerCase(),
    8,
    600
  );

  const shipping = await availableShipping();

  const legal = legalConfig();

  if (!checkoutEnabled(shipping, legal)) {
    fail(
      "Les paiements ne sont pas encore ouverts.",
      503
    );
  }

  const method = shipping.find(
    value => value.id === shippingId
  );

  if (!method) {
    fail(
      "Mode de livraison indisponible.",
      409
    );
  }

  let point = null;

  if (method.relay) {
    if (!pointId) {
      fail("Sélectionnez un point relais.");
    }

    const points = await relayPoints(
      customer.postal,
      customer.city
    );

    point = points.find(
      value => value.id === pointId
    );

    if (!point) {
      fail(
        "Ce point relais n'est plus disponible.",
        409
      );
    }

  } else if (pointId) {
    fail(
      "Point relais incompatible avec le mode de livraison."
    );
  }

  /*
    Transaction atomique obligatoire dans store.reserveOrder.

    Le serveur doit :

    1. Vérifier la clé d'idempotence.
    2. Verrouiller les références.
    3. Vérifier les stocks.
    4. Récupérer les prix réels depuis PostgreSQL.
    5. Calculer le montant TTC.
    6. Comparer le montant attendu par le navigateur.
    7. Réserver les stocks.
    8. Générer un numéro de commande unique.
    9. Enregistrer la commande avant tout appel Stripe.

    Aucun prix communiqué par le client n'est considéré
    comme une valeur de confiance.
  */

  let order = await store.reserveOrder({
    key,
    fingerprint,
    items,
    customer,

    shipping: {
      ...method,
      point
    },

    expectedTotal: body.expectedTotal,

    acceptedAt: new Date().toISOString(),

    legalVersion: legal.version,
    legalUrl: legal.url,

    checkoutOrigin: appOrigin(),

    checkoutExpiresAt:
      Math.floor(Date.now() / 1000) +
      RESERVATION_SECONDS
  });

  if (
    !safeEqual(
      order.fingerprint,
      fingerprint
    )
  ) {
    fail(
      "Conflit de commande. Vérifiez votre panier.",
      409
    );
  }

  if (order.status === "pending") {
    order = await synchronizeOrder(
      order,
      {
        allowCreate: true
      }
    );
  }

  return json({
    url:
      resumableUrl(order) ||
      "/?order=" + key
  });
}


/* ============================================================
   13 — CONSULTATION ET REPRISE DES COMMANDES

   La clé UUID non devinable constitue un secret d'accès.

   publicOrder() ne doit retourner aucune donnée personnelle,
   aucun identifiant de session Stripe ni aucune information
   administrative.
============================================================ */

async function orderStatus(request, key) {
  const orderId = orderKey(key);

  await rateLimit(
    "order-ip",
    clientIdentity(request),
    120,
    60
  );

  await rateLimit(
    "order-key",
    orderId,
    20,
    60
  );

  let order = await store.getOrder(
    orderId
  );

  if (!order) {
    fail("Commande introuvable.", 404);
  }

  if (order.status === "pending") {
    try {
      order = await synchronizeOrder(
        order,
        {
          allowCreate: true
        }
      );

    } catch {
      /*
        Une interruption réseau ne signifie jamais
        que le paiement a échoué.
      */

      order = (
        await store.getOrder(orderId)
      ) || order;
    }
  }

  return json({
    order: publicOrder(order),

    demo: false,

    resume:
      resumableUrl(order) || null
  });
}


/* ============================================================
   14 — WEBHOOK STRIPE AUTHENTIFIÉ

   URL à configurer dans Stripe :

   https://VOTRE-DOMAINE/api/gateway?action=webhook

   Événements :
   - checkout.session.completed
   - checkout.session.async_payment_succeeded
   - checkout.session.async_payment_failed
   - checkout.session.expired
============================================================ */

async function webhook(request) {
  const signature = request.headers.get(
    "stripe-signature"
  );

  if (!signature) {
    fail(
      "Signature Stripe manquante.",
      400
    );
  }

  if (!paymentMode()) {
    fail("Stripe non configuré.", 503);
  }

  /*
    Le corps brut est conservé sans transformation.
    La signature Stripe est vérifiée avant tout traitement.
  */

  const raw = await rawBody(
    request,
    MAX_WEBHOOK_BYTES
  );

  let event;

  try {
    event = await verifyStripeWebhook(
      raw,
      signature
    );

  } catch {
    fail(
      "Signature Stripe invalide.",
      400
    );
  }

  if (
    event.livemode !== true ||
    paymentMode() !== "live"
  ) {
    return json({
      received: true,
      ignored: true
    });
  }

  if (!PAYMENT_EVENTS.has(event.type)) {
    return json({
      received: true,
      ignored: true
    });
  }

  const session = event.data?.object;

  /*
    Ignorer les sessions provenant d'autres applications
    disposant éventuellement du même compte Stripe.
  */

  if (!session?.metadata?.order_key) {
    return json({
      received: true,
      ignored: true
    });
  }

  const key = orderKey(
    session.metadata.order_key
  );

  const order = await store.getOrder(
    key
  );

  if (!order) {
    /*
      Retourner une erreur temporaire permet à Stripe
      de retenter la livraison du webhook.

      Aucun stock n'est libéré.
    */

    fail(
      "Commande Stripe non retrouvée.",
      503
    );
  }

  await applySession(
    order,
    session,
    event
  );

  return json({
    received: true
  });
}


/* ============================================================
   15 — CENTRE DE CONTRÔLE VISION HOUSE
============================================================ */

async function adminData(url, actor) {
  const limitValue = Number(
    url.searchParams.get("limit") || 50
  );

  const limit = isInteger(
    limitValue,
    1,
    100
  )
    ? limitValue
    : 50;

  const cursor =
    clean(
      url.searchParams.get("cursor"),
      200
    ) || null;

  const status = clean(
    url.searchParams.get("status"),
    20
  );

  if (
    status &&
    ![
      "pending",
      "paid",
      "expired",
      "failed"
    ].includes(status)
  ) {
    fail("Filtre de commandes invalide.");
  }

  const shipping = await availableShipping();

  const data = await store.listAdminData({
    limit,
    cursor,
    status: status || null
  });

  return json({
    ...data,

    actor,

    demo: paymentMode() === "test",

    automaticLabels: shipping.some(
      method => method.automaticLabel
    )
  });
}


/* ============================================================
   16 — GESTION DES PRODUITS ET DES STOCKS
============================================================ */

async function saveProduct(body, actor) {
  const product = normalizeProduct(body);

  if (
    body.expectedStock !== null &&
    !isInteger(
      body.expectedStock,
      0,
      100000
    )
  ) {
    fail("Stock de référence requis.");
  }

  /*
    expectedStock permet de détecter une modification
    concurrente des stocks et d'éviter l'écrasement
    d'une réservation pendant un live.
  */

  await store.saveProduct({
    product,
    expectedStock: body.expectedStock,
    actor
  });

  return json({
    ok: true
  });
}


/* ============================================================
   17 — PILOTAGE DU LIVE
============================================================ */

async function setLive(body, actor) {
  const live = normalizeLive(body);

  /*
    Le module store.js doit vérifier que la référence
    mise en avant existe et qu'elle est active.
  */

  await store.setLive({
    live,
    actor
  });

  return json({
    ok: true
  });
}


/* ============================================================
   18 — GESTION LOGISTIQUE ET SUIVI
============================================================ */

async function setTracking(body, actor) {
  const key = orderKey(body.key);

  const tracking = clean(
    body.tracking,
    120
  );

  const rawLabel = clean(
    body.label,
    2000
  );

  const label = rawLabel
    ? httpsUrl(rawLabel)
    : null;

  if (
    !tracking ||
    (rawLabel && !label)
  ) {
    fail(
      "Numéro de suivi ou URL du bordereau invalide."
    );
  }

  /*
    Seules les commandes réellement payées
    peuvent être préparées et expédiées.
  */

  await store.setTracking({
    key,
    tracking,
    label,

    shipped: body.shipped === true,

    actor
  });

  return json({
    ok: true
  });
}


/* ============================================================
   19 — GÉNÉRATION DES BORDEREAUX TRANSPORTEURS
============================================================ */

async function createLabel(body, actor) {
  const key = orderKey(body.key);

  const methods = await availableShipping();

  if (
    !methods.some(
      method => method.automaticLabel
    )
  ) {
    fail(
      "Création automatique de bordereaux indisponible.",
      503
    );
  }

  const claim = await store.claimShipment({
    allowedShippingIds: methods
      .filter(method => method.automaticLabel)
      .map(method => method.id),

    key,
    actor,

    leaseSeconds: 90
  });

  if (
    !claim?.order ||
    !claim?.token
  ) {
    fail(
      "Bordereau déjà créé, en cours ou commande non payée.",
      409
    );
  }

  try {
    /*
      Aucun faux bordereau.

      Le module shipping.js doit utiliser le véritable
      contrat transporteur de Vision House et garantir
      l'idempotence de la création.
    */

    const result = await createShippingLabel(
      claim.order,
      {
        idempotencyKey:
          "vh-label-" + claim.order.id
      }
    );

    const tracking = clean(
      result?.tracking,
      120
    );

    const label = httpsUrl(
      result?.labelUrl
    );

    if (!tracking || !label) {
      fail(
        "Le transporteur n'a pas retourné de bordereau valide.",
        502
      );
    }

    await store.completeShipment({
      key,
      token: claim.token,

      tracking,
      label,
      actor
    });

    return json({
      ok: true,
      tracking,
      label
    });

  } catch (error) {
    /*
      Une perte de connexion peut masquer la création
      effective d'un bordereau chez le transporteur.

      Le statut logistique devient incertain.
      Ne jamais commander automatiquement un second
      bordereau avant vérification.
    */

    await store.markShipmentUnknown({
      key,
      token: claim.token,
      actor
    });

    throw error;
  }
}


/* ============================================================
   20 — RÉCONCILIATION DES PAIEMENTS
============================================================ */

async function reconcile(body) {
  const key = orderKey(body.key);

  const order = await store.getOrder(
    key
  );

  if (!order) {
    fail("Commande introuvable.", 404);
  }

  const updated = await synchronizeOrder(
    order,
    {
      allowCreate: false,
      force: true
    }
  );

  return json({
    ok: true,
    status: updated.status
  });
}


/* ============================================================
   21 — MAINTENANCE AUTOMATIQUE VERCEL CRON

   Variable d'environnement :
   CRON_SECRET

   Endpoint :
   /api/gateway?action=cron

   Le futur fichier vercel.json configurera sa fréquence.

   Cette maintenance permet de vérifier les commandes dont
   un webhook Stripe aurait été manqué.
============================================================ */

function requireCron(request) {
  const secret = process.env.CRON_SECRET || "";

  if (secret.length < 24) {
    fail("Cron non configuré.", 503);
  }

  if (
    !safeEqual(
      request.headers.get("authorization") || "",
      "Bearer " + secret
    )
  ) {
    fail("Accès non autorisé.", 401);
  }
}

async function runCron(request) {
  requireCron(request);

  /*
    Libération uniquement des réservations expirées
    dont aucune création Stripe n'a été tentée.

    Ce contrôle doit être atomique dans PostgreSQL.
  */

  const released =
    await store.expireUnstartedReservations();

  const orders = await store.listPendingOrders(
    12
  );

  let checked = 0;
  let errors = 0;

  /*
    Traitement par petits groupes pour réduire
    les appels simultanés aux services externes.
  */

  for (
    let i = 0;
    i < orders.length;
    i += 3
  ) {
    const results = await Promise.allSettled(
      orders
        .slice(i, i + 3)
        .map(order =>
          synchronizeOrder(
            order,
            {
              allowCreate: false
            }
          )
        )
    );

    for (const result of results) {
      if (result.status === "fulfilled") {
        checked++;
      } else {
        errors++;
      }
    }
  }

  return json({
    ok: true,
    released,
    checked,
    errors
  });
}


/* ============================================================
   22 — ROUTEUR PRINCIPAL VERCEL

   API publique :

   GET  /api/gateway?action=catalog
   GET  /api/gateway?action=points
   POST /api/gateway?action=checkout
   GET  /api/gateway?action=order

   Webhook :

   POST /api/gateway?action=webhook

   Administration :

   POST /api/gateway?action=login
   POST /api/gateway?action=logout
   GET  /api/gateway?action=admin
   POST /api/gateway?action=product
   POST /api/gateway?action=live
   POST /api/gateway?action=tracking
   POST /api/gateway?action=label
   POST /api/gateway?action=reconcile

   Maintenance :

   GET  /api/gateway?action=cron
============================================================ */

export default {
  async fetch(request) {
    const requestId = randomUUID();

    let action = "unknown";

    try {
      const url = new URL(
        request.url
      );

      action =
        url.searchParams.get("action") ||
        "catalog";

      /*
        Liste blanche des actions autorisées.
      */

      if (!Object.hasOwn(ROUTES, action)) {
        fail("Action introuvable.", 404);
      }

      /*
        Contrôle des méthodes HTTP.
      */

      if (request.method !== ROUTES[action]) {
        return json(
          {
            error: "Méthode non autorisée."
          },
          405,
          {
            Allow: ROUTES[action]
          }
        );
      }

      requireDatabase();

      /*
        Les webhooks Stripe utilisent le corps brut
        et leur propre authentification cryptographique.
      */

      if (action === "webhook") {
        return await webhook(request);
      }

      /*
        Les tâches automatisées utilisent un secret
        d'authentification distinct.
      */

      if (action === "notifications") {
        requireCron(request);
        const events = await dispatchNotificationEvents();
        const outbox = await processPendingNotifications({ limit: 3 });
        return json({ events, outbox });
      }
      if (action === "cron") {
        return await runCron(request);
      }

      let body = null;

      /*
        Protection des opérations d'écriture.
      */

      if (request.method === "POST") {
        requireOrigin(request);

        body = await jsonBody(request);
      }


      /* ======================================================
         ROUTES PUBLIQUES
      ====================================================== */

      switch (action) {

        case "catalog":
          return await catalog();


        case "points":
          await rateLimit(
            "points",
            clientIdentity(request),
            25,
            60
          );

          return json({
            points: await relayPoints(
              url.searchParams.get("postal"),
              url.searchParams.get("city")
            )
          });


        case "checkout":
          return await checkout(
            request,
            body
          );


        case "order":
          return await orderStatus(
            request,
            url.searchParams.get("key")
          );


        case "login":
          return await login(
            request,
            body
          );


        case "logout":
          return await logout(
            request
          );
      }


      /* ======================================================
         ROUTES ADMINISTRATEURS PROTÉGÉES
      ====================================================== */

      const actor = await requireAdmin(
        request
      );

      await rateLimit(
        "admin:" + action,
        actor,
        120,
        60
      );

      switch (action) {

        case "admin":
          return await adminData(
            url,
            actor
          );


        case "product":
          return await saveProduct(
            body,
            actor
          );


        case "live":
          return await setLive(
            body,
            actor
          );


        case "tracking":
          return await setTracking(
            body,
            actor
          );


        case "label":
          return await createLabel(
            body,
            actor
          );


        case "reconcile":
          return await reconcile(
            body
          );


        default:
          fail(
            "Action introuvable.",
            404
          );
      }


    /* ========================================================
       23 — GESTION CENTRALISÉE DES ERREURS
    ======================================================== */

    } catch (error) {
      const known =
        error instanceof AppError;

      const status = (
        known &&
        isInteger(
          error.status,
          400,
          599
        )
      )
        ? error.status
        : 500;

      /*
        Aucun secret, mot de passe, contenu de requête
        ou donnée personnelle dans les journaux.
      */

      if (status >= 500) {
        console.error(
          "Vision House API",
          {
            requestId,

            action: Object.hasOwn(
              ROUTES,
              action
            )
              ? action
              : "unknown",

            status
          }
        );
      }

      return json(
        {
          error:
            known && status < 500
              ? error.message
              : status === 503
                ? "Service momentanément indisponible."
                : "Une erreur est survenue. Vérifiez votre commande avant de réessayer.",

          requestId
        },

        status,

        status === 429
          ? {
              "Retry-After": "60"
            }
          : {}
      );
    }
  }
};


/* ============================================================

   VISION HOUSE — LIVE MEDIA SHOPPING

   API GATEWAY
   END OF FILE

============================================================ */
