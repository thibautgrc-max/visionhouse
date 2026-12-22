
/**
 * VISION HOUSE — LIVE MEDIA SHOPPING
 * Fichier : lib/notifications.js
 *
 * Moteur de notifications transactionnelles.
 * Environnement : Node.js / Vercel / PostgreSQL / Resend.
 *
 * Dépendances existantes :
 * - pg
 * - ./store.js
 *
 * Variables d'environnement :
 * - DATABASE_URL
 * - RESEND_API_KEY
 * - NOTIFICATION_FROM_EMAIL
 * - NOTIFICATION_ADMIN_EMAILS (adresses séparées par des virgules)
 * - NOTIFICATIONS_ENABLED=1
 *
 * IMPORTANT — INTÉGRATION :
 *
 * Ce module ne modifie aucun fichier existant et ne crée
 * aucun déclencheur implicite.
 *
 * 1. Exécuter la migration PostgreSQL documentée ci-dessous.
 * 2. Configurer et vérifier le domaine d'envoi chez Resend.
 * 3. Appeler sendOrderConfirmation() uniquement après
 *    validation Stripe et commit de store.applyStripeUpdate().
 * 4. Appeler sendShippingConfirmation() uniquement après
 *    persistance d'un véritable suivi d'expédition.
 * 5. Appeler sendAdminNotification() depuis des événements
 *    serveur authentifiés, jamais depuis une requête publique.
 * 6. Exécuter processPendingNotifications() depuis un cron
 *    Vercel authentifié ou un worker serveur.
 *
 * Les fonctions send* enregistrent les notifications dans
 * une outbox persistante. Elles n'envoient pas directement
 * d'e-mail : cela évite de bloquer les paiements et garantit
 * la possibilité de reprendre les envois.
 *
 * Le module ne doit pas être importé par du code navigateur.
 *
 * MIGRATION POSTGRESQL REQUISE :
 *
 * CREATE TABLE IF NOT EXISTS vh_notifications (
 *   id uuid PRIMARY KEY,
 *   event_key text NOT NULL UNIQUE,
 *   event_type text NOT NULL,
 *   recipient text NOT NULL,
 *   payload jsonb NOT NULL,
 *   status text NOT NULL DEFAULT 'pending'
 *     CHECK (
 *       status IN (
 *         'pending',
 *         'processing',
 *         'sent',
 *         'failed',
 *         'unknown'
 *       )
 *     ),
 *   attempts integer NOT NULL DEFAULT 0
 *     CHECK (attempts >= 0),
 *   provider_id text,
 *   last_error text,
 *   next_attempt_at timestamptz NOT NULL DEFAULT now(),
 *   claimed_until timestamptz,
 *   created_at timestamptz NOT NULL DEFAULT now(),
 *   sent_at timestamptz,
 *   updated_at timestamptz NOT NULL DEFAULT now()
 * );
 *
 * CREATE INDEX IF NOT EXISTS
 *   vh_notifications_pending_idx
 * ON vh_notifications (next_attempt_at, created_at)
 * WHERE status IN ('pending', 'failed');
 *
 * Les tables existantes ne sont pas modifiées.
 *
 * Documentation à valider avant production :
 * https://resend.com/docs/api-reference/emails/send-email
 * https://resend.com/docs/dashboard/emails/idempotency-keys
 * https://node-postgres.com/features/transactions
 *
 * Aucun test réel de livraison n'est revendiqué ici.
 */

import { createHash, randomUUID } from "node:crypto";
import { store, getPool, encryptCustomer, decryptCustomer } from "./store.js";
import { LIMITS } from "./domain.js";

const RESEND_ENDPOINT = "https://api.resend.com/emails";

const MAX_ATTEMPTS = 6;
const MAX_BATCH_SIZE = 3;
const HTTP_TIMEOUT_MS = 10000;
const CLAIM_SECONDS = 90;

const EVENT_TYPES = Object.freeze({
  ORDER_PAID: "order.paid",
  SHIPMENT_CREATED: "shipment.shipped",
  LABEL_READY: "shipment.label_ready",
  SHIPMENT_DELIVERED: "shipment.delivered",
  ADMIN_ALERT: "admin.alert"
});

const ADMIN_EVENTS = Object.freeze({
  ORDER_PAID: "order_paid",
  PAYMENT_REVIEW: "payment_review",
  LABEL_ERROR: "label_error",
  SHIPMENT_UNKNOWN: "shipment_unknown",
  MANUAL_ACTION: "manual_action"
});

const ADMIN_EVENT_TITLES = Object.freeze({
  order_paid: "Nouvelle commande payée",
  payment_review: "Paiement à vérifier",
  label_error: "Erreur de création du bordereau",
  shipment_unknown: "Expédition à vérifier",
  manual_action: "Intervention manuelle nécessaire"
});



/* ============================================================
 * 01 — UTILITAIRES
 * ============================================================ */

function isObject(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value)
  );
}

function clean(value, max = 200) {
  return typeof value === "string"
    ? value.trim().slice(0, max)
    : "";
}

function required(value, label, max = 200) {
  const result = clean(value, max);

  if (!result) {
    throw new Error(`${label} manquant.`);
  }

  return result;
}

function isMoney(value) {
  return (
    Number.isSafeInteger(value) &&
    value >= 0 &&
    value <= LIMITS.MAX_ORDER_TOTAL
  );
}

