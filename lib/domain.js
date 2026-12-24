/* ============================================================
   VISION HOUSE — DOMAIN
   Fichier : lib/domain.js

   Node.js / ES modules
   Aucune dépendance externe.

   Compatible avec :
   - public/app.js
   - api/gateway.js

   Tous les montants sont exprimés en centimes d'euro TTC.

   Tests unitaires de validation effectués.
   L'intégration complète avec PostgreSQL, Stripe et les
   transporteurs nécessitera les prochains modules serveur.

   Les réservations atomiques, les contraintes d'unicité
   et la persistance seront assurées par store.js.
============================================================ */

import { domainToASCII } from "node:url";


/* ============================================================
   01 — CONFIGURATION MÉTIER
============================================================ */

export const LIMITS = Object.freeze({
  MAX_REFS: 25,
  MAX_PER_REF: 25,
  MAX_ITEMS: 50,
  MAX_STOCK: 100000,
  MAX_PRICE: 10000000,
  MAX_DELIVERY_PRICE: 50000,
  MAX_ORDER_TOTAL: 500000000,
  MAX_REF_LENGTH: 24
});

export const ORDER_STATUS = Object.freeze({
  PENDING: "pending",
  PAID: "paid",
  EXPIRED: "expired",
  FAILED: "failed"
});

export const SHIPMENT_STATUS = Object.freeze({
  UNSHIPPED: "unshipped",
  CREATING: "creating",
  LABEL_CREATED: "label_created",
  UNKNOWN: "unknown",
  SHIPPED: "shipped",
  DELIVERED: "delivered"
});


/* ============================================================
   02 — GESTION CENTRALISÉE DES ERREURS
============================================================ */

export class AppError extends Error {
  constructor(message, status = 400) {
    super(message);

    this.name = "AppError";

    this.status =
      Number.isInteger(status) &&
      status >= 400 &&
      status <= 599
        ? status
        : 500;
  }
}

function fail(message, status = 400) {
  throw new AppError(message, status);
}


/* ============================================================
   03 — OUTILS DE VALIDATION SÉCURISÉE
============================================================ */

function requireObject(value, message) {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    ![Object.prototype, null].includes(
      Object.getPrototypeOf(value)
    )
  ) {
    fail(message);
  }

  return value;
}

function integer(value, min, max, message) {
  if (
    !Number.isSafeInteger(value) ||
    value < min ||
    value > max
  ) {
    fail(message);
  }

  return value;
}

function text(
  value,
  max,
  message,
  optional = false
) {
  if (
    optional &&
    (value === undefined || value === null)
  ) {
    return "";
  }

  if (
    typeof value !== "string" ||
    value.length > max * 4 ||
    /[\p{Cc}\p{Cs}\u202A-\u202E\u2066-\u2069<>]/u.test(value)
  ) {
    fail(message);
  }

  const result = value
    .normalize("NFC")
    .trim()
    .replace(/\s+/gu, " ");

  if (
    result.length > max ||
    (!optional && result.length === 0)
  ) {
    fail(message);
  }

  return result;
}

function flag(value, message, fallback) {
  if (
    value === undefined &&
    fallback !== undefined
  ) {
    return fallback;
  }

  if (typeof value !== "boolean") {
    fail(message);
  }

  return value;
}


/* ============================================================
   04 — LIMITES CONFIGURABLES DU PANIER

   Variables d'environnement facultatives :

   MAX_CART_REFS
   MAX_CART_PER_REF
   MAX_CART_ITEMS

   Les limites maximales restent celles de public/app.js.
============================================================ */

function configuredLimit(name, maximum) {
  const value = process.env[name];

  if (
    value === undefined ||
    value === ""
  ) {
    return maximum;
  }

  if (
    !/^\d+$/.test(value) ||
    !Number.isSafeInteger(Number(value)) ||
    Number(value) < 1 ||
    Number(value) > maximum
  ) {
    fail(
      "Configuration des limites de panier invalide.",
      503
    );
  }

  return Number(value);
}

