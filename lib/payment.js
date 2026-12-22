/* ============================================================
   VISION HOUSE — STRIPE PAYMENT ENGINE
   Fichier : lib/payment.js

   Node.js / Vercel / Stripe Checkout

   Dépendance :
   SDK officiel "stripe", version récente à épingler
   dans le futur fichier package.json.

   VARIABLES D'ENVIRONNEMENT :

   STRIPE_MODE
   STRIPE_SECRET_KEY
   STRIPE_WEBHOOK_SECRET
   CHECKOUT_ENABLED

   WEBHOOK STRIPE :

   https://VOTRE-DOMAINE/api/gateway?action=webhook

   Événements :
   checkout.session.completed
   checkout.session.async_payment_succeeded
   checkout.session.async_payment_failed
   checkout.session.expired

   Stripe Checkout prendra en charge les cartes bancaires,
   Apple Pay et Google Pay lorsque le compte, l'appareil
   et le navigateur du client sont compatibles.

   Le mode test est identifié mais n'ouvre pas le tunnel
   de vente actuel, réservé aux transactions live.
   Les tests complets nécessiteront un environnement isolé.

   Aucune donnée bancaire n'est collectée par Vision House.

   Une tentative ambiguë sans session retrouvée peut nécessiter
   une intervention administrative : le stock reste réservé.

   Le montant minimum Stripe devrait également être contrôlé
   avant réservation dans une future évolution du serveur.

   Syntaxe JavaScript vérifiée.
   Aucun paiement réel, webhook réel ou test sur TikTok effectué.

   Documentation :
   https://docs.stripe.com/api/checkout/sessions/create
   https://docs.stripe.com/api/checkout/sessions/list
   https://docs.stripe.com/api/idempotent_requests
   https://docs.stripe.com/webhooks/signature
   https://docs.stripe.com/apple-pay
   https://docs.stripe.com/google-pay
============================================================ */

import Stripe from "stripe";

import {
  AppError,
  LIMITS,
  normalizeRef,
  calculateOrderTotals
} from "./domain.js";


/* ============================================================
   01 — CONFIGURATION DU MOTEUR DE PAIEMENT
============================================================ */

const CURRENCY = "eur";

const MIN_TOTAL_CENTS = 50;

const MIN_SESSION_LIFETIME = 30 * 60;

const MAX_SESSION_LIFETIME = 24 * 60 * 60;

const MAX_IDEMPOTENCY_AGE = 23 * 60 * 60;

const WEBHOOK_TOLERANCE_SECONDS = 300;

const MAX_WEBHOOK_BYTES = 1024 * 1024;

const MAX_RECOVERY_PAGES = 8;

const RECOVERY_BUDGET_MS = 14000;

const RECOVERY_PAGE_TIMEOUT_MS = 5000;

const CLOCK_MARGIN_SECONDS = 120;

let cachedClient = null;

let cachedKey = null;


/* ============================================================
   02 — UTILITAIRES DE VALIDATION
============================================================ */

function fail(message, status = 400) {
  throw new AppError(message, status);
}

function integer(
  value,
  min,
  max,
  message,
  status = 400
) {
  if (
    !Number.isSafeInteger(value) ||
    value < min ||
    value > max
  ) {
    fail(message, status);
  }

  return value;
}

function clean(
  value,
  max,
  message,
  optional = false
) {
  if (value == null && optional) {
    return "";
  }

  if (
    typeof value !== "string" ||
    value.length > max ||
    /[\p{Cc}\p{Cs}<>]/u.test(value)
  ) {
    fail(message);
  }

  const result = value.trim();

  if (!optional && !result) {
    fail(message);
  }

  return result;
}


/* ============================================================
   03 — CONFIGURATION SÉCURISÉE DE STRIPE
============================================================ */