function formatMoney(value) {
  if (!isMoney(value)) {
    throw new Error("Montant de commande invalide.");
  }

  return new Intl.NumberFormat("fr-FR", {
    style: "currency",
    currency: "EUR"
  }).format(value / 100);
}

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function safeEmail(value) {
  const email = clean(value, 254).toLowerCase();

  if (
    !email ||
    email.length > 254 ||
    /[\s<>,;]/.test(email) ||
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
  ) {
    return "";
  }

  return email;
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

    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      !url.hostname ||
      url.port
    ) {
      return "";
    }

    return url.href;
  } catch {
    return "";
  }
}

function digest(value) {
  return createHash("sha256")
    .update(value, "utf8")
    .digest("hex");
}

function eventKey(type, identity, recipient) {
  return digest(
    [
      "vision-house",
      "notifications",
      "v1",
      type,
      identity,
      recipient
    ].join("\0")
  );
}

function redactError(error) {
  const code = clean(error?.code, 40);

  if (code && /^[A-Z0-9_]+$/i.test(code)) {
    return `Erreur technique : ${code}`;
  }

  return "Échec de traitement ou de transmission.";
}

function logError(scope, error) {
  console.error("[Vision House Notifications]", {
    scope,
    code: clean(error?.code, 40) || "UNKNOWN"
  });
}

/* ============================================================
 * 02 — CONFIGURATION
 * ============================================================ */

function getConfig() {
  const from = safeEmail(
    process.env.NOTIFICATION_FROM_EMAIL
  );

  const adminEmails = [
    ...new Set(
      String(
        process.env.NOTIFICATION_ADMIN_EMAILS || ""
      )
        .split(",")
        .map(safeEmail)
        .filter(Boolean)
    )
  ];

  const apiKey = clean(
    process.env.RESEND_API_KEY,
    500
  );

  const databaseConfigured = Boolean(
    process.env.DATABASE_URL
  );

  const providerConfigured = Boolean(
    apiKey &&
    from &&
    process.env.NOTIFICATIONS_ENABLED === "1"
  );

  return {
    databaseConfigured,
    providerConfigured,
    from,
    adminEmails,
    apiKey
  };
}

/* ============================================================
 * 03 — VALIDATION DES COMMANDES
 *
 * La source d'autorité est PostgreSQL via store.getOrder().
 *
 * Un objet fourni par le navigateur ne constitue jamais
 * une preuve de paiement.
 * ============================================================ */

function orderIdentifier(order) {
  if (!isObject(order)) {
    throw new Error("Commande invalide.");
  }

  const key = required(order.key, "Clé de commande", 36);

  if (
    !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(key)
  ) {
    throw new Error("Identifiant de commande invalide.");
  }

  return key.toLowerCase();
}

async function verifiedOrder(order) {
  const key = orderIdentifier(order);

  if (!store.isConfigured()) {
    throw new Error(
      "Stockage des commandes indisponible."
    );
  }

  const saved = await store.getOrder(key);

  if (!saved || saved.key !== key) {
    throw new Error("Commande introuvable.");
  }

  return saved;
}

function assertPaid(order) {
  if (
    order.status !== "paid" ||
    order.paymentConflict ||
    order.stripeStatus !== "complete" ||
    typeof order.stripeId !== "string" ||
    !order.stripeId.startsWith("cs_live_") ||
    !order.paidAt
  ) {
    throw new Error(
      "Paiement Stripe réel non confirmé."
    );
  }
}

/* ============================================================
 * 04 — NORMALISATION DES DONNÉES
 * ============================================================ */

function customerEmail(order) {
  return safeEmail(order.customer?.email);
}

function customerName(order) {
  const customer = order.customer || {};

  return (
    clean(customer.first, 80) ||
    clean(customer.name, 100) ||
    "Client"
  );
}

function normalizedLines(order) {
  if (
    !Array.isArray(order.lines) ||
    order.lines.length === 0 ||
    order.lines.length > 100
  ) {
    throw new Error(
      "Articles de commande manquants."
    );
  }

  return order.lines.map(line => {
    if (!isObject(line)) {
      throw new Error("Ligne de commande invalide.");
    }

    const quantity =
      line.quantity ?? line.qty;

    const unitPrice =
      line.price ?? line.unitPrice;

    if (
      !Number.isSafeInteger(quantity) ||
      quantity < 1 ||
      quantity > 10000 ||
      !isMoney(unitPrice)
    ) {
      throw new Error(
        "Prix ou quantité invalide."
      );
    }

    const name =
      clean(line.name, 150) ||
      clean(line.ref, 80);

    if (!name) {
      throw new Error(
        "Désignation de produit manquante."
      );
    }

    return {
      name,
      variant: clean(line.variant, 100),
      size: clean(line.size, 40),
      color: clean(line.color, 60),
      quantity,
      unitPrice,
      total: quantity * unitPrice
    };
  });
}

function normalizedShipping(order) {
  const shipping = order.shipping;

  if (!isObject(shipping)) {
    throw new Error(
      "Mode de livraison manquant."
    );
  }

  const point = isObject(shipping.point)
    ? shipping.point
    : null;

  return {
    id: clean(shipping.id, 30),
    name: clean(shipping.name, 100),
    point: point
      ? {
          id: clean(point.id, 60),
          name: clean(point.name, 100),
          address: clean(point.address, 160),
          postal: clean(point.postal, 10),
          city: clean(point.city, 80)
        }
      : null
  };
}