export function cartLimits() {
  return {
    refs: configuredLimit(
      "MAX_CART_REFS",
      LIMITS.MAX_REFS
    ),

    perRef: configuredLimit(
      "MAX_CART_PER_REF",
      LIMITS.MAX_PER_REF
    ),

    items: configuredLimit(
      "MAX_CART_ITEMS",
      LIMITS.MAX_ITEMS
    )
  };
}


/* ============================================================
   05 — NORMALISATION DES RÉFÉRENCES PRODUITS

   Exemples :

   53
   VH-053
   53-M-BEIGE
   53-L-NOIR

   Chaque variante vendable dispose de sa référence unique.
   La référence normalisée doit être unique dans PostgreSQL.
============================================================ */

export function normalizeRef(value) {
  if (
    typeof value !== "string" ||
    value.length > 100
  ) {
    fail("Référence produit invalide.");
  }

  const ref = value.trim();

  if (
    !/^[A-Za-z0-9][A-Za-z0-9_-]{0,23}$/.test(ref)
  ) {
    fail("Référence produit invalide.");
  }

  return ref.toUpperCase();
}


/* ============================================================
   06 — VALIDATION DES PRIX ET DES STOCKS
============================================================ */

export function normalizePrice(value) {
  return integer(
    value,
    1,
    LIMITS.MAX_PRICE,
    "Prix produit invalide."
  );
}

export function normalizeStock(value) {
  return integer(
    value,
    0,
    LIMITS.MAX_STOCK,
    "Stock produit invalide."
  );
}


/* ============================================================
   07 — VALIDATION DES IMAGES PRODUITS
============================================================ */

function normalizeImage(value) {
  if (
    value === undefined ||
    value === null ||
    value === ""
  ) {
    return "";
  }

  if (
    typeof value !== "string" ||
    value.length > 2000 ||
    /[\s\p{Cc}\p{Cs}<>\\]/u.test(value) ||
    !/^https:\/\//i.test(value)
  ) {
    fail("URL de l'image invalide.");
  }

  let url;

  try {
    url = new URL(value);

  } catch {
    fail("URL de l'image invalide.");
  }

  if (
    url.protocol !== "https:" ||
    !url.hostname ||
    url.username ||
    url.password ||
    url.href.length > 2000
  ) {
    fail(
      "L'image doit utiliser une URL HTTPS valide."
    );
  }

  /*
    Cette URL est destinée au navigateur.

    Aucun téléchargement automatique côté serveur
    sans contrôle SSRF spécifique.
  */

  return url.href;
}


/* ============================================================
   08 — NORMALISATION COMPLÈTE DES PRODUITS
============================================================ */

export function normalizeProduct(input) {
  requireObject(
    input,
    "Produit invalide."
  );

  const ref = normalizeRef(
    input.ref
  );

  const name = text(
    input.name,
    100,
    "Nom du produit invalide."
  );

  const size = text(
    input.size,
    40,
    "Taille invalide.",
    true
  );

  const color = text(
    input.color,
    40,
    "Couleur invalide.",
    true
  );

  const customVariant = text(
    input.variant,
    120,
    "Variante invalide.",
    true
  );

  const variant = customVariant ||
    [size, color]
      .filter(Boolean)
      .join(" · ");

  return {
    ref,
    name,
    variant,
    size,
    color,

    price: normalizePrice(
      input.price
    ),

    stock: normalizeStock(
      input.stock
    ),

    image: normalizeImage(
      input.image
    ),

    active: flag(
      input.active,
      "Statut produit invalide.",
      true
    )
  };
}


/* ============================================================
   09 — GESTION INTELLIGENTE DU PANIER

   Les références identiques sont regroupées.

   Seules deux informations transmises par le client
   sont conservées :

   - La référence produit.
   - La quantité.

   Aucun prix provenant du navigateur n'est utilisé.
============================================================ */