function config() {
  const mode =
    process.env.STRIPE_MODE || "";

  const secretKey =
    process.env.STRIPE_SECRET_KEY || "";

  const webhookSecret =
    process.env.STRIPE_WEBHOOK_SECRET || "";

  const keyMatch = secretKey.match(
    /^(?:sk|rk)_(test|live)_[A-Za-z0-9_-]{16,}$/
  );

  if (
    !["test", "live"].includes(mode) ||

    keyMatch?.[1] !== mode ||

    !/^whsec_[A-Za-z0-9_-]{16,}$/.test(
      webhookSecret
    )
  ) {
    return null;
  }

  /*
    Interdire les paiements réels depuis un déploiement
    de prévisualisation Vercel.
  */

  if (
    mode === "live" &&
    process.env.VERCEL_ENV &&
    process.env.VERCEL_ENV !== "production"
  ) {
    return null;
  }

  return {
    mode,
    secretKey,
    webhookSecret
  };
}


/* ============================================================
   04 — IDENTIFICATION DU MODE DE PAIEMENT

   Retourne :

   "live" : configuration de production.
   "test" : configuration de test.
   null   : configuration absente ou incohérente.

   Cette vérification ne prouve pas l'activation réelle
   du compte Stripe ni les autorisations de sa clé API.
============================================================ */

export function paymentMode() {
  return config()?.mode || null;
}

function requireConfig() {
  const current = config();

  if (!current) {
    fail(
      "Configuration Stripe incomplète ou incohérente.",
      503
    );
  }

  return current;
}

function requireLive() {
  const current = requireConfig();

  if (current.mode !== "live") {
    fail(
      "Le paiement réel n'est pas activé.",
      503
    );
  }

  return current;
}


/* ============================================================
   05 — INITIALISATION DU CLIENT STRIPE
============================================================ */

function stripeClient(
  current = requireConfig()
) {
  if (
    !cachedClient ||
    cachedKey !== current.secretKey
  ) {
    cachedClient = new Stripe(
      current.secretKey,
      {
        maxNetworkRetries: 1,

        timeout: 10000,

        telemetry: false,

        appInfo: {
          name: "Vision House",
          version: "1.0.0"
        }
      }
    );

    cachedKey = current.secretKey;
  }

  return cachedClient;
}


/* ============================================================
   06 — GESTION DES ERREURS STRIPE

   Aucun objet erreur Stripe brut n'est transmis
   au navigateur.

   Une interruption réseau ne signifie jamais
   que le paiement a échoué.
============================================================ */

function stripeError(error) {
  if (error instanceof AppError) {
    return error;
  }

  const type = String(
    error?.type || ""
  );

  if (
    [
      "StripeConnectionError",
      "StripeAPIError",
      "StripeRateLimitError",
      "StripeIdempotencyError",
      "StripeAuthenticationError",
      "StripePermissionError"
    ].includes(type) ||

    error?.statusCode === 429 ||

    Number(error?.statusCode) >= 500
  ) {
    return new AppError(
      "Le service de paiement est momentanément indisponible. Vérifiez votre commande avant de réessayer.",
      503
    );
  }

  /*
    Même une erreur HTTP 4xx n'autorise pas ce module
    à libérer une réservation : une tentative antérieure
    peut avoir abouti.
  */

  return new AppError(
    "Impossible de vérifier le paiement. Votre commande doit être contrôlée.",
    502
  );
}

async function stripeRequest(work) {
  try {
    return await work();

  } catch (error) {
    throw stripeError(error);
  }
}


/* ============================================================
   07 — VALIDATION DES IDENTIFIANTS DE COMMANDE
============================================================ */

function orderIdentity(order) {
  if (
    !order ||
    typeof order !== "object" ||
    Array.isArray(order)
  ) {
    fail(
      "Commande enregistrée invalide.",
      500
    );
  }

  const key = order.key;

  if (
    typeof key !== "string" ||

    !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(key)
  ) {
    fail(
      "Clé de commande invalide.",
      500
    );
  }

  const id = order.id;

  if (
    typeof id !== "string" ||

    !/^VH-[0-9]{4}-[0-9]{6,19}$/.test(id)
  ) {
    fail(
      "Numéro de commande invalide.",
      500
    );
  }

  return {
    key,
    id
  };
}