function orderSnapshot(order) {
  const email = customerEmail(order);

  if (!email) {
    throw new Error(
      "Adresse e-mail du client absente."
    );
  }

  if (
    !isMoney(order.subtotal) ||
    !isMoney(order.deliveryPrice) ||
    !isMoney(order.total) ||
    order.subtotal + order.deliveryPrice !==
      order.total
  ) {
    throw new Error(
      "Montants de commande incohérents."
    );
  }

  return {
    orderId: required(
      order.id,
      "Numéro de commande",
      80
    ),
    email,
    customerName: customerName(order),
    lines: normalizedLines(order),
    shipping: normalizedShipping(order),
    subtotal: order.subtotal,
    deliveryPrice: order.deliveryPrice,
    total: order.total
  };
}

/* ============================================================
 * 05 — MISE EN PAGE DES E-MAILS
 * ============================================================ */

function emailLayout(title, content) {
  return `<!doctype html>
<html lang="fr">
<head>
  <meta charset="utf-8">
  <meta name="viewport"
        content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="light">
  <title>${escapeHtml(title)}</title>
</head>
<body style="
  margin:0;
  padding:24px 12px;
  background:#f4f4f5;
  font-family:Arial,Helvetica,sans-serif;
  color:#18181b;
">
  <table role="presentation"
         cellpadding="0"
         cellspacing="0"
         width="100%"
         style="max-width:600px;margin:auto;">
    <tr>
      <td style="
        background:#111827;
        color:#ffffff;
        padding:30px 24px;
        text-align:center;
        border-radius:14px 14px 0 0;
      ">
        <div style="
          font-size:25px;
          font-weight:800;
          letter-spacing:2px;
        ">VISION HOUSE</div>
        <div style="
          margin-top:7px;
          font-size:11px;
          letter-spacing:3px;
          color:#d1d5db;
        ">LIVE MEDIA SHOPPING</div>
      </td>
    </tr>
    <tr>
      <td style="
        background:#ffffff;
        padding:30px 24px;
        border-radius:0 0 14px 14px;
      ">
        <h1 style="
          margin:0 0 20px;
          font-size:23px;
          line-height:1.35;
        ">${escapeHtml(title)}</h1>

        ${content}

        <div style="
          margin-top:32px;
          padding-top:20px;
          border-top:1px solid #e5e7eb;
          font-size:12px;
          line-height:1.6;
          color:#71717a;
        ">
          Cet e-mail est une notification liée à
          votre commande Vision House.
          Il ne s'agit pas d'une communication publicitaire.
        </div>
      </td>
    </tr>
  </table>
</body>
</html>`;
}

function paragraph(text) {
  return `<p style="
    font-size:15px;
    line-height:1.7;
    margin:0 0 18px;
  ">${escapeHtml(text)}</p>`;
}

function infoRow(label, value) {
  return `<tr>
    <td style="
      padding:11px 0;
      color:#52525b;
      font-size:14px;
    ">${escapeHtml(label)}</td>
    <td style="
      padding:11px 0;
      text-align:right;
      font-weight:600;
      font-size:14px;
    ">${escapeHtml(value)}</td>
  </tr>`;
}

function safeLink(url, label) {
  const valid = httpsUrl(url);

  if (!valid) return "";

  return `<p style="margin:26px 0">
    <a href="${escapeHtml(valid)}"
       style="
         display:inline-block;
         padding:14px 22px;
         background:#111827;
         color:#ffffff;
         text-decoration:none;
         border-radius:8px;
         font-weight:700;
         font-size:14px;
       ">${escapeHtml(label)}</a>
  </p>`;
}

/* ============================================================
 * 06 — CONFIRMATION DE COMMANDE
 * ============================================================ */

function orderEmail(snapshot) {
  const rows = snapshot.lines.map(line => {
    const details = [
      line.variant,
      line.size,
      line.color
    ]
      .filter(Boolean)
      .join(" · ");

    return `<tr>
      <td style="
        padding:12px 0;
        border-bottom:1px solid #e5e7eb;
        font-size:14px;
      ">
        <strong>${escapeHtml(line.name)}</strong>
        ${
          details
            ? `<div style="color:#71717a;font-size:12px">
                ${escapeHtml(details)}
               </div>`
            : ""
        }
        <div style="color:#71717a;font-size:12px">
          ${line.quantity} ×
          ${escapeHtml(formatMoney(line.unitPrice))}
        </div>
      </td>
      <td style="
        padding:12px 0;
        border-bottom:1px solid #e5e7eb;
        text-align:right;
        white-space:nowrap;
        font-size:14px;
      ">
        ${escapeHtml(formatMoney(line.total))}
      </td>
    </tr>`;
  }).join("");

  const point = snapshot.shipping.point;

  const relayText = point
    ? [
        point.name,
        point.address,
        `${point.postal} ${point.city}`.trim()
      ].filter(Boolean).join(" — ")
    : "";

  const html = emailLayout(
    "Votre commande est confirmée",
    paragraph(
      `Bonjour ${snapshot.customerName},`
    ) +
    paragraph(
      "Votre paiement a été confirmé. " +
      "Nous avons bien enregistré votre commande."
    ) +
    paragraph(
      `Commande n° ${snapshot.orderId}`
    ) +
    `<table role="presentation"
            width="100%"
            cellpadding="0"
            cellspacing="0"
            style="border-collapse:collapse">
       ${rows}
       ${infoRow(
         "Sous-total",
         formatMoney(snapshot.subtotal)
       )}
       ${infoRow(
         "Livraison",
         formatMoney(snapshot.deliveryPrice)
       )}
       ${infoRow(
         "Total TTC",
         formatMoney(snapshot.total)
       )}
     </table>` +
    paragraph(
      `Livraison : ${snapshot.shipping.name || snapshot.shipping.id}`
    ) +
    (
      relayText
        ? paragraph(`Point relais : ${relayText}`)
        : ""
    ) +
    paragraph(
      "Nous vous informerons lorsque votre " +
      "commande aura été expédiée."
    )
  );

  const text = [
    "VISION HOUSE — LIVE MEDIA SHOPPING",
    "",
    "Votre commande est confirmée",
    "",
    `Bonjour ${snapshot.customerName},`,
    "Votre paiement a été confirmé.",
    `Commande : ${snapshot.orderId}`,
    "",
    ...snapshot.lines.map(
      line =>
        `${line.name} — ${line.quantity} × ` +
        `${formatMoney(line.unitPrice)}`
    ),
    "",
    `Sous-total : ${formatMoney(snapshot.subtotal)}`,
    `Livraison : ${formatMoney(snapshot.deliveryPrice)}`,
    `Total TTC : ${formatMoney(snapshot.total)}`,
    `Transporteur : ${snapshot.shipping.name || snapshot.shipping.id}`,
    relayText ? `Point relais : ${relayText}` : "",
    "",
    "Merci pour votre confiance."
  ].filter(Boolean).join("\n");

  return {
    subject:
      `Vision House — Commande ${snapshot.orderId} confirmée`,
    html,
    text
  };
}