export function normalizeCart(input) {
  const limits = cartLimits();

  if (
    !Array.isArray(input) ||
    input.length === 0 ||
    input.length > LIMITS.MAX_ITEMS
  ) {
    fail(
      "Votre panier est vide ou invalide."
    );
  }

  const quantities = new Map();

  let totalItems = 0;

  for (const item of input) {
    requireObject(
      item,
      "Article du panier invalide."
    );

    const ref = normalizeRef(
      item.ref
    );

    const qty = integer(
      item.qty,
      1,
      limits.perRef,
      "Quantité invalide."
    );

    const combined =
      (quantities.get(ref) || 0) + qty;

    if (combined > limits.perRef) {
      fail(
        "Quantité maximale dépassée pour la référence " +
        ref +
        "."
      );
    }

    quantities.set(
      ref,
      combined
    );

    totalItems += qty;

    if (
      quantities.size > limits.refs ||
      totalItems > limits.items
    ) {
      fail(
        "Votre panier dépasse les limites autorisées."
      );
    }
  }

  /*
    Ordre déterministe indépendant de la locale du serveur.

    Deux paniers identiques doivent produire exactement
    la même structure, quel que soit l'ordre d'ajout
    des articles.
  */

  return [...quantities.entries()]
    .sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0
    )
    .map(([ref, qty]) => ({
      ref,
      qty
    }));
}


/* ============================================================
   10 — VALIDATION DES ADRESSES E-MAIL
============================================================ */

function normalizeEmail(value) {
  const email = text(
    value,
    254,
    "Adresse e-mail invalide."
  );

  const parts = email.split("@");

  if (parts.length !== 2) {
    fail("Adresse e-mail invalide.");
  }

  const [local, rawDomain] = parts;

  if (
    local.length < 1 ||
    local.length > 64 ||
    !/^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+$/.test(local) ||
    local.startsWith(".") ||
    local.endsWith(".") ||
    local.includes("..") ||
    !/^[\p{L}\p{M}\p{N}.-]+$/u.test(rawDomain)
  ) {
    fail("Adresse e-mail invalide.");
  }

  const domain = domainToASCII(
    rawDomain
  ).toLowerCase();

  const labels = domain.split(".");

  if (
    !domain ||
    domain.length > 253 ||
    labels.length < 2 ||
    !labels.every(label =>
      /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)
    ) ||
    !/[a-z]/.test(labels.at(-1))
  ) {
    fail("Adresse e-mail invalide.");
  }

  const normalized =
    local + "@" + domain;

  if (normalized.length > 254) {
    fail("Adresse e-mail invalide.");
  }

  return normalized;
}


/* ============================================================
   11 — VALIDATION DES NUMÉROS DE TÉLÉPHONE
============================================================ */

function normalizePhone(value) {
  const raw = text(
    value,
    30,
    "Numéro de téléphone invalide."
  );

  if (
    !/^\+?[0-9 .()-]{7,30}$/.test(raw)
  ) {
    fail(
      "Numéro de téléphone invalide."
    );
  }

  let phone = raw.replace(
    /[ .()-]/g,
    ""
  );

  if (phone.startsWith("00")) {
    phone = "+" + phone.slice(2);
  }

  /*
    Conversion des numéros français au format international.

    Exemple :
    06 12 34 56 78
    devient :
    +33612345678
  */

  if (/^0[1-9]\d{8}$/.test(phone)) {
    phone = "+33" + phone.slice(1);
  }

  if (
    !/^\+[1-9]\d{6,14}$/.test(phone) ||
    (
      phone.startsWith("+33") &&
      !/^\+33[1-9]\d{8}$/.test(phone)
    )
  ) {
    fail(
      "Numéro de téléphone invalide."
    );
  }

  return phone;
}


/* ============================================================
   12 — VALIDATION DES CODES POSTAUX

   Périmètre initial : France métropolitaine.

   Cette restriction pourra être étendue lorsque les
   transporteurs internationaux seront configurés.

   La validation du format ne vérifie pas l'existence
   réelle de l'adresse.
============================================================ */

export function normalizePostal(value) {
  if (
    typeof value !== "string" ||
    !/^(?:0[1-9]|[1-8]\d|9[0-5])\d{3}$/.test(
      value.trim()
    )
  ) {
    fail(
      "Code postal de France métropolitaine invalide."
    );
  }

  return value.trim();
}