/* ============================================================
   08 — VALIDATION DES URLS DE REDIRECTION
============================================================ */

function checkoutOrigin(value) {
  let url;

  try {
    url = new URL(value);

  } catch {
    fail(
      "Origine de paiement invalide.",
      500
    );
  }

  if (
    url.protocol !== "https:" ||

    url.username ||

    url.password ||

    url.pathname !== "/" ||

    url.search ||

    url.hash ||

    url.origin.length > 2000
  ) {
    fail(
      "Origine de paiement invalide.",
      500
    );
  }

  /*
    L'origine utilisée est celle enregistrée dans
    PostgreSQL au moment de la réservation.

    Une modification ultérieure d'APP_URL ne change
    pas les paramètres d'une commande existante.
  */

  return url.origin;
}

function sessionId(value, mode) {
  if (
    typeof value !== "string" ||

    value.length > 255 ||

    !/^cs_(live|test)_[A-Za-z0-9_]+$/.test(value) ||

    !value.startsWith(
      "cs_" + mode + "_"
    )
  ) {
    fail(
      "Identifiant de session Stripe invalide.",
      502
    );
  }

  return value;
}

function stripeCheckoutUrl(value) {
  if (
    typeof value !== "string" ||
    value.length > 2000
  ) {
    fail(
      "URL de paiement invalide.",
      502
    );
  }

  let url;

  try {
    url = new URL(value);

  } catch {
    fail(
      "URL de paiement invalide.",
      502
    );
  }

  if (
    url.protocol !== "https:" ||

    url.hostname !== "checkout.stripe.com" ||

    url.port ||

    url.username ||

    url.password
  ) {
    fail(
      "URL de paiement invalide.",
      502
    );
  }

  return url.href;
}

function dateSeconds(value) {
  const result = Date.parse(value);

  if (!Number.isFinite(result)) {
    fail(
      "Date de réservation invalide.",
      500
    );
  }

  return Math.floor(result / 1000);
}


/* ============================================================
   09 — VÉRIFICATION DES MONTANTS FINANCIERS

   L'objet order doit exclusivement provenir de store.js,
   après réservation atomique et calcul des prix en base.
============================================================ */

function snapshotAmounts(order) {
  const { key, id } = orderIdentity(order);

  const deliveryPrice =
    order.deliveryPrice ??
    order.shipping?.price;

  const amounts = calculateOrderTotals(
    order.lines,
    deliveryPrice
  );

  if (
    amounts.total !== order.total ||

    amounts.subtotal !== order.subtotal ||

    order.shipping?.price !==
      amounts.deliveryPrice
  ) {
    fail(
      "Montant de commande incohérent.",
      500
    );
  }

  return {
    key,
    id,
    ...amounts
  };
}


/* ============================================================
   10 — VALIDATION DE L'EXPIRATION DE LA RÉSERVATION
============================================================ */

function reservedExpiry(order) {
  const expires = integer(
    order.checkoutExpiresAt,
    1,
    Number.MAX_SAFE_INTEGER,
    "Expiration de réservation invalide.",
    500
  );

  const created = dateSeconds(
    order.createdAt
  );

  if (
    expires <= created ||

    expires - created >
      MAX_SESSION_LIFETIME
  ) {
    fail(
      "Durée de réservation incohérente.",
      500
    );
  }

  return expires;
}


/* ============================================================
   11 — CONSTRUCTION DES ARTICLES STRIPE

   Chaque référence commandée est affichée dans Checkout
   avec son prix réel et sa quantité.
============================================================ */