/* ============================================================
 * 07 — CONFIRMATION D'EXPÉDITION
 * ============================================================ */

function shippingEmail(snapshot) {
  const tracking = required(
    snapshot.tracking,
    "Numéro de suivi",
    120
  );

  const html = emailLayout(
    "Votre commande a été expédiée",
    paragraph(
      `Bonjour ${snapshot.customerName},`
    ) +
    paragraph(
      `Votre commande ${snapshot.orderId} ` +
      "a été remise au transporteur."
    ) +
    paragraph(
      `Transporteur : ${snapshot.shipping.name || snapshot.shipping.id}`
    ) +
    paragraph(
      `Numéro de suivi : ${tracking}`
    ) +
    safeLink(
      snapshot.trackingUrl,
      "Suivre ma commande"
    ) +
    paragraph(
      "Les informations de suivi peuvent nécessiter " +
      "un délai de mise à jour chez le transporteur."
    )
  );

  const text = [
    "VISION HOUSE — LIVE MEDIA SHOPPING",
    "",
    "Votre commande a été expédiée.",
    `Commande : ${snapshot.orderId}`,
    `Transporteur : ${snapshot.shipping.name || snapshot.shipping.id}`,
    `Suivi : ${tracking}`,
    snapshot.trackingUrl
      ? `Lien de suivi : ${snapshot.trackingUrl}`
      : ""
  ].filter(Boolean).join("\n");

  return {
    subject:
      `Vision House — Expédition ${snapshot.orderId}`,
    html,
    text
  };
}

/* ============================================================
 * 08 — CONFIRMATION DE LIVRAISON
 *
 * Cette notification est distincte de l'expédition.
 * Elle nécessite une preuve de livraison issue d'un
 * transporteur ou d'un événement serveur vérifié.
 * ============================================================ */

function deliveredEmail(snapshot) {
  return {
    subject:
      `Vision House — Livraison ${snapshot.orderId}`,
    html: emailLayout(
      "Votre commande a été livrée",
      paragraph(
        `Bonjour ${snapshot.customerName},`
      ) +
      paragraph(
        `Le transporteur a confirmé la livraison ` +
        `de votre commande ${snapshot.orderId}.`
      ) +
      paragraph(
        "Merci pour votre confiance."
      )
    ),
    text: [
      "VISION HOUSE — LIVE MEDIA SHOPPING",
      "",
      "Votre commande a été livrée.",
      `Commande : ${snapshot.orderId}`
    ].join("\n")
  };
}

/* ============================================================
 * 09 — NOTIFICATIONS ADMINISTRATEURS
 * ============================================================ */

function adminEmail(payload) {
  const title =
    ADMIN_EVENT_TITLES[payload.event] ||
    "Notification administrative";

  const orderId = clean(
    payload.orderId,
    80
  );

  const message = clean(
    payload.message,
    500
  );

  return {
    subject:
      `Vision House — ${title}` +
      (orderId ? ` — ${orderId}` : ""),
    html: emailLayout(
      title,
      (
        orderId
          ? paragraph(`Commande : ${orderId}`)
          : ""
      ) +
      (
        message
          ? paragraph(message)
          : ""
      ) +
      paragraph(
        "Consultez votre espace de gestion pour " +
        "vérifier les informations et intervenir."
      )
    ),
    text: [
      "VISION HOUSE — ADMINISTRATION",
      title,
      orderId ? `Commande : ${orderId}` : "",
      message
    ].filter(Boolean).join("\n")
  };
}

/* ============================================================
 * 10 — OUTBOX POSTGRESQL
 *
 * INSERT ... ON CONFLICT garantit une seule entrée
 * par événement logique.
 *
 * L'outbox doit exister avant toute activation.
 * ============================================================ */