/* ============================================================
   13 — NORMALISATION DES COORDONNÉES CLIENT

   Collecte minimale des données indispensables.

   Aucun compte client obligatoire.
   Aucun mot de passe.
   Aucune donnée bancaire.
============================================================ */

export function normalizeCustomer(input) {
  requireObject(
    input,
    "Coordonnées client invalides."
  );

  const first = text(
    input.first,
    70,
    "Prénom invalide."
  );

  const last = text(
    input.last,
    70,
    "Nom invalide."
  );

  if (
    !/\p{L}/u.test(first) ||
    !/\p{L}/u.test(last)
  ) {
    fail(
      "Vérifiez votre nom et votre prénom."
    );
  }

  const address = text(
    input.address,
    160,
    "Adresse de livraison invalide."
  );

  const city = text(
    input.city,
    80,
    "Ville invalide."
  );

  if (
    !/\p{L}/u.test(address) ||
    !/\p{L}/u.test(city)
  ) {
    fail(
      "Vérifiez votre adresse de livraison."
    );
  }

  return {
    first,
    last,

    email: normalizeEmail(
      input.email
    ),

    phone: normalizePhone(
      input.phone
    ),

    address,

    extra: text(
      input.extra,
      100,
      "Complément d'adresse invalide.",
      true
    ),

    postal: normalizePostal(
      input.postal
    ),

    city
  };
}


/* ============================================================
   14 — GESTION DES SESSIONS DE LIVE SHOPPING
============================================================ */

export function normalizeLive(input) {
  requireObject(
    input,
    "Configuration du live invalide."
  );

  const active = flag(
    input.active,
    "Statut du live invalide."
  );

  /*
    Lorsqu'un live est terminé, la référence actuellement
    présentée et le titre sont automatiquement retirés.
  */

  if (!active) {
    return {
      active: false,
      title: "",
      featured: ""
    };
  }

  const title = text(
    input.title,
    80,
    "Titre du live invalide.",
    true
  );

  const requestedRef = text(
    input.featured,
    LIMITS.MAX_REF_LENGTH,
    "Référence présentée invalide.",
    true
  );

  /*
    store.setLive devra vérifier que la référence
    présentée existe réellement et qu'elle est active.
  */

  return {
    active: true,
    title,

    featured: requestedRef
      ? normalizeRef(requestedRef)
      : ""
  };
}


/* ============================================================
   15 — MOTEUR DE CALCUL FINANCIER

   Les montants sont calculés exclusivement depuis
   les produits récupérés et verrouillés dans PostgreSQL.

   Format attendu :

   [
     {
       ref: "53",
       name: "Ensemble beige",
       variant: "M · Beige",
       price: 2990,
       qty: 2
     }
   ]

   2990 centimes = 29,90 € TTC.

   Cette fonction ne valide pas à elle seule les stocks.
============================================================ */

export function calculateOrderTotals(
  lines,
  deliveryPrice
) {
  const delivery = integer(
    deliveryPrice,
    0,
    LIMITS.MAX_DELIVERY_PRICE,
    "Frais de livraison invalides."
  );

  if (
    !Array.isArray(lines) ||
    lines.length === 0 ||
    lines.length > LIMITS.MAX_REFS
  ) {
    fail(
      "Lignes de commande invalides."
    );
  }

  const seen = new Set();

  let subtotal = 0;
  let quantity = 0;

  for (const line of lines) {
    requireObject(
      line,
      "Ligne de commande invalide."
    );

    const ref = normalizeRef(
      line.ref
    );

    if (seen.has(ref)) {
      fail(
        "Référence de commande dupliquée."
      );
    }

    seen.add(ref);

    const price = normalizePrice(
      line.price
    );

    const qty = integer(
      line.qty,
      1,
      LIMITS.MAX_PER_REF,
      "Quantité de commande invalide."
    );

    quantity += qty;

    subtotal += price * qty;

    if (
      quantity > LIMITS.MAX_ITEMS ||
      !Number.isSafeInteger(subtotal) ||
      subtotal > LIMITS.MAX_ORDER_TOTAL
    ) {
      fail(
        "Montant ou quantité de commande excessif."
      );
    }
  }

  const total = subtotal + delivery;

  integer(
    total,
    1,
    LIMITS.MAX_ORDER_TOTAL,
    "Montant total de commande invalide."
  );

  return {
    subtotal,
    deliveryPrice: delivery,
    total
  };
}