function stripeLineItems(
  order,
  amounts
) {
  const items = order.lines.map(line => {

    const ref = normalizeRef(
      line.ref
    );

    const name = clean(
      line.name,
      100,
      "Nom de produit invalide."
    );

    const variant = clean(
      line.variant,
      120,
      "Variante produit invalide.",
      true
    );

    const productData = {
      name: name + " — Réf. " + ref
    };

    if (variant) {
      productData.description = variant;
    }

    return {
      price_data: {
        currency: CURRENCY,

        unit_amount: line.price,

        product_data: productData
      },

      quantity: line.qty
    };
  });


  /*
    Les informations de livraison sont déjà renseignées
    sur Vision House.

    Les frais sont ajoutés comme ligne de paiement afin
    d'éviter une deuxième saisie d'adresse chez Stripe.
  */

  if (amounts.deliveryPrice > 0) {
    items.push({

      price_data: {

        currency: CURRENCY,

        unit_amount: amounts.deliveryPrice,

        product_data: {

          name:
            "Livraison — " +

            clean(
              order.shipping.name,
              100,
              "Mode de livraison invalide."
            )
        }
      },

      quantity: 1
    });
  }


  /*
    Dernier contrôle avant transmission à Stripe.
  */

  const sum = items.reduce(
    (total, item) =>

      total +
      item.price_data.unit_amount *
      item.quantity,

    0
  );

  if (
    !Number.isSafeInteger(sum) ||

    sum !== amounts.total
  ) {
    fail(
      "Montant Stripe incohérent.",
      500
    );
  }

  return items;
}


/* ============================================================
   12 — CONFIGURATION DU TUNNEL STRIPE CHECKOUT

   Objectif :

   - Paiement sans compte Vision House.
   - Adresse e-mail préremplie.
   - Aucun formulaire de livraison supplémentaire.
   - Montants TTC inchangés.
   - Paiement rapide sur smartphone.

   Les paramètres restent immuables pour une même commande.
============================================================ */

function checkoutParameters(order) {
  const amounts = snapshotAmounts(
    order
  );

  /*
    Montant minimum courant : 50 centimes pour une
    devise de règlement EUR.

    Les limites spécifiques du compte Stripe et des
    cartes bancaires restent applicables.
  */

  integer(
    amounts.total,
    MIN_TOTAL_CENTS,
    LIMITS.MAX_ORDER_TOTAL,
    "Montant de paiement non admissible."
  );

  const email = clean(
    order.customer?.email,
    254,
    "E-mail de commande invalide."
  );

  if (
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
  ) {
    fail(
      "E-mail de commande invalide.",
      500
    );
  }

  const origin = checkoutOrigin(
    order.checkoutOrigin
  );

  const returnUrl =

    origin +

    "/?order=" +

    encodeURIComponent(amounts.key);

  const metadata = {
    order_key: amounts.key,

    order_id: amounts.id
  };


  return {

    /* Type de paiement */

    mode: "payment",


    /* Cartes et wallets éligibles */

    payment_method_types: ["card"],


    /* Interface Stripe en français */

    locale: "fr",

    submit_type: "pay",


    /* Paiement en tant qu'invité */

    customer_creation: "if_required",

    customer_email: email,

    billing_address_collection: "auto",

    phone_number_collection: {
      enabled: false
    },


    /* Produits et frais de livraison */

    line_items: stripeLineItems(
      order,
      amounts
    ),


    /*
      Les prix Vision House sont déjà TTC.

      Aucune taxe supplémentaire, conversion de devise
      ou réduction ne doit modifier le montant validé.
    */

    automatic_tax: {
      enabled: false
    },

    adaptive_pricing: {
      enabled: false
    },

    allow_promotion_codes: false,


    /*
      Désactiver les sessions automatiques de récupération
      après expiration.

      Une session expirée ne doit jamais recréer une commande
      en dehors du système de réservation Vision House.
    */

    after_expiration: {
      recovery: {
        enabled: false
      }
    },


    /* Expiration immuable */

    expires_at: reservedExpiry(
      order
    ),


    /* Identification Vision House */

    client_reference_id: amounts.id,

    metadata,


    /* Paiement effectif et métadonnées associées */

    payment_intent_data: {

      capture_method: "automatic",

      metadata: {
        ...metadata
      },

      description:
        "Vision House — Commande " +
        amounts.id
    },


    /*
      La redirection n'est pas une confirmation de paiement.

      Le navigateur consulte api/gateway.js après le retour
      afin de vérifier le véritable statut de la commande.
    */

    success_url: returnUrl,

    cancel_url: returnUrl
  };
}