async function enqueue({
  type,
  identity,
  recipient,
  payload
}) {
  const email = safeEmail(recipient);

  if (!email) {
    return {
      queued: false,
      reason: "invalid_recipient"
    };
  }

  if (!getConfig().databaseConfigured) {
    return {
      queued: false,
      reason: "database_not_configured"
    };
  }

  const key = eventKey(
    type,
    identity,
    email
  );

  const db = getPool();

  const result = await db.query(
    `
      INSERT INTO vh_notifications (
        id,
        event_key,
        event_type,
        recipient,
        payload,
        status,
        attempts,
        next_attempt_at
      )
      VALUES (
        $1,
        $2,
        $3,
        $4,
        $5::jsonb,
        'pending',
        0,
        now()
      )
      ON CONFLICT (event_key)
      DO NOTHING
      RETURNING id
    `,
    [
      randomUUID(),
      key,
      type,
      key,
      JSON.stringify({ encrypted: encryptCustomer({ recipient: email, payload }, "notification:" + key) })
    ]
  );

  return {
    queued: result.rowCount === 1,
    duplicate: result.rowCount === 0,
    eventKey: key
  };
}

/* ============================================================
 * 11 — API PUBLIQUE : COMMANDE PAYÉE
 *
 * À déclencher après commit de store.applyStripeUpdate().
 *
 * Ne jamais appeler directement depuis le navigateur.
 * ============================================================ */

export async function sendOrderConfirmation(order) {
  const saved = await verifiedOrder(order);

  assertPaid(saved);

  const snapshot = orderSnapshot(saved);

  return enqueue({
    type: EVENT_TYPES.ORDER_PAID,
    identity: saved.key,
    recipient: snapshot.email,
    payload: snapshot
  });
}

/* ============================================================
 * 12 — API PUBLIQUE : EXPÉDITION
 *
 * Un bordereau créé ne prouve pas nécessairement
 * que le colis a été remis au transporteur.
 *
 * Le statut "shipped" est donc obligatoire.
 *
 * POINT D'INTÉGRATION :
 * Appeler après store.setTracking() seulement lorsque
 * shipped=true et que le statut a été persisté.
 *
 * Pour une étiquette créée mais non expédiée,
 * prévoir ultérieurement un événement distinct.
 * ============================================================ */

export async function sendShippingConfirmation(order) {
  const saved = await verifiedOrder(order);

  assertPaid(saved);

  if (
    saved.shipmentStatus !== "shipped" ||
    !saved.shippedAt ||
    !clean(saved.tracking, 120)
  ) {
    throw new Error(
      "Expédition réelle non confirmée."
    );
  }

  const snapshot = {
    ...orderSnapshot(saved),
    tracking: clean(saved.tracking, 120),
    trackingUrl: ""
  };

  /*
   * Aucun lien de suivi n'est fabriqué.
   *
   * Le store actuel conserve un numéro de suivi
   * et une URL de bordereau, pas nécessairement
   * une URL de suivi officielle.
   *
   * Une future intégration transporteur devra
   * enregistrer séparément une URL de suivi validée.
   */

  return enqueue({
    type: EVENT_TYPES.SHIPMENT_CREATED,
    identity: saved.key,
    recipient: snapshot.email,
    payload: snapshot
  });
}

/* ============================================================
 * 13 — API PUBLIQUE : LIVRAISON CONFIRMÉE
 *
 * Le schéma actuel de store.js ne fournit pas
 * d'événement de livraison vérifié.
 *
 * Cette fonction est donc volontairement désactivée
 * tant qu'un événement transporteur authentifié
 * n'est pas disponible et persisté.
 * ============================================================ */

export async function sendDeliveryConfirmation() {
  return {
    queued: false,
    reason: "verified_delivery_event_not_integrated"
  };
}

/* ============================================================
 * 14 — API PUBLIQUE : ALERTES ADMINISTRATEURS
 *
 * Le paramètre data.eventId est obligatoire.
 *
 * Il doit être stable et provenir d'un événement
 * métier serveur, et non d'un horodatage aléatoire.
 *
 * Exemple :
 * eventId = "label-error:" + order.key + ":" + attemptId
 *
 * L'appelant doit avoir authentifié et validé
 * l'événement avant d'invoquer cette fonction.
 * ============================================================ */

export async function sendAdminNotification(
  event,
  data = {}
) {
  if (!Object.values(ADMIN_EVENTS).includes(event)) {
    throw new Error(
      "Type de notification administrateur inconnu."
    );
  }

  if (!isObject(data)) {
    throw new Error(
      "Données administrateur invalides."
    );
  }

  const stableId = required(
    data.eventId,
    "Identifiant d'événement",
    200
  );

  const config = getConfig();

  if (!config.adminEmails.length) {
    return {
      queued: false,
      reason: "admin_recipients_not_configured"
    };
  }

  const payload = {
    event,
    orderId: clean(data.orderId, 80),
    message: clean(data.message, 500)
  };

  const results = [];

  for (const recipient of config.adminEmails) {
    results.push(
      await enqueue({
        type: EVENT_TYPES.ADMIN_ALERT,
        identity: `${event}:${stableId}`,
        recipient,
        payload
      })
    );
  }

  return {
    queued: results.some(result => result.queued),
    results
  };
}

/* ============================================================
 * 15 — SÉLECTION ATOMIQUE DES NOTIFICATIONS
 *
 * FOR UPDATE SKIP LOCKED permet à plusieurs workers
 * Vercel de fonctionner sans traiter simultanément
 * la même ligne.
 *
 * Une tentative expirée passe en état "unknown",
 * car le fournisseur peut avoir accepté l'e-mail
 * avant une perte de réponse.
 *
 * La reprise des états unknown exige une
 * réconciliation fournisseur avant toute réémission.
 * ============================================================ */