/* ============================================================
   16 — SÉCURISATION DES TRANSITIONS DE PAIEMENT

   Transitions autorisées :

   pending -> paid
   pending -> failed
   pending -> expired

   Une commande ayant atteint un état terminal
   ne peut pas être modifiée automatiquement.

   stripeVerified doit provenir exclusivement
   du contrôle Stripe effectué côté serveur.

   unstartedReservationExpired doit être établi par la
   base de données : réservation expirée sans aucune
   tentative de création Stripe.

   Ces paramètres ne doivent jamais être alimentés
   directement depuis une requête du navigateur.
============================================================ */

export function assertOrderTransition(
  current,
  next,
  {
    stripeVerified = false,
    unstartedReservationExpired = false
  } = {}
) {
  const statuses = Object.values(
    ORDER_STATUS
  );

  if (
    !statuses.includes(current) ||
    !statuses.includes(next)
  ) {
    fail(
      "Statut de commande invalide."
    );
  }

  /*
    Les événements répétés ne produisent pas
    de nouvelle transition.
  */

  if (current === next) {
    return current;
  }

  /*
    Aucun retour automatique d'un statut terminal.

    Exemple :
    paid -> expired est interdit.

    Les conflits doivent être examinés par les fondateurs
    après réconciliation réelle des données Stripe.
  */

  if (current !== ORDER_STATUS.PENDING) {
    fail(
      "Conflit de paiement : réconciliation administrative requise.",
      409
    );
  }

  if (
    next === ORDER_STATUS.EXPIRED &&
    unstartedReservationExpired === true
  ) {
    return next;
  }

  if (stripeVerified !== true) {
    fail(
      "Confirmation de paiement non vérifiée.",
      409
    );
  }

  return next;
}


/* ============================================================
   17 — SÉCURISATION DES TRANSITIONS LOGISTIQUES

   Une commande non payée ne peut jamais être expédiée.

   Un état inconnu nécessite une véritable réconciliation
   avec le transporteur avant toute nouvelle opération.
============================================================ */

export function assertShipmentTransition(
  current,
  next,
  orderStatus,
  {
    reconciled = false
  } = {}
) {
  const statuses = Object.values(
    SHIPMENT_STATUS
  );

  if (
    !statuses.includes(current) ||
    !statuses.includes(next)
  ) {
    fail(
      "Statut d'expédition invalide."
    );
  }

  if (orderStatus !== ORDER_STATUS.PAID) {
    fail(
      "Cette commande n'est pas payée.",
      409
    );
  }

  if (current === next) {
    return current;
  }

  if (
    current === SHIPMENT_STATUS.UNKNOWN &&
    reconciled !== true
  ) {
    fail(
      "Vérification du transporteur obligatoire.",
      409
    );
  }

  const transitions = {
    unshipped: [
      "creating",
      "label_created",
      "shipped"
    ],

    creating: [
      "label_created",
      "unknown"
    ],

    unknown: [
      "label_created",
      "shipped"
    ],

    label_created: [
      "shipped"
    ],

    shipped: [
      "delivered"
    ],

    delivered: []
  };

  if (
    !transitions[current].includes(next)
  ) {
    fail(
      "Transition logistique non autorisée.",
      409
    );
  }

  return next;
}


/* ============================================================
   18 — PROJECTION PUBLIQUE DES PRODUITS

   Seules les informations utiles aux clients
   sont retournées au navigateur.

   Aucune information concernant :

   - Les fournisseurs.
   - Les prix d'achat.
   - Les marges.
   - Les données administratives.
   - Les identifiants internes.
============================================================ */