/* ============================================================
   13 — VALIDATION DES SESSIONS STRIPE AUTHENTIQUES
============================================================ */

function validatedSession(
  session,
  mode
) {
  if (
    !session ||

    session.object !== "checkout.session" ||

    session.livemode !== (mode === "live") ||

    session.mode !== "payment" ||

    session.currency !== CURRENCY ||

    ![
      "open",
      "complete",
      "expired"
    ].includes(session.status) ||

    ![
      "paid",
      "unpaid"
    ].includes(session.payment_status) ||

    (
      session.payment_status === "paid" &&

      session.status !== "complete"
    )
  ) {
    fail(
      "Réponse de paiement incohérente.",
      502
    );
  }

  sessionId(
    session.id,
    mode
  );

  integer(
    session.amount_total,
    MIN_TOTAL_CENTS,
    LIMITS.MAX_ORDER_TOTAL,
    "Montant Stripe invalide.",
    502
  );

  integer(
    session.expires_at,
    1,
    Number.MAX_SAFE_INTEGER,
    "Expiration Stripe invalide.",
    502
  );

  orderIdentity({

    key: session.metadata?.order_key,

    id: session.metadata?.order_id
  });

  if (
    session.client_reference_id !==
      session.metadata.order_id
  ) {
    fail(
      "Référence Stripe incohérente.",
      502
    );
  }

  if (session.status === "open") {
    stripeCheckoutUrl(session.url);
  }

  return session;
}


/* ============================================================
   14 — VÉRIFICATION STRIPE / COMMANDE VISION HOUSE

   Contrôle de :

   - La clé de commande.
   - Le numéro de commande.
   - Le montant réel.
   - La devise.
   - L'expiration.
   - L'identité de la session Stripe.
============================================================ */

function matchOrder(
  order,
  session,
  mode = "live"
) {
  const amounts = snapshotAmounts(
    order
  );

  const valid = validatedSession(
    session,
    mode
  );

  if (
    valid.metadata.order_key !== amounts.key ||

    valid.metadata.order_id !== amounts.id ||

    valid.client_reference_id !== amounts.id ||

    valid.amount_total !== amounts.total ||

    valid.expires_at > reservedExpiry(order) ||

    (
      order.stripeId &&

      valid.id !== order.stripeId
    )
  ) {
    fail(
      "Incohérence entre Stripe et la commande enregistrée.",
      502
    );
  }

  /*
    Projection minimale attendue par api/gateway.js.

    Aucune coordonnée bancaire ou donnée personnelle
    supplémentaire provenant de Stripe n'est exposée.
  */

  return {
    id: valid.id,

    object: valid.object,

    livemode: valid.livemode,

    mode: valid.mode,

    currency: valid.currency,

    amount_total: valid.amount_total,

    client_reference_id:
      valid.client_reference_id,

    metadata: {
      order_key: valid.metadata.order_key,

      order_id: valid.metadata.order_id
    },

    status: valid.status,

    payment_status: valid.payment_status,

    expires_at: valid.expires_at,

    url: valid.status === "open"

      ? stripeCheckoutUrl(valid.url)

      : null
  };
}


/* ============================================================
   15 — CRÉATION IDEMPOTENTE DU PAIEMENT

   Cette fonction est appelée après :

   1. Validation de la commande.
   2. Vérification des prix.
   3. Réservation des stocks dans PostgreSQL.
   4. Acquisition du verrou de création Stripe.

   Une commande conserve toujours la même clé
   d'idempotence Stripe.
============================================================ */