async function claimPending(limit) {
  const db = getPool();
  const client = await db.connect();

  try {
    await client.query("BEGIN");

    await client.query(
      `
        UPDATE vh_notifications
        SET
          status = 'unknown',
          last_error = 'Transmission précédente incertaine',
          claimed_until = NULL,
          updated_at = now()
        WHERE status = 'processing'
          AND claimed_until < now()
      `
    );

    const result = await client.query(
      `
        SELECT
          id,
          event_key,
          event_type,
          recipient,
          payload,
          attempts
        FROM vh_notifications
        WHERE status IN ('pending', 'failed')
          AND next_attempt_at <= now()
          AND attempts < $1
          AND (attempts = 0 OR created_at > now() - interval '23 hours')
        ORDER BY created_at ASC
        LIMIT $2
        FOR UPDATE SKIP LOCKED
      `,
      [MAX_ATTEMPTS, limit]
    );

    const ids = result.rows.map(row => row.id);

    if (ids.length) {
      await client.query(
        `
          UPDATE vh_notifications
          SET
            status = 'processing',
            attempts = attempts + 1,
            claimed_until =
              now() + ($2::integer * interval '1 second'),
            updated_at = now()
          WHERE id = ANY($1::uuid[])
        `,
        [ids, CLAIM_SECONDS]
      );
    }

    await client.query("COMMIT");

    return result.rows.map(row => ({
      ...row,
      attempts: row.attempts + 1
    }));

  } catch (error) {
    await client.query("ROLLBACK");
    throw error;

  } finally {
    client.release();
  }
}

/* ============================================================
 * 16 — CONSTRUCTION DES MESSAGES
 * ============================================================ */

function buildMessage(row) {
  const payload = row.payload;

  if (!isObject(payload)) {
    throw new Error(
      "Contenu de notification invalide."
    );
  }

  switch (row.event_type) {
    case EVENT_TYPES.ORDER_PAID:
      return orderEmail(payload);

    case EVENT_TYPES.LABEL_READY: {
      const title = "Votre colis est en préparation";
      const message = `Commande ${payload.orderId} : un numéro de suivi a été enregistré (${payload.tracking}). Le colis n'est pas encore confirmé remis au transporteur.`;
      return { subject: title + " — " + payload.orderId, text: message, html: emailLayout(title, paragraph(message)) };
    }
    case EVENT_TYPES.SHIPMENT_CREATED:
      return shippingEmail(payload);

    case EVENT_TYPES.SHIPMENT_DELIVERED:
      return deliveredEmail(payload);

    case EVENT_TYPES.ADMIN_ALERT:
      return adminEmail(payload);

    default:
      throw new Error(
        "Type de notification inconnu."
      );
  }
}

/* ============================================================
 * 17 — CLIENT RESEND
 *
 * API :
 * POST https://api.resend.com/emails
 *
 * Utilise une clé d'idempotence stable.
 * Les identifiants réels sont exclusivement côté serveur.
 *
 * IMPORTANT :
 * Vérifier les conditions exactes de conservation des
 * clés d'idempotence Resend avant production.
 * Une garantie fournisseur limitée dans le temps
 * ne remplace pas l'outbox PostgreSQL.
 * ============================================================ */