export function publicProduct(input) {
  try {
    const product = normalizeProduct(
      input
    );

    if (!product.active) {
      return null;
    }

    return {
      ref: product.ref,
      name: product.name,
      variant: product.variant,
      size: product.size,
      color: product.color,
      price: product.price,
      stock: product.stock,
      image: product.image,
      active: true
    };

  } catch (error) {
    if (error instanceof AppError) {
      /*
        Un produit dont les données sont invalides
        ne doit pas être proposé à la vente.
      */

      return null;
    }

    throw error;
  }
}


/* ============================================================
   19 — PROJECTION PUBLIQUE DES COMMANDES

   Compatible avec public/app.js.

   Les données doivent provenir exclusivement
   d'une commande persistée dans PostgreSQL.

   Aucune donnée personnelle n'est exposée :

   - E-mail.
   - Téléphone.
   - Nom du client.
   - Adresse de livraison.
   - Point relais.
   - Clé d'accès à la commande.
   - Identifiant Stripe.
   - Bordereau d'expédition.
============================================================ */

export function publicOrder(input) {
  try {
    requireObject(
      input,
      "Commande invalide."
    );

    const id = text(
      input.id,
      80,
      "Numéro de commande invalide."
    );

    if (
      !/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/.test(id)
    ) {
      fail(
        "Numéro de commande invalide."
      );
    }

    const status = input.status;

    if (
      !Object.values(ORDER_STATUS).includes(status)
    ) {
      fail(
        "Statut enregistré invalide."
      );
    }

    /*
      Contrôle complémentaire de cohérence.

      Une session Stripe live et complète est nécessaire,
      mais ne constitue pas à elle seule la preuve du paiement.

      La preuve effective est établie par gateway.js,
      puis enregistrée de manière atomique par
      store.applyStripeUpdate.
    */

    if (
      status === ORDER_STATUS.PAID &&
      (
        input.stripeStatus !== "complete" ||
        typeof input.stripeId !== "string" ||
        !input.stripeId.startsWith("cs_live_")
      )
    ) {
      fail(
        "Confirmation de paiement incohérente."
      );
    }

    const deliveryPrice =
      input.deliveryPrice ??
      input.shipping?.price;

    const amounts = calculateOrderTotals(
      input.lines,
      deliveryPrice
    );

    /*
      Vérification du total enregistré.

      Une incohérence financière empêche l'affichage
      d'une confirmation de commande.
    */

    if (
      amounts.total !== input.total ||
      (
        input.shipping?.price !== undefined &&
        input.shipping.price !== amounts.deliveryPrice
      )
    ) {
      fail(
        "Montant enregistré incohérent."
      );
    }

    const lines = input.lines.map(
      line => ({
        ref: normalizeRef(
          line.ref
        ),

        name: text(
          line.name,
          100,
          "Nom de ligne invalide."
        ),

        variant: text(
          line.variant,
          120,
          "Variante de ligne invalide.",
          true
        ),

        price: normalizePrice(
          line.price
        ),

        qty: integer(
          line.qty,
          1,
          LIMITS.MAX_PER_REF,
          "Quantité de ligne invalide."
        )
      })
    );

    /*
      Le suivi est uniquement affiché
      pour les commandes payées.
    */

    const tracking =
      status === ORDER_STATUS.PAID
        ? text(
            input.tracking,
            120,
            "Numéro de suivi invalide.",
            true
          )
        : "";

    return {
      id,
      status,
      lines,

      subtotal: amounts.subtotal,

      deliveryPrice:
        amounts.deliveryPrice,

      total: amounts.total,

      shipmentStatus: status === ORDER_STATUS.PAID && ["shipped", "delivered"].includes(input.shipmentStatus)
        ? input.shipmentStatus : "unshipped",
      tracking
    };

  } catch (error) {
    if (error instanceof AppError) {
      /*
        Une incohérence de stockage constitue
        une erreur serveur.

        Aucun détail interne ne doit être transmis
        au navigateur.
      */

      fail(
        "Impossible de vérifier cette commande.",
        500
      );
    }

    throw error;
  }
}


/* ============================================================

   VISION HOUSE
   LIVE MEDIA SHOPPING

   DOMAIN ENGINE
   END OF FILE

============================================================ */