export async function createCheckoutSession(order) {
  const current = requireLive();

  if (
    process.env.CHECKOUT_ENABLED !== "1"
  ) {
    fail(
      "Les paiements ne sont pas ouverts.",
      503
    );
  }

  if (
    order?.status !== "pending" ||

    order.paymentConflict
  ) {
    fail(
      "Cette commande ne peut pas ouvrir un paiement.",
      409
    );
  }

  const identity = orderIdentity(
    order
  );


  /* --------------------------------------------------------
     Une session connue doit être récupérée.

     Ne jamais créer une nouvelle session Stripe
     lorsqu'une session existe déjà pour la commande.
  -------------------------------------------------------- */

  if (order.stripeId) {

    const session = await retrieveCheckoutSession(
      order.stripeId
    );

    return matchOrder(
      order,
      session
    );
  }


  /* --------------------------------------------------------
     Vérifier que la tentative est enregistrée en base.
  -------------------------------------------------------- */

  const attemptedAt = dateSeconds(
    order.creationStartedAt
  );

  const createdAt = dateSeconds(
    order.createdAt
  );

  const now = Math.floor(
    Date.now() / 1000
  );

  const expiresAt = reservedExpiry(
    order
  );

  if (
    attemptedAt <
      createdAt - CLOCK_MARGIN_SECONDS ||

    attemptedAt >
      now + CLOCK_MARGIN_SECONDS ||

    createdAt >
      now + CLOCK_MARGIN_SECONDS
  ) {
    fail(
      "Réservation de paiement incohérente.",
      500
    );
  }


  /* --------------------------------------------------------
     Vérifier la période de validité de l'idempotence.

     Stripe conserve les clés d'idempotence pendant
     au moins 24 heures.

     Vision House utilise une marge de sécurité
     en limitant les tentatives de création à 23 heures.
  -------------------------------------------------------- */

  if (
    now - createdAt >= MAX_IDEMPOTENCY_AGE ||

    expiresAt - now <
      MIN_SESSION_LIFETIME + 30
  ) {

    const recovered = await recoverCheckoutSession(
      order
    );

    if (recovered) {
      return recovered;
    }

    fail(
      "Paiement en cours de vérification. Ne payez pas une seconde fois.",
      503
    );
  }


  /* --------------------------------------------------------
     Création de la véritable session Stripe Checkout.
  -------------------------------------------------------- */

  const parameters = checkoutParameters(
    order
  );

  const client = stripeClient(
    current
  );

  const session = await stripeRequest(() =>

    client.checkout.sessions.create(

      parameters,

      {
        idempotencyKey:
          "vh_checkout_" + identity.key
      }

    )

  );

  return matchOrder(
    order,
    session
  );
}


/* ============================================================
   16 — CONSULTATION ET REPRISE D'UN PAIEMENT EXISTANT

   Un GET Stripe ne crée aucune nouvelle session
   et ne déclenche aucun nouveau paiement.
============================================================ */

export async function retrieveCheckoutSession(id) {
  const current = requireConfig();

  const validId = sessionId(
    id,
    current.mode
  );

  const client = stripeClient(
    current
  );

  const session = await stripeRequest(() =>

    client.checkout.sessions.retrieve(
      validId
    )

  );

  const valid = validatedSession(
    session,
    current.mode
  );

  if (valid.id !== validId) {
    fail(
      "Session Stripe incohérente.",
      502
    );
  }

  return {
    id: valid.id,

    object: valid.object,

    livemode: valid.livemode,

    mode: valid.mode,

    currency: valid.currency,

    amount_total: valid.amount_total,

    client_reference_id:
      valid.client_reference_id,

    metadata: {

      order_key: valid.metadata.order_key,

      order_id: valid.metadata.order_id
    },

    status: valid.status,

    payment_status:
      valid.payment_status,

    expires_at: valid.expires_at,

    url: valid.status === "open"

      ? stripeCheckoutUrl(valid.url)

      : null
  };
}