async function sendWithResend(row, message, config) {
  const controller = new AbortController();

  const timeout = setTimeout(
    () => controller.abort(),
    HTTP_TIMEOUT_MS
  );

  try {
    const response = await fetch(
      RESEND_ENDPOINT,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${config.apiKey}`,
          "Content-Type": "application/json",
          "Idempotency-Key": row.event_key
        },
        body: JSON.stringify({
          from: config.from,
          to: [row.recipient],
          subject: message.subject,
          html: message.html,
          text: message.text
        }),
        signal: controller.signal,
        redirect: "error",
        cache: "no-store"
      }
    );

    let body = null;

    try {
      body = await response.json();
    } catch {
      return {
        ok: false,
        uncertain: response.ok || response.status >= 500,
        retryable: response.status === 429,
        reason: "invalid_provider_response"
      };
    }

    if (
      response.ok &&
      typeof body?.id === "string" &&
      body.id.length > 0
    ) {
      return {
        ok: true,
        providerId: body.id
      };
    }

    const retryable =
      response.status === 429;

    return {
      ok: false,
      uncertain: response.ok || response.status >= 500 || response.status === 409,
      retryable,
      reason: `provider_http_${response.status}`
    };

  } catch (error) {
    /*
     * Après un timeout ou une rupture réseau,
     * le fournisseur peut avoir accepté l'envoi.
     * Il ne faut pas réessayer aveuglément.
     */
    return {
      ok: false,
      uncertain: true,
      retryable: false,
      reason: "provider_response_unknown"
    };

  } finally {
    clearTimeout(timeout);
  }
}

/* ============================================================
 * 18 — FINALISATION PERSISTANTE
 * ============================================================ */

async function markSent(row, providerId) {
  const result = await getPool().query(
    `
      UPDATE vh_notifications
      SET
        status = 'sent',
        provider_id = $2,
        sent_at = now(),
        claimed_until = NULL,
        last_error = NULL,
        updated_at = now()
      WHERE id = $1
        AND status = 'processing'
      RETURNING id
    `,
    [row.id, providerId]
  );

  return result.rowCount === 1;
}

async function markFailure(row, result) {
  const status = result.uncertain
    ? "unknown"
    : "failed";

  const delaySeconds = Math.min(
    3600,
    30 * Math.pow(2, Math.max(0, row.attempts - 1))
  );

  await getPool().query(
    `
      UPDATE vh_notifications
      SET
        status = $2,
        last_error = $3,
        next_attempt_at =
          now() + ($4::integer * interval '1 second'),
        attempts = CASE WHEN $5::boolean THEN attempts ELSE $6 END,
        claimed_until = NULL,
        updated_at = now()
      WHERE id = $1
        AND status = 'processing'
    `,
    [
      row.id,
      status,
      clean(result.reason, 150),
      delaySeconds,
      result.retryable === true,
      MAX_ATTEMPTS
    ]
  );
}

/* ============================================================
 * 19 — WORKER D'ENVOI
 *
 * À appeler depuis une route cron protégée.
 *
 * Le cron doit vérifier une authentification serveur,
 * par exemple CRON_SECRET, avant cet appel.
 *
 * Ne jamais exposer cette fonction via un endpoint public
 * sans contrôle d'accès.
 *
 * Une panne e-mail ne doit pas faire échouer le paiement.
 * ============================================================ */

export async function processPendingNotifications(
  options = {}
) {
  const config = getConfig();

  if (
    !config.databaseConfigured ||
    !config.providerConfigured
  ) {
    return {
      enabled: false,
      processed: 0,
      sent: 0,
      failed: 0,
      unknown: 0
    };
  }

  const requestedLimit = Number.isSafeInteger(
    options.limit
  )
    ? options.limit
    : 10;

  const limit = Math.min(
    MAX_BATCH_SIZE,
    Math.max(1, requestedLimit)
  );

  const rows = await claimPending(limit);

  const summary = {
    enabled: true,
    processed: 0,
    sent: 0,
    failed: 0,
    unknown: 0
  };

  for (const row of rows) {
    summary.processed += 1;

    let result;

    try {
      const decoded = decryptCustomer(row.payload.encrypted, "notification:" + row.event_key);
      const message = buildMessage({ ...row, payload: decoded.payload });

      result = await sendWithResend(
        { ...row, recipient: decoded.recipient },
        message,
        config
      );

    } catch (error) {
      logError("build_message", error);

      result = {
        ok: false,
        uncertain: false,
        retryable: false,
        reason: "invalid_notification_payload"
      };
    }

    try {
      if (result.ok) {
        const updated = await markSent(
          row,
          result.providerId
        );

        if (updated) {
          summary.sent += 1;
        } else {
          summary.unknown += 1;
        }

      } else {
        await markFailure(row, result);

        if (result.uncertain) {
          summary.unknown += 1;
        } else {
          summary.failed += 1;
        }
      }

    } catch (error) {
      /*
       * Si Resend a confirmé l'envoi mais que PostgreSQL
       * échoue avant l'enregistrement, l'état reste
       * incertain. Le bail expiré passera en "unknown".
       */
      logError("persist_result", error);
      summary.unknown += 1;
    }
  }

  return summary;
}

/* ============================================================
 * 20 — STATUT DU SYSTÈME
 *
 * Aucune clé secrète ou donnée client n'est exposée.
 * Cette fonction doit être appelée depuis un espace
 * administrateur authentifié.
 * ============================================================ */

export async function getNotificationStatus() {
  const config = getConfig();

  const status = {
    enabled:
      config.databaseConfigured &&
      config.providerConfigured,
    databaseConfigured:
      config.databaseConfigured,
    providerConfigured:
      config.providerConfigured,
    adminRecipientsConfigured:
      config.adminEmails.length > 0,
    provider: "resend",
    counts: null
  };

  if (!config.databaseConfigured) {
    return status;
  }

  try {
    const result = await getPool().query(
      `
        SELECT
          status,
          COUNT(*)::integer AS total
        FROM vh_notifications
        GROUP BY status
      `
    );

    const counts = {
      pending: 0,
      processing: 0,
      sent: 0,
      failed: 0,
      unknown: 0
    };

    for (const row of result.rows) {
      if (
        Object.prototype.hasOwnProperty.call(
          counts,
          row.status
        )
      ) {
        counts[row.status] = Number(row.total);
      }
    }

    status.counts = counts;
    const backlog = await getPool().query("SELECT count(*)::integer AS total FROM vh_notification_events");
    status.businessEventsPending = backlog.rows[0].total;

  } catch (error) {
    logError("notification_status", error);

    status.enabled = false;
    status.databaseError = true;
  }

  return status;
}

/* ============================================================
 * 21 — INTÉGRATIONS À PRÉVOIR
 *
 * api/gateway.js
 *
 * A. Après applyStripeUpdate() :
 *    - vérifier la transition effective vers "paid" ;
 *    - enregistrer sendOrderConfirmation(order) ;
 *    - enregistrer l'alerte administrateur associée.
 *
 * B. Après store.setTracking() :
 *    - vérifier que shipped=true ;
 *    - récupérer la commande persistée ;
 *    - appeler sendShippingConfirmation(order).
 *
 * C. Après completeShipment() :
 *    - distinguer "étiquette créée" de "colis expédié" ;
 *    - ne pas envoyer d'e-mail d'expédition avant
 *      confirmation de remise au transporteur.
 *
 * D. Après markShipmentUnknown() :
 *    - générer un événement serveur stable ;
 *    - appeler sendAdminNotification(
 *        "shipment_unknown",
 *        { eventId, orderId, message }
 *      ).
 *
 * E. Cron :
 *    - ajouter une route serveur authentifiée ;
 *    - appeler processPendingNotifications() ;
 *    - surveiller les états "unknown" et "failed".
 *
 * lib/store.js
 *
 * A. Le store actuel ne possède pas de méthode
 *    d'outbox transactionnelle.
 *
 * B. Pour garantir qu'une notification ne soit jamais
 *    perdue après un paiement, l'insertion dans
 *    vh_notifications doit idéalement être effectuée
 *    dans la même transaction PostgreSQL que la
 *    transition de la commande vers "paid".
 *
 * C. L'API sendOrderConfirmation() ci-dessus est
 *    idempotente, mais son appel séparé n'offre pas
 *    cette atomicité inter-tables.
 *
 * D. Les coordonnées clients sont chiffrées dans
 *    vh_orders, mais la présente outbox contient
 *    des instantanés destinés aux e-mails.
 *    Avant production, prévoir une politique de
 *    rétention, de purge et éventuellement de
 *    chiffrement de payload.
 *
 * E. Le statut "delivered" nécessite une source
 *    transporteur authentifiée et un stockage dédié.
 *
 * lib/shipping.js
 *
 * A. Les transporteurs doivent retourner des données
 *    réelles et validées.
 *
 * B. Un numéro de suivi ne prouve pas à lui seul
 *    l'expédition ou la livraison.
 *
 * C. Le fichier actuellement présent dans le dépôt
 *    contient une erreur de syntaxe dans mondialConfig :
 *    process.env.MON DIAL_CONTRACT_VERIFIED
 *    Cette erreur doit être corrigée dans shipping.js
 *    avant tout déploiement.
 *
 * RESEND / REPRISE DES ÉCHECS
 *
 * A. Les erreurs HTTP définitives ne devraient pas
 *    être relancées automatiquement sans correction.
 *
 * B. Les réponses incertaines restent en état
 *    "unknown" pour éviter les doubles envois.
 *
 * C. La réconciliation avec Resend et la reprise
 *    manuelle des états "unknown" doivent être
 *    ajoutées après validation de l'API contractuelle.
 *
 * D. L'idempotence de Resend doit être confirmée
 *    par des tests réels, notamment après expiration
 *    de sa fenêtre de conservation.
 *
 * E. La création d'un e-mail dans l'outbox ne
 *    signifie pas qu'il a été transmis.
 *    Seul le statut "sent", associé à un identifiant
 *    fournisseur réel, indique l'acceptation par
 *    Resend. Il ne garantit pas la réception finale.
 *
 * Aucune de ces intégrations n'est activée
 * automatiquement par la création de ce fichier.
 * ============================================================ */

/**
 * VISION HOUSE — NOTIFICATIONS ENGINE
 *
 * Exports :
 * - sendOrderConfirmation
 * - sendShippingConfirmation
 * - sendDeliveryConfirmation
 * - sendAdminNotification
 * - processPendingNotifications
 * - getNotificationStatus
 *
 * Aucun e-mail fictif.
 * Aucun paiement supposé.
 * Aucun numéro de suivi inventé.
 * Aucune communication marketing automatique.
 */

/** Durable business events are inserted by the order trigger; no network I/O in payment transactions. */
export async function dispatchNotificationEvents(limit = 3) {
  const config = getConfig();
  if (!config.providerConfigured || !store.isConfigured()) return { enabled: false };
  const rows = await getPool().query(`
    SELECT order_key, event_type FROM vh_notification_events
    WHERE next_attempt_at <= now()
    ORDER BY next_attempt_at, order_key, event_type LIMIT $1
  `, [Math.max(1, Math.min(3, limit))]);
  let dispatched = 0, failed = 0;
  for (const event of rows.rows) {
    try {
      const order = await store.getOrder(event.order_key);
      if (!order) throw new Error("Missing order");
      const alerts = { paid: "order_paid", conflict: "payment_review", unknown: "shipment_unknown" };
      if (event.event_type === "paid") await sendOrderConfirmation(order);
      if (event.event_type === "shipped") await sendShippingConfirmation(order);
      if (event.event_type === "label_ready" && order.shipmentStatus === "label_created" && !order.paymentConflict) {
        assertPaid(order);
        const snapshot = orderSnapshot(order);
        await enqueue({ type: EVENT_TYPES.LABEL_READY, identity: order.key, recipient: snapshot.email,
          payload: { orderId: order.id, tracking: required(order.tracking, "Suivi", 120) } });
      }
      if (alerts[event.event_type]) await sendAdminNotification(alerts[event.event_type], {
        eventId: event.event_type + ":" + order.key, orderId: order.id
      });
      // Clients have been queued, but keep admin events until an address is configured.
      if (alerts[event.event_type] && !config.adminEmails.length) throw new Error("Admin recipients missing");
      await getPool().query("DELETE FROM vh_notification_events WHERE order_key=$1 AND event_type=$2", [event.order_key, event.event_type]);
      dispatched++;
    } catch (error) {
      failed++;
      logError("dispatch_event", error);
      await getPool().query("UPDATE vh_notification_events SET next_attempt_at=now()+interval '10 minutes' WHERE order_key=$1 AND event_type=$2", [event.order_key, event.event_type]);
    }
  }
  return { enabled: true, dispatched, failed };
}