/* ============================================================
   17 — RECHERCHE D'UNE SESSION STRIPE PERDUE

   Cas possible :

   Stripe a créé une session de paiement, mais une
   interruption réseau empêche Vision House de recevoir
   son identifiant.

   La recherche s'effectue uniquement dans les sessions
   réellement enregistrées par Stripe.

   Aucun paiement supplémentaire n'est créé.
============================================================ */

async function scanWindow(
  client,
  order,
  from,
  to,
  budget
) {
  if (to < from) {
    return null;
  }

  let cursor;

  let found = null;

  while (true) {

    const remaining =

      budget.deadline -

      Date.now();

    if (
      budget.pages >= MAX_RECOVERY_PAGES ||

      remaining < 1000
    ) {
      fail(
        "Réconciliation Stripe à poursuivre.",
        503
      );
    }


    /* ------------------------------------------------------
       Recherche sur l'intervalle de création possible.
    ------------------------------------------------------ */

    const params = {

      created: {

        gte: from,

        lte: to
      },

      limit: 100
    };

    if (cursor) {
      params.starting_after = cursor;
    }

    budget.pages++;


    const page = await stripeRequest(() =>

      client.checkout.sessions.list(

        params,

        {

          maxNetworkRetries: 0,

          timeout: Math.min(
            RECOVERY_PAGE_TIMEOUT_MS,
            remaining
          )
        }

      )

    );


    if (
      !Array.isArray(page?.data) ||

      typeof page.has_more !== "boolean"
    ) {
      fail(
        "Liste Stripe invalide.",
        502
      );
    }


    /* ------------------------------------------------------
       Correspondance stricte avec la commande Vision House.
    ------------------------------------------------------ */

    for (const candidate of page.data) {

      if (
        candidate?.metadata?.order_key !==
          order.key
      ) {
        continue;
      }

      const matched = matchOrder(
        order,
        candidate
      );

      if (
        found &&

        found.id !== matched.id
      ) {
        fail(
          "Plusieurs sessions Stripe correspondent à la commande. Vérification requise.",
          409
        );
      }

      found = matched;
    }


    if (!page.has_more) {
      return found;
    }


    /* ------------------------------------------------------
       Pagination des sessions Stripe.
    ------------------------------------------------------ */

    const next = page.data.at(-1)?.id;

    if (
      !next ||

      next === cursor
    ) {
      fail(
        "Pagination Stripe invalide.",
        502
      );
    }

    cursor = sessionId(
      next,
      "live"
    );
  }
}


/* ============================================================
   18 — RÉCONCILIATION DES SESSIONS DE PAIEMENT

   Une absence de résultat n'est jamais considérée
   comme une preuve d'expiration ou d'échec.
============================================================ */

export async function recoverCheckoutSession(order) {
  const current = requireLive();

  orderIdentity(order);


  /* --------------------------------------------------------
     Si la session est déjà connue, effectuer une lecture.
  -------------------------------------------------------- */

  if (order.stripeId) {

    const session = await retrieveCheckoutSession(
      order.stripeId
    );

    return matchOrder(
      order,
      session
    );
  }


  /*
    Aucune tentative enregistrée :
    aucune session à rechercher.
  */

  if (!order.creationStartedAt) {
    return null;
  }

  const firstAttempt = dateSeconds(
    order.creationStartedAt
  );

  const createdAt = dateSeconds(
    order.createdAt
  );

  const now = Math.floor(
    Date.now() / 1000
  );

  const expiresAt = reservedExpiry(
    order
  );

  if (
    firstAttempt <
      createdAt - CLOCK_MARGIN_SECONDS ||

    firstAttempt >
      now + CLOCK_MARGIN_SECONDS
  ) {
    fail(
      "Date de tentative Stripe incohérente.",
      500
    );
  }


  /* --------------------------------------------------------
     Détermination de l'intervalle de recherche.
  -------------------------------------------------------- */

  const from = Math.max(

    0,

    firstAttempt -
      CLOCK_MARGIN_SECONDS
  );

  const to = Math.min(

    now + CLOCK_MARGIN_SECONDS,

    expiresAt -
      MIN_SESSION_LIFETIME +
      CLOCK_MARGIN_SECONDS
  );


  const client = stripeClient(
    current
  );

  const budget = {

    pages: 0,

    deadline:
      Date.now() + RECOVERY_BUDGET_MS
  };


  /*
    Priorité à la période immédiatement située après
    la première tentative de création Stripe.

    Cela réduit le nombre de sessions à examiner
    pendant les périodes de forte affluence.
  */

  const earlyEnd = Math.min(

    to,

    firstAttempt +
      CLOCK_MARGIN_SECONDS
  );

  const first = await scanWindow(

    client,

    order,

    from,

    earlyEnd,

    budget
  );

  if (first) {
    return first;
  }


  /*
    Examiner ensuite le reste de l'intervalle possible.
  */

  const later = await scanWindow(

    client,

    order,

    earlyEnd + 1,

    to,

    budget
  );


  /*
    Si aucune session n'est retrouvée, la réservation
    reste en attente de vérification.

    Ne jamais libérer automatiquement le stock.
  */

  return later;
}


/* ============================================================
   19 — VÉRIFICATION CRYPTOGRAPHIQUE DES WEBHOOKS STRIPE

   Le corps brut exact de la requête est indispensable.

   Le SDK Stripe vérifie :

   - La signature cryptographique.
   - Le secret du webhook.
   - L'ancienneté de la signature.

   Le module store.js assure ensuite la déduplication
   persistante et atomique des événements.
============================================================ */

export async function verifyStripeWebhook(
  rawBuffer,
  signature
) {
  const current = requireConfig();


  /* --------------------------------------------------------
     Contrôle de la requête brute.
  -------------------------------------------------------- */

  if (
    !Buffer.isBuffer(rawBuffer) ||

    !rawBuffer.length ||

    rawBuffer.length > MAX_WEBHOOK_BYTES ||

    typeof signature !== "string" ||

    signature.length === 0 ||

    signature.length > 8192
  ) {
    fail(
      "Requête webhook invalide.",
      400
    );
  }


  const client = stripeClient(
    current
  );

  let event;


  /* --------------------------------------------------------
     Authentification cryptographique officielle.
  -------------------------------------------------------- */

  try {

    event = client.webhooks.constructEvent(

      rawBuffer,

      signature,

      current.webhookSecret,

      WEBHOOK_TOLERANCE_SECONDS
    );

  } catch {

    fail(
      "Signature Stripe invalide.",
      400
    );
  }


  /* --------------------------------------------------------
     Vérification de l'environnement et de l'événement.
  -------------------------------------------------------- */

  if (
    !event ||

    event.object !== "event" ||

    typeof event.id !== "string" ||

    !/^evt_[A-Za-z0-9_]+$/.test(event.id) ||

    typeof event.type !== "string" ||

    event.livemode !==
      (current.mode === "live")
  ) {
    fail(
      "Événement Stripe incompatible.",
      400
    );
  }


  /*
    Restituer uniquement l'événement authentifié
    à api/gateway.js.

    Le présent module :

    - Ne confirme aucune commande dans PostgreSQL.
    - Ne réserve aucun stock.
    - Ne libère aucun stock.
    - Ne génère aucun bordereau.

    Ces actions sont exécutées de manière atomique
    par les modules serveur dédiés.
  */

  return event;
}


/* ============================================================

   VISION HOUSE
   LIVE MEDIA SHOPPING

   STRIPE PAYMENT ENGINE

   END OF FILE

============================================================ */
